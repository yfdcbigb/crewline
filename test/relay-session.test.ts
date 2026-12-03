import path from "node:path";
import { describe, expect, it } from "vitest";
import { RelaySession, normalizeHistory, type RelayOutbound } from "../src/relay-session.js";
import { CallGuard } from "../src/call-guard.js";
import { CallerMemoryStore } from "../src/caller-memory.js";
import { MemoryMetrics, type MetricEvent } from "../src/call-metrics.js";
import { OfflineLlm } from "../src/llm-offline.js";
import type { AppConfig } from "../src/config.js";
import type { ConvMessage, LlmClient } from "../src/llm.js";
import { ScriptedLlm, day, testConfig, testStore, words } from "./test-helpers.js";

function harness(llm: LlmClient, overrides: Partial<AppConfig> = {}) {
  const config = testConfig(overrides);
  const store = testStore(config);
  const memory = new CallerMemoryStore(path.join(config.dataDir, "runtime"));
  const metrics = new MemoryMetrics();
  const guard = new CallGuard(config);
  const sent: RelayOutbound[] = [];
  const state = { closed: false };
  const make = () =>
    new RelaySession({ config, llm, store, memory, metrics, guard, send: (m) => sent.push(m), close: () => (state.closed = true), speechMs: () => 0 });
  const session = make();
  const token = guard.issueSessionToken({ callerKey: "caller1", callerMasked: "***0001", isCrew: true, greeting: "Hi Alex, it's Crewline.", callSid: "CA1" });
  const h = {
    config, store, memory, metrics, guard, sent, state, session, token, make,
    setup: (s = session, tok: string | null = token) =>
      s.handle(JSON.stringify({ type: "setup", sessionId: "VX1", callSid: "CA1", from: "+15550100001", customParameters: tok ? { sessionToken: tok } : {} })),
    prompt: (text: string, s = session) => s.handle(JSON.stringify({ type: "prompt", voicePrompt: text, lang: "en-US", last: true })),
    interrupt: (heard: string, s = session) => s.handle(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 800 })),
    spoken: () => sent.filter((m): m is Extract<RelayOutbound, { type: "text" }> => m.type === "text").map((m) => m.token).join(""),
    ends: () => sent.filter((m): m is Extract<RelayOutbound, { type: "end" }> => m.type === "end").map((m) => JSON.parse(m.handoffData)),
    events: <K extends MetricEvent["ev"]>(ev: K) => metrics.events.filter((e): e is Extract<MetricEvent, { ev: K }> => e.ev === ev),
  };
  return h;
}

/** Every tool_use must be answered by a tool_result in the very next message; roles must alternate. */
function expectValidHistory(history: ConvMessage[]) {
  const msgs = normalizeHistory(history);
  msgs.forEach((m, i) => {
    if (i > 0) expect(m.role).not.toBe(msgs[i - 1].role);
    const ids = m.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
    if (ids.length) {
      const next = msgs[i + 1];
      expect(next?.role).toBe("user");
      const answered = next.content.filter((b) => b.type === "tool_result").map((b) => (b as { tool_use_id: string }).tool_use_id);
      expect(answered).toEqual(expect.arrayContaining(ids));
    }
  });
  expect(msgs[0]?.role ?? "user").toBe("user");
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
};

describe("setup", () => {
  it("closes the socket when setup has no valid session token", async () => {
    const h = harness(new ScriptedLlm([]));
    await h.setup(h.session, null);
    expect(h.state.closed).toBe(true);
    await h.prompt("hello");
    expect(h.sent).toHaveLength(0);
  });

  it("session tokens are single use", async () => {
    const h = harness(new ScriptedLlm([]));
    await h.setup();
    const second = h.make();
    await h.setup(second, h.token);
    expect(second.state).toBe("closed");
  });
});

describe("turn loop", () => {
  it("runs a tool, feeds the result back to the model, and speaks the answer", async () => {
    const llm = new ScriptedLlm([[{ type: "tool_use", id: "t1", name: "get_my_day", input: {} }, { type: "done", stopReason: "tool_use" }], words("You've got five jobs.")]);
    const h = harness(llm);
    await h.setup();
    await h.prompt("what's my day look like");
    expect(h.spoken()).toBe("One sec. You've got five jobs.");
    expect(h.sent.at(-1)).toEqual({ type: "text", token: "", last: true });
    const second = llm.requests[1].messages.at(-1)!;
    expect(second.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
    expect(JSON.parse((second.content[0] as { content: string }).content).ok).toBe(true);
    expectValidHistory(h.session.history);
    expect(h.events("tool")).toEqual([expect.objectContaining({ name: "get_my_day", ok: true })]);
    expect(h.events("turn")[0].first_token_ms).not.toBeNull();
  });

  it("says a fallback line instead of going silent when the model fails", async () => {
    const h = harness(new ScriptedLlm([[{ type: "text", text: "__THROW__" }]]));
    await h.setup();
    await h.prompt("hello?");
    expect(h.spoken()).toBe("Sorry, I hit a snag on my end. Say that again, or say dispatch to reach a person.");
    expect(h.sent.at(-1)).toMatchObject({ last: true });
  });

  it("never leaves dead air when the model returns nothing", async () => {
    const h = harness(new ScriptedLlm([[{ type: "done", stopReason: "end_turn" }]]));
    await h.setup();
    await h.prompt("uh");
    expect(h.spoken()).toBe("Okay. Anything else?");
  });

  it("caps tool rounds per turn and tells the caller", async () => {
    const loop = [{ type: "tool_use" as const, id: "x", name: "get_my_day", input: {} }];
    const h = harness(new ScriptedLlm([loop, loop, loop, loop].map((l, i) => [{ ...l[0], id: `x${i}` }])));
    await h.setup();
    await h.prompt("loop forever");
    expect(h.spoken()).toContain("Sorry, that took more steps than I can do in one go. Want me to get dispatch?");
    expectValidHistory(h.session.history);
  });
});

describe("interruptions (design.md D5)", () => {
  it("interrupt during generation stops the model stream and keeps only what was heard", async () => {
    const llm = new ScriptedLlm([words("Eastside is at twelve hundred Industrial Way, they open at six in the morning.", 25), words("Got it.")]);
    const h = harness(llm);
    await h.setup();
    const turn = h.prompt("where's the depot");
    await until(() => h.sent.length >= 3);
    const heard = h.spoken();
    const before = h.sent.length;
    await h.interrupt(heard);
    await turn;
    expect(h.sent.length).toBe(before); // nothing more was sent after the interrupt
    const ev = h.events("interrupt")[0];
    expect(ev.during).toBe("generation");
    expect(ev.server_abort_ms).toBeLessThan(50);
    expect(ev.twilio_duration_until_interrupt_ms).toBe(800);
    const lastAssistant = h.session.history.filter((m) => m.role === "assistant").at(-1)!;
    expect(lastAssistant.content).toEqual([{ type: "text", text: `${heard.trimEnd()}—` }]);

    await h.prompt("yeah I know where it is");
    const sentToModel = llm.requests[1].messages;
    expect(sentToModel.at(-2)!.content).toEqual([{ type: "text", text: `${heard.trimEnd()}—` }]);
    expect(h.spoken().endsWith("Got it.")).toBe(true);
    expectValidHistory(h.session.history);
  });

  it("interrupt after generation finished (audio still playing) truncates the stored reply", async () => {
    const h = harness(new ScriptedLlm([words("Greenway is at 5 Harbor Road. Back door code 4 4 1 9. Ask for Dana.")]));
    await h.setup();
    await h.prompt("greenway?");
    await h.interrupt("Greenway is at 5 Harbor Road.");
    const lastAssistant = h.session.history.at(-1)!;
    expect(lastAssistant.content).toEqual([{ type: "text", text: "Greenway is at 5 Harbor Road.—" }]);
    expect(h.events("interrupt")[0]).toMatchObject({ during: "playback", server_abort_ms: 0 });
  });

  it("an interrupt that cuts off a tool turn keeps the tool result in history", async () => {
    const llm = new ScriptedLlm([
      [{ type: "tool_use", id: "t1", name: "check_parts", input: { part_query: "3/4 ball valve" } }],
      words("None on the van. Eastside depot has four, and Westgate has one left.", 25),
      words("Sure."),
    ]);
    const h = harness(llm);
    await h.setup();
    const turn = h.prompt("do we have a three quarter valve");
    await until(() => /None on/.test(h.spoken()));
    await h.interrupt(h.spoken());
    await turn;
    await h.prompt("hold one at Eastside");
    expectValidHistory(h.session.history);
    expect(llm.requests[2].messages.some((m) => m.content.some((b) => b.type === "tool_result"))).toBe(true);
  });

  it("a new prompt while still generating stops the old reply without losing it", async () => {
    const llm = new ScriptedLlm([words("Let me read you the whole schedule from the top of the day.", 30), words("Okay.")]);
    const h = harness(llm);
    await h.setup();
    const first = h.prompt("schedule");
    await until(() => h.sent.length >= 2);
    await h.prompt("never mind");
    await first;
    expectValidHistory(h.session.history);
    expect(h.spoken().endsWith("Okay.")).toBe(true);
  });
});

describe("handoff and call endings", () => {
  it("transfer ends the relay session with handoff data; no filler before it", async () => {
    const llm = new ScriptedLlm([[{ type: "tool_use", id: "t1", name: "transfer_to_dispatcher", input: { reason: "slab leak", urgency: "urgent", summary: "Water through the slab at Patel." } }]]);
    const h = harness(llm);
    await h.setup();
    await h.prompt("I need a supervisor");
    await until(() => h.ends().length > 0);
    expect(h.spoken()).toBe("Okay, passing this to dispatch now.");
    expect(h.ends()[0]).toEqual({ reasonCode: "live-agent-handoff", tenantKey: "caller1", ticketId: "H-1", isCrew: true });
    expect(h.session.state).toBe("ending");
  });

  it("pressing 0 goes straight to dispatch", async () => {
    const h = harness(new ScriptedLlm([]));
    await h.setup();
    await h.session.handle(JSON.stringify({ type: "dtmf", digit: "0" }));
    await until(() => h.ends().length > 0);
    expect(h.ends()[0].reasonCode).toBe("live-agent-handoff");
  });

  it("ends the call at the time limit", async () => {
    const h = harness(new ScriptedLlm([]), { maxCallSeconds: 1 });
    await h.setup();
    await until(() => h.ends().length > 0, 2500);
    expect(h.ends()[0].reasonCode).toBe("time-limit");
  });

  it("ends the call after too many model turns", async () => {
    const h = harness(new ScriptedLlm([words("One."), words("Two.")]), { maxLlmTurnsPerCall: 1 });
    await h.setup();
    await h.prompt("a");
    await h.prompt("b");
    await until(() => h.ends().length > 0);
    expect(h.ends()[0].reasonCode).toBe("turn-limit");
  });
});

describe("full conversation with the offline brain", () => {
  it("'yes — actually no' commits the plan and then applies the correction", async () => {
    const h = harness(new OfflineLlm());
    await h.setup();
    await h.prompt("I'm running about ninety minutes late.");
    await h.prompt("Yes — actually no, put Rossi on the day after instead.");
    const t = h.session.tenant!;
    expect(t.jobs.find((j) => j.id === "J-105")).toMatchObject({ date: day(2), start: "08:00" });
    expect(t.jobs.find((j) => j.id === "J-103")).toMatchObject({ start: "13:50" });
    const rossiTexts = t.outbox.filter((m) => m.job_id === "J-105");
    expect(rossiTexts.map((m) => m.status)).toEqual(["cancelled", "queued"]); // Rossi gets one text, not two
    expectValidHistory(h.session.history);
  });

  it("records memory when the call closes", async () => {
    const h = harness(new OfflineLlm());
    await h.setup();
    await h.prompt("I need a three-quarter inch ball valve.");
    h.session.onClose();
    const mem = h.memory.get("caller1")!;
    expect(mem.calls).toBe(1);
    expect(mem.last_call_actions).toEqual(["one three-quarter inch brass ball valve held at Eastside depot"]);
    expect(h.events("call")[0]).toMatchObject({ tool_ok: 2, tool_total: 2 });
  });
});
