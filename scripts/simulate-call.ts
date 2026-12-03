/**
 * Local ConversationRelay simulator.
 *
 * Plays the part of Twilio: POSTs the incoming-call webhook, opens the WebSocket,
 * sends `setup` / `prompt` / `interrupt` / `dtmf` messages exactly as ConversationRelay
 * does, collects the agent's streamed `text` tokens, and follows `end` into the
 * /connect-action and /whisper webhooks. No Twilio account, phone or API key needed.
 *
 *   npm run sim -- all                 # every scenario against a fresh in-process server
 *   npm run sim -- late-day            # one scenario
 *   npm run sim -- all --url http://localhost:8080   # against a running server (offline LLM or real model)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import { JsonlMetrics, readMetrics, summarizeMetrics } from "../src/call-metrics.js";
import { OfflineLlm } from "../src/llm-offline.js";

// ---------------------------------------------------------------------------
// Client that behaves like Twilio ConversationRelay
// ---------------------------------------------------------------------------

function unescapeXml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function sayTextFromTwiml(twiml: string): string {
  return [...twiml.matchAll(/<Say[^>]*>([\s\S]*?)<\/Say>/g)].map((m) => unescapeXml(m[1])).join(" ");
}

export interface Reply {
  text: string;
  end?: Record<string, unknown>;
  tokens: number;
  firstTokenMs: number | null;
}

let callCounter = 0;

export class RelayCallClient {
  greeting = "";
  callSid: string;
  private ws?: WebSocket;
  private inbox: Array<Record<string, any>> = [];
  private waiters: Array<() => void> = [];
  closed = false;

  constructor(private readonly baseUrl: string, readonly from: string, private readonly opts: { simProfile?: string } = {}) {
    callCounter += 1;
    this.callSid = `CAsim${Date.now().toString(36)}${callCounter}`;
  }

  async webhook(pathname: string, params: Record<string, string>): Promise<string> {
    const res = await fetch(this.baseUrl + pathname, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
    return res.text();
  }

  /** Incoming call: fetch TwiML, connect the socket, send setup. Returns the TwiML. */
  async dial(): Promise<string> {
    const query = this.opts.simProfile ? `?simProfile=${encodeURIComponent(this.opts.simProfile)}` : "";
    const twiml = await this.webhook(`/twiml${query}`, { From: this.from, To: "+15550100000", CallSid: this.callSid, Direction: "inbound" });
    const token = twiml.match(/<Parameter name="sessionToken" value="([^"]+)"/)?.[1];
    if (!token) return twiml; // refused (limit / paused)
    this.greeting = unescapeXml(twiml.match(/welcomeGreeting="([^"]*)"/)?.[1] ?? "");
    const params: Record<string, string> = { sessionToken: unescapeXml(token) };
    const sim = twiml.match(/<Parameter name="simProfile" value="([^"]+)"/)?.[1];
    if (sim) params.simProfile = sim;
    this.ws = new WebSocket(this.baseUrl.replace(/^http/, "ws") + "/ws");
    await new Promise<void>((resolve, reject) => {
      this.ws!.once("open", () => resolve());
      this.ws!.once("error", reject);
    });
    this.ws.on("message", (d) => {
      this.inbox.push(JSON.parse(d.toString()));
      this.waiters.splice(0).forEach((w) => w());
    });
    this.ws.on("close", () => {
      this.closed = true;
      this.waiters.splice(0).forEach((w) => w());
    });
    this.send({ type: "setup", sessionId: `VX${this.callSid}`, callSid: this.callSid, from: this.from, to: "+15550100000", direction: "inbound", customParameters: params });
    return twiml;
  }

  send(msg: Record<string, unknown>) {
    this.ws!.send(JSON.stringify(msg));
  }

  private async next(timeoutMs: number): Promise<Record<string, any> | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (!this.inbox.length) {
      if (this.closed || Date.now() > deadline) return undefined;
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.max(1, deadline - Date.now()));
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
    return this.inbox.shift();
  }

  /** Send a final transcript and collect the streamed reply until last:true or end. */
  async say(text: string, opts: { interruptWhen?: RegExp; timeoutMs?: number; awaitEnd?: boolean } = {}): Promise<Reply & { interrupted?: { tokensAfter: number; heard: string } }> {
    this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
    const t0 = performance.now();
    let reply = "";
    let tokens = 0;
    let firstTokenMs: number | null = null;
    for (;;) {
      const m = await this.next(opts.timeoutMs ?? 10_000);
      if (!m) return { text: reply, tokens, firstTokenMs };
      if (m.type === "end") return { text: reply, tokens, firstTokenMs, end: JSON.parse(m.handoffData ?? "{}") };
      if (m.type !== "text") continue;
      if (m.token) {
        tokens += 1;
        if (firstTokenMs === null) firstTokenMs = performance.now() - t0;
        reply += m.token;
      }
      if (opts.interruptWhen && opts.interruptWhen.test(reply)) {
        // Caller talks over the agent: Twilio stops TTS and reports what was heard.
        const heard = reply;
        this.send({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: Math.round(performance.now() - t0) });
        await new Promise((r) => setTimeout(r, 150));
        const late = this.inbox.splice(0).filter((x) => x.type === "text" && x.token);
        return { text: heard, tokens, firstTokenMs, interrupted: { tokensAfter: late.length, heard } };
      }
      if (m.last) {
        if (!opts.awaitEnd) return { text: reply, tokens, firstTokenMs };
        // The server sends `end` after the goodbye line has had time to play.
        for (;;) {
          const e = await this.next(10_000);
          if (!e) return { text: reply, tokens, firstTokenMs };
          if (e.type === "end") return { text: reply, tokens, firstTokenMs, end: JSON.parse(e.handoffData ?? "{}") };
        }
      }
    }
  }

  async dtmf(digit: string): Promise<Reply> {
    this.send({ type: "dtmf", digit });
    let reply = "";
    let tokens = 0;
    for (;;) {
      const m = await this.next(10_000);
      if (!m) return { text: reply, tokens, firstTokenMs: null };
      if (m.type === "end") return { text: reply, tokens, firstTokenMs: null, end: JSON.parse(m.handoffData ?? "{}") };
      if (m.type === "text" && m.token) {
        tokens += 1;
        reply += m.token;
      }
    }
  }

  /** What Twilio does after `end`: POST the <Connect action> URL with HandoffData. */
  async connectAction(handoff: Record<string, unknown>): Promise<string> {
    return this.webhook("/connect-action", { CallSid: this.callSid, SessionStatus: "ended", HandoffData: JSON.stringify(handoff) });
  }

  async hangup(): Promise<void> {
    if (this.ws && !this.closed) {
      this.ws.close();
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

// ---------------------------------------------------------------------------
// Scenarios (design.md D2/D4)
// ---------------------------------------------------------------------------

export interface ScenarioResult {
  name: string;
  pass: boolean;
  lines: string[];
  numbers: Record<string, number | string>;
  failures: string[];
}

type Check = (cond: boolean, label: string) => void;

interface Scenario {
  description: string;
  run: (base: string, log: (s: string) => void, check: Check, numbers: Record<string, number | string>) => Promise<void>;
}

const CREW = "+15550100001";
const JUDGE = "+15550100002";

function agentLine(log: (s: string) => void, who: string, text: string) {
  log(`  ${who.padEnd(7)} ${text.trim()}`);
}

export const SCENARIOS: Record<string, Scenario> = {
  "late-day": {
    description: "Running 90 minutes late: one request + 'yes' reshuffles the afternoon (shift_my_day).",
    async run(base, log, check, numbers) {
      const c = new RelayCallClient(base, "+15550100011");
      await c.dial();
      agentLine(log, "AGENT", c.greeting);
      let turns = 0;
      const ask = async (t: string) => {
        turns += 1;
        agentLine(log, "CALLER", t);
        const r = await c.say(t);
        agentLine(log, "AGENT", r.text);
        return r;
      };
      const preview = await ask("I'm running about ninety minutes late.");
      check(/Greenway Dental to 1:50 PM/.test(preview.text) && /Okafor to 3:40 PM/.test(preview.text), "preview slides Greenway to 1:50 PM and Okafor to 3:40 PM");
      check(/move Rossi to tomorrow at 8 AM/.test(preview.text) && /Want me to do that\?/.test(preview.text), "preview proposes moving Rossi and asks for a yes");
      const done = await ask("Yes.");
      check(/All three customers get a text/.test(done.text), "commit confirms three customer texts");
      await c.hangup();
      const board = await (await fetch(base + "/dashboard")).text();
      numbers.caller_turns = turns;
      numbers.changes = (done.text.match(/Greenway|Okafor|Rossi/g) ?? []).length;
      numbers.notifications = (board.match(/<span class="pill">queued<\/span>/g) ?? []).length;
      check(numbers.notifications === 3, "dashboard shows 3 queued customer texts");
    },
  },

  "late-day-manual": {
    description: "Same situation with only reschedule_job available (shift_my_day disabled): one request per job.",
    async run(base, log, check, numbers) {
      const c = new RelayCallClient(base, "+15550100012", { simProfile: "manual" });
      await c.dial();
      agentLine(log, "AGENT", c.greeting);
      let turns = 0;
      let changes = 0;
      for (const t of ["I'm running about ninety minutes late.", "Move Greenway to 1:50 PM today.", "Move Okafor to 3:40 PM today.", "Move Rossi to tomorrow at 8 AM."]) {
        turns += 1;
        agentLine(log, "CALLER", t);
        const r = await c.say(t);
        agentLine(log, "AGENT", r.text);
        if (/\bDone\./.test(r.text)) changes += 1;
      }
      await c.hangup();
      numbers.caller_turns = turns;
      numbers.changes = changes;
      check(changes === 3, "three separate reschedules succeeded");
    },
  },

  interrupt: {
    description: "Caller cuts the agent off mid-sentence; the model stream stops and history keeps only what was heard.",
    async run(base, log, check, numbers) {
      // Fresh caller each run, so repeated runs don't drain the depot stock this script relies on.
      const c = new RelayCallClient(base, `+1555020${String(1000 + callCounter).slice(-4)}`);
      await c.dial();
      agentLine(log, "AGENT", c.greeting);
      const t1 = "I need a three-quarter inch ball valve, and I'm gonna be late.";
      agentLine(log, "CALLER", t1);
      const r = await c.say(t1, { interruptWhen: /Industrial/ });
      agentLine(log, "AGENT", `${r.text.trim()} [caller interrupts]`);
      check(!!r.interrupted, "interrupt was sent while the agent was talking");
      numbers.tokens_after_interrupt = r.interrupted?.tokensAfter ?? -1;
      check((r.interrupted?.tokensAfter ?? 99) <= 1, "no more than 1 in-flight token after the interrupt");
      const t2 = "yeah yeah I know where it is";
      agentLine(log, "CALLER", t2);
      const r2 = await c.say(t2);
      agentLine(log, "AGENT", r2.text);
      check(/^Got it\./.test(r2.text.trim()), "agent acknowledges instead of repeating the address");
      check(!/Industrial/.test(r2.text), "agent does not restart the interrupted sentence");
      await c.hangup();
    },
  },

  callback: {
    description: "Full video flow: valve + late + change of mind, hang up, call back: greeting recalls 2 open items; circuitous lookup.",
    async run(base, log, check, numbers) {
      const c1 = new RelayCallClient(base, CREW);
      await c1.dial();
      agentLine(log, "AGENT", c1.greeting);
      for (const [t, re, label] of [
        ["I need a three-quarter inch ball valve, and I'm gonna be late.", /held one/, "valve held at a depot"],
        ["Like an hour and a half.", /Want me to do that\?/, "plan preview"],
        ["Yes — actually no, put Rossi on the day after instead.", /Rossi \w+ at 8 AM/, "change of mind applied in the same breath"],
      ] as Array<[string, RegExp, string]>) {
        agentLine(log, "CALLER", t);
        const r = await c1.say(t);
        agentLine(log, "AGENT", r.text);
        check(re.test(r.text), label);
        if (label.startsWith("change")) check(!/Rossi tomorrow/.test(r.text), "final read-back does not mention the superseded 'tomorrow'");
      }
      await c1.hangup();
      log("  -- caller hangs up and calls back --");
      const c2 = new RelayCallClient(base, CREW);
      await c2.dial();
      agentLine(log, "AGENT", c2.greeting);
      const items = [/held at Eastside/.test(c2.greeting), /Rossi is now/.test(c2.greeting)].filter(Boolean).length;
      numbers.greeting_open_items = items;
      check(/^Welcome back, Alex\./.test(c2.greeting) && items === 2, "callback greeting mentions the valve hold and Rossi's new day");
      const t = "the dental place… the one down by the harbor, what's the door code?";
      agentLine(log, "CALLER", t);
      const r = await c2.say(t);
      agentLine(log, "AGENT", r.text);
      check(/Greenway Dental, 5 Harbor Road\. Back door code 4 4 1 9\./.test(r.text), "circuitous reference resolved to Greenway Dental + door code");
      await c2.hangup();
    },
  },

  handoff: {
    description: "Transfer to dispatcher: crew caller gets <Dial> with a context whisper; demo caller gets a board ticket.",
    async run(base, log, check, numbers) {
      const c = new RelayCallClient(base, CREW);
      await c.dial();
      agentLine(log, "AGENT", c.greeting);
      const t = "Patel's got water coming up through the slab, I need a supervisor.";
      agentLine(log, "CALLER", t);
      const r = await c.say(t, { awaitEnd: true });
      agentLine(log, "AGENT", r.text);
      check(r.end?.reasonCode === "live-agent-handoff", "session ended with live-agent-handoff");
      const twiml = await c.connectAction(r.end ?? {});
      check(/<Dial[^>]*timeLimit="300"/.test(twiml) && /<Number url="[^"]*\/whisper\?/.test(twiml), "crew caller is dialed to dispatch with a whisper URL");
      const whisperUrl = twiml.match(/<Number url="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? "";
      const whisper = sayTextFromTwiml(await c.webhook(new URL(whisperUrl).pathname + new URL(whisperUrl).search, {}));
      log(`  DISPATCHER HEARS: ${whisper}`);
      const fields = [/Alex Rivera/, /Patel/, /220 Oak Avenue/, /slab/, /Urgent/, /Changes today|No changes made/].filter((re) => re.test(whisper)).length;
      numbers.handoff_fields = `${fields}/6`;
      check(fields === 6, "whisper carries 6 context fields");
      await c.hangup();

      const j = new RelayCallClient(base, JUDGE);
      await j.dial();
      const rj = await j.say("Can I talk to a real person?", { awaitEnd: true });
      const jTwiml = await j.connectAction(rj.end ?? {});
      log(`  DEMO CALLER HEARS: ${sayTextFromTwiml(jTwiml)}`);
      check(!/<Dial/.test(jTwiml) && /posted ticket H-\d/.test(jTwiml), "non-crew caller is never dialed out; gets a board ticket");
      await j.hangup();
    },
  },
};

export async function runScenario(name: string, base: string): Promise<ScenarioResult> {
  const lines: string[] = [];
  const failures: string[] = [];
  const numbers: Record<string, number | string> = {};
  const check: Check = (cond, label) => {
    lines.push(`  ${cond ? "✓" : "✗"} ${label}`);
    if (!cond) failures.push(label);
  };
  try {
    await SCENARIOS[name].run(base, (s) => lines.push(s), check, numbers);
  } catch (err) {
    failures.push(`crashed: ${String(err)}`);
    lines.push(`  ✗ crashed: ${String(err)}`);
  }
  return { name, pass: failures.length === 0, lines, numbers, failures };
}

/** Fresh in-process server with the offline brain, temp data dir and sim profiles enabled. */
export async function startLocalServer(opts: { wordDelayMs?: number; logDir?: string } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "crewline-sim-"));
  fs.cpSync(path.resolve("data/seed"), path.join(dataDir, "seed"), { recursive: true });
  const logDir = opts.logDir ?? path.join(dataDir, "logs");
  const config = loadConfig(
    {},
    {
      port: 0,
      host: "127.0.0.1",
      dataDir,
      seedDir: path.join(dataDir, "seed"),
      logDir,
      llmProvider: "offline",
      allowSimProfiles: true,
      crewNumbers: [CREW],
      dispatcherNumber: "+15550109999",
      twilioPhoneNumber: "+15550100000",
      maxCallsPerCallerPerDay: 50,
    },
  );
  const metrics = new JsonlMetrics(logDir, "sim-metrics.jsonl");
  const ctx = await buildServer(config, { llm: new OfflineLlm(opts.wordDelayMs ?? 15), metrics, logger: false });
  await ctx.app.listen({ port: 0, host: "127.0.0.1" });
  const address = ctx.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  ctx.config.publicBaseUrl = `http://127.0.0.1:${port}`;
  return { ctx, base: `http://127.0.0.1:${port}`, dataDir, metricsFile: metrics.file };
}

async function main() {
  const args = process.argv.slice(2);
  const urlIdx = args.indexOf("--url");
  const external = urlIdx >= 0 ? args[urlIdx + 1] : undefined;
  const names = args.filter((a, i) => !a.startsWith("--") && (urlIdx < 0 || i !== urlIdx + 1));
  const requested = !names.length || names.includes("all") ? Object.keys(SCENARIOS) : names;
  for (const n of requested) if (!SCENARIOS[n]) throw new Error(`unknown scenario "${n}". Known: ${Object.keys(SCENARIOS).join(", ")}, all`);

  if (!external) fs.rmSync(path.resolve("logs/sim-metrics.jsonl"), { force: true });
  const local = external ? undefined : await startLocalServer({ logDir: path.resolve("logs") });
  const base = external ?? local!.base;
  console.log(`Crewline simulator → ${base}${local ? " (in-process server, offline brain, fresh data)" : ""}\n`);
  let failed = 0;
  for (const name of requested) {
    const r = await runScenario(name, base);
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${name} — ${SCENARIOS[name].description}`);
    for (const l of r.lines) console.log(l);
    if (Object.keys(r.numbers).length) console.log(`  numbers: ${Object.entries(r.numbers).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    console.log("");
    if (!r.pass) failed += 1;
  }
  if (local) {
    const s = summarizeMetrics(readMetrics(local.metricsFile));
    console.log(`metrics (${local.metricsFile}, offline brain — excludes model network time):`);
    console.log(`  first token p50/p95: ${s.first_token_ms.p50} / ${s.first_token_ms.p95} ms over ${s.first_token_ms.n} turns`);
    console.log(`  interrupt → model stopped p50/p95: ${s.interrupt_server_abort_ms.p50} / ${s.interrupt_server_abort_ms.p95} ms (n=${s.interrupt_server_abort_ms.n})`);
    console.log(`  tools ok: ${s.tools.ok}/${s.tools.total}, failed with spoken fallback: ${s.tools.failed_with_line}, exceptions: ${s.tools.exceptions}`);
    await local.ctx.app.close();
    fs.rmSync(local.dataDir, { recursive: true, force: true });
  }
  console.log(`\n${requested.length - failed}/${requested.length} scenarios passed`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
