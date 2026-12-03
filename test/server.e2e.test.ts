import { afterEach, describe, expect, it } from "vitest";
import twilio from "twilio";
import WebSocket from "ws";
import { buildServer, type AppContext } from "../src/server.js";
import { OfflineLlm } from "../src/llm-offline.js";
import { MemoryMetrics } from "../src/call-metrics.js";
import { RelayCallClient, runScenario, sayTextFromTwiml, startLocalServer } from "../scripts/simulate-call.js";
import { testConfig } from "./test-helpers.js";

const AUTH = "e2e_auth_token_0123456789abcdef";
const open: AppContext[] = [];

afterEach(async () => {
  while (open.length) await open.pop()!.app.close();
});

async function signedServer() {
  const config = testConfig({ twilioAuthToken: AUTH, verifyTwilioSignature: true });
  const ctx = await buildServer(config, { llm: new OfflineLlm(), metrics: new MemoryMetrics(), logger: false });
  await ctx.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (ctx.app.server.address() as { port: number }).port;
  config.publicBaseUrl = `http://127.0.0.1:${port}`;
  open.push(ctx);
  return { ctx, base: config.publicBaseUrl };
}

async function post(base: string, path: string, params: Record<string, string>, sign = true) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (sign) headers["x-twilio-signature"] = twilio.getExpectedTwilioSignature(AUTH, base + path, params);
  const res = await fetch(base + path, { method: "POST", headers, body: new URLSearchParams(params).toString() });
  return { status: res.status, body: await res.text() };
}

describe("with Twilio signature validation on", () => {
  it("rejects unsigned webhooks and serves ConversationRelay TwiML to signed ones", async () => {
    const { base } = await signedServer();
    const params = { From: "+15550100001", To: "+15550100000", CallSid: "CA-e2e-1" };
    expect((await post(base, "/twiml", params, false)).status).toBe(403);
    const ok = await post(base, "/twiml", params);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain(`<Connect action="${base}/connect-action">`);
    expect(ok.body).toContain(`<ConversationRelay url="ws://127.0.0.1:`);
    expect(ok.body).toContain('welcomeGreeting="Hi Alex, it&apos;s Crewline. You&apos;re on the Patel job, one of five done today. What do you need?"');
    expect(ok.body).toContain('dtmfDetection="true"');
    expect(ok.body).toMatch(/<Parameter name="sessionToken" value="[A-Za-z0-9_-]{24}"\/>/);
    expect(ok.body).not.toContain("simProfile");
  });

  it("refuses the WebSocket upgrade without a valid signature, accepts it with one", async () => {
    const { base } = await signedServer();
    const wsUrl = base.replace(/^http/, "ws") + "/ws";
    const rejected = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(101));
    });
    expect(rejected).toBe(403);
    const accepted = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH, wsUrl, {}) } });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => {
        resolve(101);
        ws.close();
      });
    });
    expect(accepted).toBe(101);
  });

  it("a usage-trigger alert pauses the line", async () => {
    const { base } = await signedServer();
    expect((await post(base, "/usage-alert", { UsageCategory: "totalprice", CurrentValue: "5.2", TriggerValue: "5", Recurring: "daily" }, false)).status).toBe(403);
    expect((await post(base, "/usage-alert", { UsageCategory: "totalprice", CurrentValue: "5.2", TriggerValue: "5", Recurring: "daily", IdempotencyToken: "i1" })).status).toBe(200);
    const r = await post(base, "/twiml", { From: "+15550100001", CallSid: "CA-e2e-2" });
    expect(sayTextFromTwiml(r.body)).toBe("This demo line is paused for today. Please try again tomorrow.");
    expect(r.body).toContain("<Hangup/>");
  });

  it("the sixth call from one number in a day is refused before any AI cost", async () => {
    const { base } = await signedServer();
    for (let i = 0; i < 5; i++) expect((await post(base, "/twiml", { From: "+15550100002", CallSid: `CA-l${i}` })).body).toContain("<ConversationRelay");
    const sixth = await post(base, "/twiml", { From: "+15550100002", CallSid: "CA-l6" });
    expect(sayTextFromTwiml(sixth.body)).toBe("You've reached today's limit of 5 demo calls from this number. Please try again tomorrow.");
  });
});

describe("end-to-end calls over the real WebSocket (offline brain)", () => {
  it("full demo flow: valve, late, change of mind, callback memory, circuitous lookup", async () => {
    const { ctx, base } = await startLocalServer({ wordDelayMs: 0 });
    open.push(ctx);
    const r = await runScenario("callback", base);
    expect(r.failures).toEqual([]);
  });

  it("handoff: crew caller is dialed to dispatch with a 6-field whisper; demo caller is not", async () => {
    const { ctx, base } = await startLocalServer({ wordDelayMs: 0 });
    open.push(ctx);
    const r = await runScenario("handoff", base);
    expect(r.failures).toEqual([]);
    expect(r.numbers.handoff_fields).toBe("6/6");
  });

  it("interrupt mid-sentence over the socket", async () => {
    const { ctx, base } = await startLocalServer({ wordDelayMs: 10 });
    open.push(ctx);
    const r = await runScenario("interrupt", base);
    expect(r.failures).toEqual([]);
  });

  it("dashboard shows the board with masked numbers only", async () => {
    const { ctx, base } = await startLocalServer({ wordDelayMs: 0 });
    open.push(ctx);
    const c = new RelayCallClient(base, "+15550100077");
    await c.dial();
    await c.say("I'm running about ninety minutes late.");
    await c.say("Yes.");
    await c.hangup();
    const html = await (await fetch(base + "/dashboard")).text();
    expect(html).toContain("***0077");
    expect(html).not.toContain("5550100077");
    expect(html).toContain("Greenway Dental");
    expect((html.match(/<span class="pill">queued<\/span>/g) ?? []).length).toBe(3);
    expect(await (await fetch(base + "/healthz")).json()).toMatchObject({ ok: true, llm: "offline-rules" });
  });
});
