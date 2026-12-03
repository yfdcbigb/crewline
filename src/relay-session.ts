import { performance } from "node:perf_hooks";
import path from "node:path";
import type { AppConfig } from "./config.js";
import type { CallGuard } from "./call-guard.js";
import type { CallerMemory, CallerMemoryStore } from "./caller-memory.js";
import type { MetricsSink } from "./call-metrics.js";
import type { JobStore, Tenant } from "./job-store.js";
import type { Block, ConvMessage, LlmClient, ToolResultBlock } from "./llm.js";
import { FAILURE_LINES, executeTool, toolDefinitions, type ToolContext, type ToolResult } from "./field-tools.js";
import { STATIC_SYSTEM_PROMPT, buildGreeting, dynamicSystemPrompt } from "./agent-prompt.js";

/** Messages Twilio ConversationRelay sends us (subset we use). */
export type RelayInbound =
  | { type: "setup"; sessionId?: string; callSid?: string; from?: string; to?: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number | string }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description?: string }
  | { type: "info"; name?: string; value?: unknown };

/** Messages we send to ConversationRelay. */
export type RelayOutbound = { type: "text"; token: string; last: boolean } | { type: "end"; handoffData: string };

export interface HandoffData {
  reasonCode: "live-agent-handoff" | "time-limit" | "turn-limit";
  tenantKey?: string;
  ticketId?: string;
  isCrew?: boolean;
}

export interface SessionDeps {
  config: AppConfig;
  llm: LlmClient;
  store: JobStore;
  memory: CallerMemoryStore;
  metrics: MetricsSink;
  guard: CallGuard;
  send: (msg: RelayOutbound) => void;
  close: () => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
  /** How long to wait before sending `end` so the last line can finish playing (tests pass () => 0). */
  speechMs?: (text: string) => number;
}

const MAX_ROUNDS_PER_TURN = 4;
const FILLER = "One sec. ";
const FALLBACK_LINE = "Sorry, I hit a snag on my end. Say that again, or say dispatch to reach a person.";
const TRANSFER_LINE = "Okay, passing this to dispatch now.";
const TIME_WARNING = "Heads up, this demo line wraps up in twenty seconds.";

interface ActiveTurn {
  ac: AbortController;
  done: Promise<void>;
  /** What Twilio says the caller heard before interrupting; null = not interrupted by speech. */
  heard: string | null;
}

export class RelaySession {
  state: "awaiting_setup" | "active" | "ending" | "closed" = "awaiting_setup";
  readonly history: ConvMessage[] = [];
  callId = "";
  tenant?: Tenant;
  endedBy = "caller_hangup";

  private callerKey = "";
  private callerMasked = "";
  private isCrew = false;
  private memoryAtStart?: CallerMemory;
  private greeting = "";
  private disabledTools: string[] = [];
  private toolCtx?: ToolContext;
  private active?: ActiveTurn;
  private lastTurnStart = 0;
  private turns = 0;
  private interrupts = 0;
  private toolOk = 0;
  private toolTotal = 0;
  private startedAt = 0;
  private timers: NodeJS.Timeout[] = [];
  private readonly now: () => number;

  constructor(private readonly deps: SessionDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  private log(msg: string, extra?: Record<string, unknown>) {
    this.deps.log?.(msg, { call: this.callId, ...extra });
  }

  async handle(raw: string): Promise<void> {
    let msg: RelayInbound;
    try {
      msg = JSON.parse(raw) as RelayInbound;
    } catch {
      this.log("ignoring non-JSON message");
      return;
    }
    switch (msg.type) {
      case "setup":
        return this.onSetup(msg);
      case "prompt":
        return this.onPrompt(msg);
      case "interrupt":
        return this.onInterrupt(msg);
      case "dtmf":
        return this.onDtmf(msg);
      case "error":
        this.log("relay error", { description: msg.description });
        return;
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound handlers
  // -------------------------------------------------------------------------

  private onSetup(msg: Extract<RelayInbound, { type: "setup" }>) {
    if (this.state !== "awaiting_setup") return;
    const grant = this.deps.guard.consumeSessionToken(msg.customParameters?.sessionToken, msg.callSid);
    if (!grant) {
      this.log("setup rejected: missing or invalid session token");
      this.state = "closed";
      this.deps.close();
      return;
    }
    const { config, store } = this.deps;
    this.callId = msg.callSid || msg.sessionId || `local-${Date.now()}`;
    this.callerKey = grant.callerKey;
    this.callerMasked = grant.callerMasked;
    this.isCrew = grant.isCrew;
    this.tenant = store.getTenant(this.callerKey, this.callerMasked);
    this.memoryAtStart = this.deps.memory.get(this.callerKey);
    this.greeting = grant.greeting || buildGreeting(this.tenant, this.memoryAtStart);
    if (config.allowSimProfiles && msg.customParameters?.simProfile === "manual") this.disabledTools = ["shift_my_day"];
    this.toolCtx = {
      tenant: this.tenant,
      store,
      callId: this.callId,
      callerMasked: this.callerMasked,
      isCrew: this.isCrew,
      handoffLogPath: path.join(config.dataDir, "runtime", "handoffs.jsonl"),
    };
    this.state = "active";
    this.startedAt = this.now();
    if (config.maxCallSeconds > 30) {
      this.timers.push(setTimeout(() => this.onTimeWarning(), (config.maxCallSeconds - 20) * 1000));
    }
    if (config.maxCallSeconds > 0) {
      this.timers.push(setTimeout(() => this.onTimeLimit(), config.maxCallSeconds * 1000));
    }
    this.log("call started", { llm: this.deps.llm.name, crew: this.isCrew });
  }

  private async onPrompt(msg: Extract<RelayInbound, { type: "prompt" }>) {
    if (this.state !== "active") return;
    if (msg.last === false) return; // partial prompts are not enabled; ignore if they arrive
    const text = (msg.voicePrompt ?? "").trim();
    if (!text) return;
    if (this.deps.config.logTranscripts) this.log("caller", { text });
    if (this.active) {
      // Caller spoke again while we were still generating: stop, keep what was generated.
      const prev = this.active;
      prev.ac.abort();
      await prev.done;
    }
    this.appendUserText(text);
    await this.runTurn();
  }

  private async onInterrupt(msg: Extract<RelayInbound, { type: "interrupt" }>) {
    const t0 = this.now();
    this.interrupts += 1;
    const heard = msg.utteranceUntilInterrupt ?? "";
    const twilioMs = msg.durationUntilInterruptMs === undefined ? null : Number(msg.durationUntilInterruptMs);
    const active = this.active;
    if (active) {
      active.heard = heard;
      active.ac.abort();
      await active.done;
      this.deps.metrics.log({ ev: "interrupt", call: this.callId, during: "generation", server_abort_ms: round1(this.now() - t0), twilio_duration_until_interrupt_ms: twilioMs });
    } else {
      // Generation already finished; Twilio stopped the audio. Make history match what was heard.
      this.truncateHistory(this.lastTurnStart, "", heard);
      this.deps.metrics.log({ ev: "interrupt", call: this.callId, during: "playback", server_abort_ms: 0, twilio_duration_until_interrupt_ms: twilioMs });
    }
  }

  private async onDtmf(msg: Extract<RelayInbound, { type: "dtmf" }>) {
    if (this.state !== "active" || msg.digit !== "0") return;
    if (this.active) {
      this.active.ac.abort();
      await this.active.done;
    }
    const result = this.runTool("transfer_to_dispatcher", { reason: "Caller pressed 0 for dispatch", urgency: "normal", summary: "Caller pressed 0 on the keypad." });
    if (result.ok && this.toolCtx?.transfer) this.finishWithTransfer("");
  }

  private onTimeWarning() {
    if (this.state !== "active" || this.active) return;
    this.sendText(TIME_WARNING, true);
  }

  private async onTimeLimit() {
    if (this.state !== "active") return;
    if (this.active) {
      this.active.ac.abort();
      await this.active.done;
    }
    this.endCall({ reasonCode: "time-limit", tenantKey: this.callerKey }, 0);
  }

  /** Called when the WebSocket closes (caller hung up, or Twilio ended the session). */
  onClose(): void {
    if (this.state === "closed" && !this.tenant) return;
    const wasActive = this.state === "active" || this.state === "ending";
    this.state = "closed";
    for (const t of this.timers) clearTimeout(t);
    this.active?.ac.abort();
    if (wasActive && this.tenant) {
      this.deps.memory.recordCall(this.callerKey, this.tenant, this.callId);
      this.deps.metrics.log({
        ev: "call",
        call: this.callId,
        llm: this.deps.llm.name,
        duration_s: round1((this.now() - this.startedAt) / 1000),
        turns: this.turns,
        tool_ok: this.toolOk,
        tool_total: this.toolTotal,
        interrupts: this.interrupts,
        ended_by: this.endedBy,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Turn loop: stream model output to Twilio, run tools, feed results back
  // -------------------------------------------------------------------------

  private async runTurn(): Promise<void> {
    const { config, llm } = this.deps;
    this.turns += 1;
    const turn = this.turns;
    if (turn > config.maxLlmTurnsPerCall) {
      this.sendText("We've hit the limit for one call. Everything's saved; call back anytime.", true);
      this.endCall({ reasonCode: "turn-limit", tenantKey: this.callerKey }, (this.deps.speechMs ?? estimateSpeechMs)("We've hit the limit for one call. Everything's saved; call back anytime."));
      return;
    }

    let resolveDone!: () => void;
    const active: ActiveTurn = { ac: new AbortController(), done: new Promise<void>((r) => (resolveDone = r)), heard: null };
    this.active = active;
    this.lastTurnStart = this.history.length;
    const t0 = this.now();
    let firstTokenAt: number | null = null;
    let firstAfterTools: number | null = null;
    let rounds = 0;
    let toolCalls = 0;
    let spokenThisTurn = "";
    const speak = (token: string) => {
      if (!token) return;
      if (firstTokenAt === null) firstTokenAt = this.now();
      spokenThisTurn += token;
      this.sendText(token, false);
    };

    try {
      for (let round = 0; round < MAX_ROUNDS_PER_TURN; round++) {
        rounds += 1;
        const roundStart = this.now();
        let roundText = "";
        const uses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
        try {
          for await (const ev of llm.stream({
            systemStatic: STATIC_SYSTEM_PROMPT,
            systemDynamic: this.systemDynamic(),
            messages: normalizeHistory(this.history),
            tools: toolDefinitions(this.disabledTools),
            maxTokens: config.maxTokensPerReply,
            signal: active.ac.signal,
          })) {
            if (active.ac.signal.aborted) break;
            if (ev.type === "text") {
              if (round > 0 && firstAfterTools === null && ev.text) firstAfterTools = this.now() - roundStart;
              roundText += ev.text;
              speak(ev.text);
            } else if (ev.type === "tool_use") {
              uses.push(ev);
            }
          }
        } catch (err) {
          if (!active.ac.signal.aborted) throw err;
        }

        if (active.ac.signal.aborted) {
          this.truncateHistory(this.lastTurnStart, roundText, active.heard);
          return;
        }

        const onlyTransfer = uses.length > 0 && uses.every((u) => u.name === "transfer_to_dispatcher");
        if (uses.length && !roundText.trim() && round === 0 && !onlyTransfer) {
          roundText = FILLER;
          speak(FILLER);
        }
        const content: Block[] = [];
        if (roundText) content.push({ type: "text", text: roundText });
        for (const u of uses) content.push({ type: "tool_use", id: u.id, name: u.name, input: u.input });
        if (content.length) this.history.push({ role: "assistant", content });
        if (!uses.length) break;

        const results: ToolResultBlock[] = uses.map((u) => {
          const r = this.runTool(u.name, u.input);
          return { type: "tool_result", tool_use_id: u.id, content: JSON.stringify(r), ...(r.ok ? {} : { is_error: true }) };
        });
        toolCalls += uses.length;
        this.history.push({ role: "user", content: results });

        if (this.toolCtx?.transfer) {
          this.finishWithTransfer(spokenThisTurn);
          return;
        }
        if (round === MAX_ROUNDS_PER_TURN - 1) {
          const line = "Sorry, that took more steps than I can do in one go. Want me to get dispatch?";
          speak(line);
          this.history.push({ role: "assistant", content: [{ type: "text", text: line }] });
        }
      }
      if (!spokenThisTurn.trim()) {
        const line = "Okay. Anything else?";
        speak(line);
        this.history.push({ role: "assistant", content: [{ type: "text", text: line }] });
      }
      this.sendText("", true);
    } catch (err) {
      this.log("turn failed", { error: String(err) });
      if (this.state === "active") {
        this.sendText((spokenThisTurn ? " " : "") + FALLBACK_LINE, true);
        this.history.push({ role: "assistant", content: [{ type: "text", text: FALLBACK_LINE }] });
      }
    } finally {
      this.deps.metrics.log({
        ev: "turn",
        call: this.callId,
        llm: llm.name,
        turn,
        first_token_ms: firstTokenAt === null ? null : round1(firstTokenAt - t0),
        first_token_after_tools_ms: firstAfterTools === null ? null : round1(firstAfterTools),
        total_ms: round1(this.now() - t0),
        rounds,
        tool_calls: toolCalls,
        aborted: active.ac.signal.aborted,
      });
      if (this.active === active) this.active = undefined;
      resolveDone();
    }
  }

  private runTool(name: string, input: Record<string, unknown>): ToolResult {
    const t0 = this.now();
    let result: ToolResult;
    let error: string | undefined;
    try {
      result = executeTool(name, input, this.toolCtx!);
    } catch (err) {
      error = String(err);
      result = { ok: false, say: FAILURE_LINES.generic() };
    }
    this.toolTotal += 1;
    if (result.ok) this.toolOk += 1;
    this.deps.metrics.log({ ev: "tool", call: this.callId, name, ok: result.ok, ms: round1(this.now() - t0), ...(error ? { error } : {}) });
    return result;
  }

  private finishWithTransfer(spokenSoFar: string) {
    const handoff = this.toolCtx!.transfer!;
    const line = (spokenSoFar && !/\s$/.test(spokenSoFar) ? " " : "") + TRANSFER_LINE;
    this.sendText(line, true);
    this.history.push({ role: "assistant", content: [{ type: "text", text: TRANSFER_LINE }] });
    this.endCall({ reasonCode: "live-agent-handoff", tenantKey: this.callerKey, ticketId: handoff.ticket_id, isCrew: this.isCrew }, (this.deps.speechMs ?? estimateSpeechMs)(spokenSoFar + line));
  }

  private endCall(data: HandoffData, delayMs: number) {
    if (this.state !== "active") return;
    this.state = "ending";
    this.endedBy = data.reasonCode;
    const send = () => {
      if (this.state === "closed") return;
      this.deps.send({ type: "end", handoffData: JSON.stringify(data) });
    };
    if (delayMs > 0) this.timers.push(setTimeout(send, delayMs));
    else send();
  }

  // -------------------------------------------------------------------------
  // History helpers
  // -------------------------------------------------------------------------

  private systemDynamic(): string {
    return `${dynamicSystemPrompt(this.tenant!, this.memoryAtStart)}\nYou already greeted the caller with: "${this.greeting}"`;
  }

  private appendUserText(text: string) {
    const last = this.history[this.history.length - 1];
    if (last?.role === "user") last.content.push({ type: "text", text });
    else this.history.push({ role: "user", content: [{ type: "text", text }] });
  }

  /**
   * Make the assistant side of history match what the caller actually heard.
   * `heard` is Twilio's utteranceUntilInterrupt; null means "not cut off, keep everything".
   */
  private truncateHistory(fromIndex: number, pendingText: string, heard: string | null) {
    if (heard === null) {
      if (pendingText) this.history.push({ role: "assistant", content: [{ type: "text", text: pendingText }] });
      return;
    }
    const textBlocks: Array<{ block: { type: "text"; text: string } }> = [];
    for (let i = fromIndex; i < this.history.length; i++) {
      const m = this.history[i];
      if (m.role !== "assistant") continue;
      for (const b of m.content) if (b.type === "text") textBlocks.push({ block: b });
    }
    const pending = { type: "text" as const, text: pendingText };
    if (pendingText) textBlocks.push({ block: pending });
    const full = textBlocks.map((t) => t.block.text).join("");
    const h = heard.trim();
    const at = h ? full.indexOf(h) : -1;
    let keep = h ? (at >= 0 ? at + h.length : Math.min(full.length, h.length)) : 0;
    for (const { block } of textBlocks) {
      if (keep >= block.text.length) {
        keep -= block.text.length;
        continue;
      }
      block.text = keep > 0 ? `${block.text.slice(0, keep).trimEnd()}—` : "";
      keep = 0;
    }
    if (pending.text) this.history.push({ role: "assistant", content: [pending] });
    for (let i = this.history.length - 1; i >= fromIndex; i--) {
      const m = this.history[i];
      if (m.role !== "assistant") continue;
      m.content = m.content.filter((b) => b.type !== "text" || b.text.length > 0);
      if (!m.content.length) this.history.splice(i, 1);
    }
  }

  private sendText(token: string, last: boolean) {
    if (this.state === "closed") return;
    this.deps.send({ type: "text", token, last });
  }
}

/** Merge consecutive same-role messages, drop empty ones, and make sure history starts with the caller. */
export function normalizeHistory(history: ConvMessage[]): ConvMessage[] {
  const out: ConvMessage[] = [];
  for (const m of history) {
    if (!m.content.length) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content = [...prev.content, ...m.content];
    else out.push({ role: m.role, content: [...m.content] });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

/** Rough time TTS needs to say `text` (~2.6 words/s), so `end` doesn't cut the last sentence. */
export function estimateSpeechMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.min(8000, Math.round((words / 2.6) * 1000) + 600);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
