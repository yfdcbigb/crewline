import type { ConvMessage, LlmClient, LlmEvent, LlmRequest, ToolResultBlock, ToolUseBlock } from "./llm.js";
import { addDays, speakSlot, speakTime, weekdayName } from "./job-store.js";

/**
 * Deterministic stand-in for the language model, used by tests and `npm run sim`.
 * It speaks the same streaming protocol as the real model (text deltas + tool_use),
 * so the whole call path — tools, interruptions, memory, handoff — runs offline
 * without any paid API call. It only understands the demo scenarios; it is not the product brain.
 */
export class OfflineLlm implements LlmClient {
  readonly name = "offline-rules";
  private counter = 0;

  constructor(private readonly wordDelayMs = 0) {}

  async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
    const decision = decide(req);
    if (decision.text) {
      const words = decision.text.split(/(?<=\s)/);
      for (const w of words) {
        if (req.signal.aborted) return;
        if (this.wordDelayMs) await sleep(this.wordDelayMs, req.signal);
        if (req.signal.aborted) return;
        yield { type: "text", text: w };
      }
    }
    for (const t of decision.tools ?? []) {
      if (req.signal.aborted) return;
      this.counter += 1;
      yield { type: "tool_use", id: `toolu_offline_${this.counter}`, name: t.name, input: t.input };
    }
    yield { type: "done", stopReason: decision.tools?.length ? "tool_use" : "end_turn" };
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

interface Decision { text?: string; tools?: Array<{ name: string; input: Record<string, unknown> }> }
interface RosterJob { id: string; customer: string; date: string; start: string }

// ---------------------------------------------------------------------------

function decide(req: LlmRequest): Decision {
  const last = req.messages[req.messages.length - 1];
  const results = last?.role === "user" ? (last.content.filter((b) => b.type === "tool_result") as ToolResultBlock[]) : [];
  if (results.length) return afterTools(req, results);
  return onUtterance(req, userText(last));
}

function userText(m: ConvMessage | undefined): string {
  if (!m || m.role !== "user") return "";
  return m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join(" ").trim();
}

function allUserTexts(messages: ConvMessage[]): string[] {
  return messages.filter((m) => m.role === "user").map(userText).filter(Boolean);
}

function toolUses(messages: ConvMessage[]): ToolUseBlock[] {
  return messages.flatMap((m) => (m.role === "assistant" ? (m.content.filter((b) => b.type === "tool_use") as ToolUseBlock[]) : []));
}

function hasTool(req: LlmRequest, name: string): boolean {
  return req.tools.some((t) => t.name === name);
}

function today(req: LlmRequest): string {
  return req.systemDynamic.match(/today = \w+ (\d{4}-\d{2}-\d{2})/)?.[1] ?? new Date().toISOString().slice(0, 10);
}

function roster(req: LlmRequest): RosterJob[] {
  const out: RosterJob[] = [];
  for (const m of req.systemDynamic.matchAll(/(J-\d{3}) (.+?) (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})-/g)) {
    out.push({ id: m[1], customer: m[2], date: m[3], start: m[4] });
  }
  return out;
}

const LATE_RE = /\b(late|behind|running over|held up)\b/i;

const NUMBER_WORDS: Record<string, number> = {
  ten: 10, fifteen: 15, twenty: 20, "twenty five": 25, thirty: 30, "thirty five": 35, forty: 40, "forty five": 45,
  fifty: 50, sixty: 60, seventy: 70, "seventy five": 75, eighty: 80, ninety: 90,
};

export function parseMinutes(text: string): number | undefined {
  const t = text.toLowerCase().replace(/-/g, " ");
  if (/\b(an? |one )?hour and a half\b/.test(t)) return 90;
  if (/\bhalf (an )?hour\b/.test(t)) return 30;
  if (/\b(two|2) hours\b/.test(t)) return 120;
  if (/\b(an|one|1) hour\b/.test(t)) return 60;
  const digits = t.match(/\b(\d{1,3})\s*(min|mins|minutes)\b/);
  if (digits) return Number(digits[1]);
  const hours = t.match(/\b(\d(?:\.\d)?)\s*hours?\b/);
  if (hours) return Math.round(Number(hours[1]) * 60);
  for (const [w, n] of Object.entries(NUMBER_WORDS).sort((a, b) => b[0].length - a[0].length)) {
    if (new RegExp(`\\b${w}( minutes| mins)?\\b`).test(t) && (/\bminutes?|mins?\b/.test(t) || LATE_RE.test(t) || /\blike\b/.test(t))) return n;
  }
  return undefined;
}

function parseDayOffset(text: string, todayDate: string): number | undefined {
  const t = text.toLowerCase();
  if (/\bday after( tomorrow)?\b/.test(t)) return 2;
  if (/\btomorrow\b/.test(t)) return 1;
  if (/\btoday|this afternoon\b/.test(t)) return 0;
  for (let i = 1; i <= 7; i++) {
    if (t.includes(weekdayName(addDays(todayDate, i)).toLowerCase())) return i;
  }
  return undefined;
}

function parseClock(text: string): string | undefined {
  const m = text.toLowerCase().match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=\b|$)/);
  if (!m || (!m[2] && !m[3])) return undefined;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const pm = m[3]?.startsWith("p");
  if (pm && h < 12) h += 12;
  if (!m[3] && h < 7) h += 12;
  if (h > 23 || min > 59) return undefined;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function mentionedJob(text: string, jobs: RosterJob[]): RosterJob | undefined {
  const t = text.toLowerCase();
  return jobs.find((j) => t.includes(j.customer.toLowerCase()) || t.includes(j.customer.toLowerCase().split(" ")[0]));
}

/** Uncommitted shift_my_day preview that the caller has not yet confirmed. */
function pendingShift(messages: ConvMessage[]): number | undefined {
  const uses = toolUses(messages).filter((u) => u.name === "shift_my_day");
  const lastUse = uses[uses.length - 1];
  if (!lastUse || lastUse.input.commit === true) return undefined;
  return Number(lastUse.input.delay_minutes);
}

function lateQuestionPending(req: LlmRequest): boolean {
  if (toolUses(req.messages).some((u) => u.name === "shift_my_day")) return false;
  return allUserTexts(req.messages).some((t) => LATE_RE.test(t));
}

function onUtterance(req: LlmRequest, text: string): Decision {
  const t = text.toLowerCase();
  const jobs = roster(req);
  const day0 = today(req);

  if (/\b(supervisor|dispatch|dispatcher|human|real person|manager|somebody|someone)\b/.test(t) || /\bgas\b/.test(t)) {
    const urgent = /\b(leak|leaking|flood|flooding|water coming|gas|slab|spark|fire|urgent|emergency)\b/.test(t);
    return { tools: [{ name: "transfer_to_dispatcher", input: { reason: text.slice(0, 200), urgency: urgent ? "urgent" : "normal", summary: text.slice(0, 400) } }] };
  }
  if (/\b(undo|scratch that|cancel that|take that back)\b/.test(t)) {
    return { tools: [{ name: "undo_change", input: { change_id: "last" } }] };
  }

  const pending = pendingShift(req.messages);
  if (pending !== undefined && /\b(yes|yeah|yep|sure|do it|go ahead|sounds good|okay|ok|actually)\b/.test(t)) {
    const tools: Decision["tools"] = [{ name: "shift_my_day", input: { delay_minutes: pending, commit: true } }];
    const job = /\b(put|move|make|push)\b/.test(t) ? mentionedJob(t, jobs) : undefined;
    const offset = parseDayOffset(t, day0);
    if (job && offset !== undefined) {
      const time = parseClock(t) ?? planTimeFor(req.messages, job.id) ?? job.start;
      tools.push({ name: "reschedule_job", input: { job_id: job.id, new_start: `${addDays(day0, offset)}T${time}` } });
    }
    return { tools };
  }

  const minutes = parseMinutes(t);
  if (minutes !== undefined && (LATE_RE.test(t) || lateQuestionPending(req))) {
    if (!hasTool(req, "shift_my_day")) {
      return { text: "I can't move your whole day in one go on this line. Tell me each job you want to move and when." };
    }
    return { tools: [{ name: "shift_my_day", input: { delay_minutes: minutes, commit: false } }] };
  }

  if (/\b(valve|valves|part|parts|coupling|cartridge|fitting|supply line|pex)\b/.test(t)) {
    return { tools: [{ name: "check_parts", input: { part_query: text.slice(0, 120) } }] };
  }
  if (LATE_RE.test(t)) return { text: "How late are you running?" };

  if (/\b(move|put|push|reschedule)\b/.test(t)) {
    const job = mentionedJob(t, jobs);
    const offset = parseDayOffset(t, day0) ?? 0;
    const time = parseClock(t) ?? (offset > 0 ? job?.start : undefined);
    if (job && time) return { tools: [{ name: "reschedule_job", input: { job_id: job.id, new_start: `${addDays(day0, offset)}T${time}` } }] };
    if (job) return { text: `When should ${job.customer} be?` };
  }

  if (/\b(i know|got it|okay|ok|cool|alright|all right)\b/.test(t)) {
    return { text: lateQuestionPending(req) ? "Got it. How late are you running?" : "Got it." };
  }
  if (/\b(thanks|thank you)\b/.test(t)) return { text: "Anytime. Anything else?" };
  if (/\b(bye|that's all|that's it|nothing else)\b/.test(t)) return { text: "Okay, talk soon." };

  if (/\b(code|gate|door|address|where|lockbox|notes|place|j-\d{3})\b/.test(t) || mentionedJob(t, jobs)) {
    return { tools: [{ name: "find_job", input: { query: text.slice(0, 200) } }] };
  }
  if (/\b(schedule|my day|what'?s next|next job|jobs)\b/.test(t)) return { tools: [{ name: "get_my_day", input: {} }] };
  if (/\b(done|finished|wrapped up|completed)\b/.test(t)) {
    const cur = req.systemDynamic.match(/Current job: (J-\d{3})/)?.[1];
    if (cur) return { tools: [{ name: "update_job_status", input: { job_id: cur, status: "completed" } }] };
  }
  return { text: "Sorry, I didn't catch that. I can check your schedule or parts, or move jobs if you're running late." };
}

function planTimeFor(messages: ConvMessage[], jobId: string): string | undefined {
  for (const m of [...messages].reverse()) {
    for (const b of m.content) {
      if (b.type !== "tool_result") continue;
      const data = safeParse(b.content)?.data as { plan?: Array<{ job_id: string; action: string; new_start: string }> } | undefined;
      const entry = data?.plan?.find((e) => e.job_id === jobId && e.action === "move");
      if (entry) return entry.new_start;
    }
  }
  return undefined;
}

function safeParse(s: string): Record<string, any> | undefined {
  try {
    return JSON.parse(s) as Record<string, any>;
  } catch {
    return undefined;
  }
}

function afterTools(req: LlmRequest, results: ToolResultBlock[]): Decision {
  const uses = toolUses(req.messages);
  const nameOf = (id: string) => uses.find((u) => u.id === id)?.name ?? "";
  const parsed = results.map((r) => ({ name: nameOf(r.tool_use_id), r: safeParse(r.content) ?? {} }));
  const origin = [...req.messages].reverse().map(userText).find(Boolean) ?? "";

  // Chain: part needed and not on the van -> hold one at the first depot that has it.
  const check = parsed.find((p) => p.name === "check_parts" && p.r.ok);
  if (check && /\bneed\b/i.test(origin) && check.r.data.on_van === 0 && hasTool(req, "reserve_part")) {
    const depot = (check.r.data.depots as Array<{ depot_id: string; in_stock: number }>).find((d) => d.in_stock > 0);
    if (depot) {
      return { text: `${check.r.suggested_reply} `, tools: [{ name: "reserve_part", input: { part_id: check.r.data.part_id, depot_id: depot.depot_id, quantity: 1 } }] };
    }
  }

  // Confirm + change of mind in one breath: describe the final state once.
  const shift = parsed.find((p) => p.name === "shift_my_day" && p.r.ok && p.r.data.committed);
  const resched = parsed.find((p) => p.name === "reschedule_job" && p.r.ok);
  if (shift && resched) {
    const day0 = today(req);
    const override = resched.r.data.job as { id: string; customer: string; date: string; start: string };
    const plan = shift.r.data.plan as Array<{ job_id: string; customer: string; action: string; new_date: string; new_start: string }>;
    const changed = plan.filter((e) => e.action === "slide" || e.action === "move");
    const list = changed.map((e) =>
      e.job_id === override.id ? `${e.customer} ${speakSlot(override.date, override.start, day0)}` : e.action === "slide" ? `${e.customer} ${speakTime(e.new_start)}` : `${e.customer} ${speakSlot(e.new_date, e.new_start, day0)}`,
    );
    const joined = list.length > 1 ? `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}` : list[0];
    return { text: `Done. ${joined}. All ${changed.length === 3 ? "three" : changed.length} customers get a text.` };
  }

  const lines = parsed.map((p) => (p.r.say as string | undefined) ?? (p.r.suggested_reply as string | undefined) ?? "Done.");
  let text = lines.join(" ");
  if (parsed.some((p) => p.name === "reserve_part" && p.r.ok) && lateQuestionPending(req)) text += " How late are you running?";
  if (parsed.some((p) => p.name === "find_job" && p.r.ok) && /\b(code|door|gate|lockbox)\b/i.test(origin)) {
    const d = parsed.find((p) => p.name === "find_job")!.r.data as { customer: string; address: string; access: string };
    text = `${d.customer}, ${d.address}. ${d.access || "There's no access code on file."}`;
  }
  return { text };
}
