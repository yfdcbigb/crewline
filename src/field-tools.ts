import fs from "node:fs";
import path from "node:path";
import {
  JOB_STATUSES,
  StoreError,
  actionsToday,
  addHandoff,
  applyShift,
  availableSlots,
  currentJob,
  describeShiftDone,
  describeShiftPreview,
  findJob,
  findPart,
  jobsToday,
  planShift,
  rescheduleJob,
  reservePart,
  speakSlot,
  speakTime,
  undoChange,
  updateJobStatus,
  countWord,
  type Handoff,
  type Job,
  type JobStatus,
  type JobStore,
  type Tenant,
} from "./job-store.js";

export type ToolName =
  | "get_my_day"
  | "find_job"
  | "update_job_status"
  | "check_parts"
  | "reserve_part"
  | "shift_my_day"
  | "reschedule_job"
  | "undo_change"
  | "transfer_to_dispatcher";

export interface ToolDefinition {
  name: ToolName;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required: string[] };
}

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  /** Failure line the agent must say verbatim. */
  say?: string;
  /** A short, speakable reply the model may reuse (the offline brain uses it directly). */
  suggested_reply?: string;
}

export interface ToolContext {
  tenant: Tenant;
  store: JobStore;
  callId: string;
  callerMasked: string;
  isCrew: boolean;
  handoffLogPath: string;
  /** Set by transfer_to_dispatcher; the session ends the relay with this handoff. */
  transfer?: Handoff;
}

// ---------------------------------------------------------------------------
// Failure lines (design.md D3). The system prompt tells the model to say `say` verbatim.
// ---------------------------------------------------------------------------

const human = (s: string) => s.replace(/_/g, " ");

export const FAILURE_LINES = {
  scheduleUnavailable: () => "I can't pull up your schedule right now. Want me to get dispatch?",
  jobNotFound: (query: string) => `I don't see a job matching '${query}' today. Which customer or street is it?`,
  jobAmbiguous: (a: string, b: string) => `Did you mean ${a} or ${b}?`,
  badTransition: (job: string, from: string) => `I couldn't update ${job} — that status change isn't allowed from ${human(from)}.`,
  statusUnchanged: (job: string, status: string) => `${job} is already marked ${human(status)}.`,
  otherJobActive: (active: string) => `You're still checked in at ${active}. Want me to mark that one done first?`,
  partNotFound: (query: string) => `I can't find a part called '${query}'. Can you give me the size or the part number?`,
  insufficientStock: (depot: string, n: number) =>
    n === 0 ? `${depot} is out of those. Want me to check the other depot?` : `${depot} only has ${n} of those. Want me to hold ${n}, or check the other depot?`,
  shiftFailed: (minutes: number) =>
    `I can't work out a new plan for a delay of ${minutes} minutes. Tell me which job you want to move and I'll do it one by one.`,
  nothingToShift: () => "You don't have any jobs left today to move.",
  slotUnavailable: (customer: string, slots: string[]) =>
    slots.length >= 2
      ? `${customer} isn't available then. I can do ${slots[0]} or ${slots[1]}.`
      : slots.length === 1
        ? `${customer} isn't available then. I can do ${slots[0]}.`
        : `${customer} isn't available then, and I don't have another slot for them. Want me to get dispatch?`,
  jobCompleted: (job: string) => `${job} is already marked completed, so I can't move it.`,
  sameSlot: (job: string) => `${job} is already at that time.`,
  badDateTime: () => "I didn't catch the day and time. When should it be?",
  nothingToUndo: () => "There's nothing left to undo from this call.",
  dispatchNoAnswer: (ticketId: string) =>
    `Dispatch didn't pick up. I've posted ticket ${ticketId} with everything we covered, and they'll call you back.`,
  generic: () => "Something went wrong on my side with that. Want me to get dispatch?",
};

// ---------------------------------------------------------------------------
// Tool schemas (sent to the model)
// ---------------------------------------------------------------------------

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "get_my_day",
    description: "List all of the technician's jobs today in order, with times, customer windows, status and which job they are on now.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "find_job",
    description:
      "Find one job from however the caller refers to it: customer name, street, a description like 'the dental place by the harbor', a job id like J-103, 'next' or 'current'. Returns address, time, access codes and notes. Pass the caller's own words as the query.",
    input_schema: { type: "object", properties: { query: { type: "string", maxLength: 200 } }, required: ["query"] },
  },
  {
    name: "update_job_status",
    description: "Change a job's status, e.g. when the caller says they arrived, finished, or are stuck waiting on parts.",
    input_schema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job id such as J-102" },
        status: { type: "string", enum: JOB_STATUSES.filter((s) => s !== "scheduled") },
        note: { type: "string", maxLength: 200 },
      },
      required: ["job_id", "status"],
    },
  },
  {
    name: "check_parts",
    description: "Check stock for a part on the technician's van and at each depot. Use the caller's description, e.g. 'three-quarter inch ball valve'.",
    input_schema: { type: "object", properties: { part_query: { type: "string", maxLength: 120 } }, required: ["part_query"] },
  },
  {
    name: "reserve_part",
    description: "Hold a part at a depot for pickup. Use ids returned by check_parts.",
    input_schema: {
      type: "object",
      properties: {
        part_id: { type: "string" },
        depot_id: { type: "string" },
        quantity: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["part_id", "depot_id", "quantity"],
    },
  },
  {
    name: "shift_my_day",
    description:
      "When the caller is running late: recompute every remaining job today, keep the ones that still fit the customer's window, and move the ones that don't to the customer's next available slot. Call with commit=false first and read the plan back; only call with commit=true after the caller clearly says yes.",
    input_schema: {
      type: "object",
      properties: {
        delay_minutes: { type: "integer", minimum: 5, maximum: 480 },
        commit: { type: "boolean" },
      },
      required: ["delay_minutes", "commit"],
    },
  },
  {
    name: "reschedule_job",
    description:
      "Move one job to a specific local date and time (format YYYY-MM-DDTHH:MM, use the calendar in the system prompt). Other days must match the customer's available slots; if not, the result lists the slots to offer.",
    input_schema: {
      type: "object",
      properties: { job_id: { type: "string" }, new_start: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$" } },
      required: ["job_id", "new_start"],
    },
  },
  {
    name: "undo_change",
    description: "Undo a change made earlier in this call (use 'last' for the most recent). Use when the caller changes their mind about something already done.",
    input_schema: { type: "object", properties: { change_id: { type: "string", description: "A change id like C-2, or 'last'" } }, required: ["change_id"] },
  },
  {
    name: "transfer_to_dispatcher",
    description:
      "Hand the call to a human dispatcher with full context. Use when the caller asks for a person, a supervisor or dispatch, for safety issues (gas smell, flooding, electrical), or when you cannot help. The call ends on your side after this.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", maxLength: 200, description: "Why the caller needs a human, in a few words" },
        urgency: { type: "string", enum: ["normal", "urgent"] },
        summary: { type: "string", maxLength: 400, description: "One or two sentences of context for the dispatcher" },
      },
      required: ["reason", "urgency", "summary"],
    },
  },
];

export function toolDefinitions(disabled: string[] = []): ToolDefinition[] {
  return TOOL_DEFINITIONS.filter((t) => !disabled.includes(t.name));
}

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

class InputError extends Error {}

function str(input: Record<string, unknown>, key: string, max = 200, required = true): string {
  const v = input[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw new InputError(`${key} is required`);
    return "";
  }
  if (typeof v !== "string") throw new InputError(`${key} must be a string`);
  return v.trim().slice(0, max);
}

function int(input: Record<string, unknown>, key: string, min: number, max: number): number {
  const v = typeof input[key] === "string" ? Number(input[key]) : input[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new InputError(`${key} must be an integer ${min}-${max}`);
  return v;
}

function boolean(input: Record<string, unknown>, key: string): boolean {
  const v = input[key];
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "false") return v === "true";
  throw new InputError(`${key} must be true or false`);
}

// ---------------------------------------------------------------------------
// Implementations
// ---------------------------------------------------------------------------

function jobView(t: Tenant, j: Job) {
  return {
    id: j.id,
    customer: j.customer,
    address: j.address,
    service: j.service,
    when: speakSlot(j.date, j.start, t.date),
    date: j.date,
    start: j.start,
    end: j.end,
    customer_window: `${speakTime(j.window_start)} to ${speakTime(j.window_end)}`,
    status: j.status,
    access: j.access,
    notes: j.notes,
  };
}

function storeErrorToResult(err: StoreError, input: Record<string, unknown>): ToolResult {
  const d = err.details as Record<string, any>;
  const jobName = d.job?.customer ?? String(input.job_id ?? "that job");
  switch (err.code) {
    case "job_not_found":
      return { ok: false, say: FAILURE_LINES.jobNotFound(String(d.query ?? input.job_id ?? "")) };
    case "bad_transition":
      return { ok: false, say: FAILURE_LINES.badTransition(jobName, d.from) };
    case "status_unchanged":
      return { ok: false, say: FAILURE_LINES.statusUnchanged(jobName, d.status) };
    case "other_job_active":
      return { ok: false, say: FAILURE_LINES.otherJobActive(d.active.customer) };
    case "part_not_found":
      return { ok: false, say: FAILURE_LINES.partNotFound(String(d.query)) };
    case "insufficient_stock":
      return { ok: false, say: FAILURE_LINES.insufficientStock(d.depot.name, d.available), data: { available: d.available } };
    case "bad_quantity":
    case "depot_not_found":
      return { ok: false, say: FAILURE_LINES.generic() };
    case "bad_delay":
      return { ok: false, say: FAILURE_LINES.shiftFailed(Number(input.delay_minutes)) };
    case "nothing_to_shift":
      return { ok: false, say: FAILURE_LINES.nothingToShift() };
    case "slot_unavailable":
      return {
        ok: false,
        say: FAILURE_LINES.slotUnavailable(jobName, (d.slots as Array<{ spoken: string }>).map((s) => s.spoken)),
        data: { available_slots: d.slots },
      };
    case "job_completed":
      return { ok: false, say: FAILURE_LINES.jobCompleted(jobName) };
    case "same_slot":
      return { ok: false, say: FAILURE_LINES.sameSlot(jobName) };
    case "bad_datetime":
      return { ok: false, say: FAILURE_LINES.badDateTime() };
    case "nothing_to_undo":
      return { ok: false, say: FAILURE_LINES.nothingToUndo() };
    default:
      return { ok: false, say: FAILURE_LINES.generic() };
  }
}

type Impl = (input: Record<string, unknown>, ctx: ToolContext) => ToolResult;

const IMPLEMENTATIONS: Record<ToolName, Impl> = {
  get_my_day(_input, ctx) {
    const t = ctx.tenant;
    const jobs = jobsToday(t);
    if (!jobs.length) return { ok: false, say: FAILURE_LINES.scheduleUnavailable() };
    const cur = currentJob(t);
    const done = jobs.filter((j) => j.status === "completed");
    const upcoming = jobs.filter((j) => j.status === "scheduled");
    const pieces = [`You've got ${countWord(jobs.length)} jobs today.`];
    if (done.length) pieces.push(`${done.map((j) => j.customer).join(" and ")} ${done.length === 1 ? "is" : "are"} done.`);
    if (cur) pieces.push(`You're at ${cur.customer} until ${speakTime(cur.end)}.`);
    if (upcoming.length) pieces.push(`Then ${upcoming.map((j) => `${j.customer} at ${speakTime(j.start)}`).join(", ")}.`);
    return {
      ok: true,
      data: { now: speakTime(t.clock), current_job_id: cur?.id ?? null, jobs: jobs.map((j) => jobView(t, j)) },
      suggested_reply: pieces.join(" "),
    };
  },

  find_job(input, ctx) {
    const query = str(input, "query");
    const { match, candidates } = findJob(ctx.tenant, query);
    if (!match && candidates.length >= 2) {
      return { ok: false, say: FAILURE_LINES.jobAmbiguous(candidates[0].customer, candidates[1].customer), data: { candidates: candidates.map((j) => jobView(ctx.tenant, j)) } };
    }
    if (!match) return { ok: false, say: FAILURE_LINES.jobNotFound(query) };
    const j = match;
    return {
      ok: true,
      data: jobView(ctx.tenant, j),
      suggested_reply: `${j.customer_full}, ${j.address}, ${speakSlot(j.date, j.start, ctx.tenant.date)}.${j.access ? " " + j.access : ""}`,
    };
  },

  update_job_status(input, ctx) {
    const jobId = str(input, "job_id", 20);
    const status = str(input, "status", 20) as JobStatus;
    if (!JOB_STATUSES.includes(status)) throw new InputError("unknown status");
    const { job, change } = updateJobStatus(ctx.tenant, ctx.callId, jobId, status, str(input, "note", 200, false));
    return { ok: true, data: { change_id: change.id, job: jobView(ctx.tenant, job) }, suggested_reply: `Got it, ${job.customer} is marked ${human(status)}.` };
  },

  check_parts(input, ctx) {
    const query = str(input, "part_query", 120);
    const { match, candidates } = findPart(ctx.store, query);
    if (!match) {
      if (candidates.length >= 2) return { ok: false, say: `Do you mean the ${candidates[0].name} or the ${candidates[1].name}?` };
      return { ok: false, say: FAILURE_LINES.partNotFound(query) };
    }
    const stock = ctx.tenant.stock[match.id];
    const depots = ctx.tenant.depots.map((d) => ({ depot_id: d.id, depot: d.name, address: d.address, hours: d.hours, in_stock: stock.depots[d.id] ?? 0 }));
    const best = depots.find((d) => d.in_stock > 0);
    const reply =
      stock.van > 0
        ? `You've got ${countWord(stock.van)} on the van.`
        : best
          ? `None on the van. ${best.depot} has ${countWord(best.in_stock)}.`
          : "None on the van and both depots are out.";
    return { ok: true, data: { part_id: match.id, part: match.name, on_van: stock.van, depots }, suggested_reply: reply };
  },

  reserve_part(input, ctx) {
    const { reservation, change } = reservePart(ctx.tenant, ctx.store, ctx.callId, str(input, "part_id", 20), str(input, "depot_id", 20), int(input, "quantity", 1, 20));
    const depot = ctx.tenant.depots.find((d) => d.id === reservation.depot_id)!;
    return {
      ok: true,
      data: { change_id: change.id, reservation_id: reservation.id, pickup_by: speakTime(reservation.pickup_by), depot_address: depot.address, depot_hours: depot.hours },
      suggested_reply: `I've held ${countWord(reservation.quantity)} ${reservation.part_name} for you at ${depot.name.replace(/ depot$/, "")} until ${speakTime(reservation.pickup_by)}. ${depot.name.replace(/ depot$/, "")} is at ${depot.address}, they're open ${depot.hours}.`,
    };
  },

  shift_my_day(input, ctx) {
    const delay = int(input, "delay_minutes", 5, 480);
    const commit = boolean(input, "commit");
    if (!commit) {
      const entries = planShift(ctx.tenant, delay);
      return { ok: true, data: { committed: false, delay_minutes: delay, plan: entries }, suggested_reply: describeShiftPreview(entries) };
    }
    const { entries, change, customersChanged } = applyShift(ctx.tenant, ctx.callId, delay);
    return {
      ok: true,
      data: { committed: true, change_id: change.id, customers_notified: customersChanged, plan: entries },
      suggested_reply: describeShiftDone(ctx.tenant, entries, customersChanged),
    };
  },

  reschedule_job(input, ctx) {
    const { job, change, spoken } = rescheduleJob(ctx.tenant, ctx.callId, str(input, "job_id", 20), str(input, "new_start", 16));
    return {
      ok: true,
      data: { change_id: change.id, job: jobView(ctx.tenant, job), customer_notified: true, other_available_slots: availableSlots(ctx.tenant, job) },
      suggested_reply: `Done. ${job.customer} is now ${spoken}, and they get a text.`,
    };
  },

  undo_change(input, ctx) {
    const change = undoChange(ctx.tenant, ctx.callId, str(input, "change_id", 20));
    return { ok: true, data: { undone: change.id, description: change.description }, suggested_reply: `Okay, I undid that: ${change.description}.` };
  },

  transfer_to_dispatcher(input, ctx) {
    const reason = str(input, "reason", 200);
    const urgencyRaw = str(input, "urgency", 10, false) || "normal";
    const urgency = urgencyRaw === "urgent" ? "urgent" : "normal";
    const summary = str(input, "summary", 400, false) || reason;
    const t = ctx.tenant;
    const job = currentJob(t) ?? jobsToday(t).find((j) => j.status === "scheduled");
    const handoff = addHandoff(t, {
      call_id: ctx.callId,
      created_at: new Date().toISOString(),
      technician: t.technician.name,
      job_id: job?.id ?? "none",
      customer: job?.customer ?? "none",
      address: job?.address ?? "none",
      reason,
      urgency,
      summary,
      actions_today: actionsToday(t),
      caller_masked: ctx.callerMasked,
      dialed_dispatcher: false,
    });
    fs.mkdirSync(path.dirname(ctx.handoffLogPath), { recursive: true });
    fs.appendFileSync(ctx.handoffLogPath, JSON.stringify(handoff) + "\n");
    ctx.transfer = handoff;
    return {
      ok: true,
      data: { ticket_id: handoff.ticket_id, context_fields: handoffContextFields(handoff) },
      suggested_reply: "Okay, passing this to dispatch now.",
    };
  },
};

/** The six context fields a dispatcher receives (design.md D2, number 2). */
export function handoffContextFields(h: Handoff): Record<string, string> {
  return {
    technician: h.technician,
    job: `${h.job_id} ${h.customer}`,
    address: h.address,
    reason: h.reason,
    urgency: h.urgency,
    actions_today: h.actions_today.length ? h.actions_today.join("; ") : "none",
  };
}

/** Spoken whisper the dispatcher hears before being connected. */
export function whisperText(h: Handoff): string {
  const actions = h.actions_today.length ? `Changes today: ${h.actions_today.join("; ")}.` : "No changes made through Crewline today.";
  const reason = h.reason.trim().replace(/[.!?]+$/, "");
  return `Crewline transfer, ticket ${h.ticket_id}. ${h.technician} at the ${h.customer} job, ${h.address}. ${h.urgency === "urgent" ? "Urgent. " : ""}${reason}. ${actions}`;
}

export function executeTool(name: string, input: unknown, ctx: ToolContext): ToolResult {
  const impl = IMPLEMENTATIONS[name as ToolName];
  if (!impl) return { ok: false, say: FAILURE_LINES.generic(), data: { error: `unknown tool ${name}` } };
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  try {
    const result = impl(args, ctx);
    ctx.store.save(ctx.tenant);
    return result;
  } catch (err) {
    if (err instanceof StoreError) return storeErrorToResult(err, args);
    if (err instanceof InputError) {
      if (name === "reschedule_job") return { ok: false, say: FAILURE_LINES.badDateTime(), data: { error: err.message } };
      if (name === "shift_my_day") return { ok: false, say: FAILURE_LINES.shiftFailed(Number(args.delay_minutes) || 0), data: { error: err.message } };
      return { ok: false, say: FAILURE_LINES.generic(), data: { error: err.message } };
    }
    throw err;
  }
}
