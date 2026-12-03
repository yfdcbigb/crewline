import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type JobStatus = "scheduled" | "en_route" | "on_site" | "needs_parts" | "completed" | "cannot_complete";
export const JOB_STATUSES: JobStatus[] = ["scheduled", "en_route", "on_site", "needs_parts", "completed", "cannot_complete"];

export interface AltSlot { day_offset: number; time: string }

export interface Job {
  id: string;
  customer: string;
  customer_full: string;
  address: string;
  service: string;
  date: string; // YYYY-MM-DD
  start: string; // HH:MM
  end: string; // HH:MM
  window_start: string;
  window_end: string;
  status: JobStatus;
  status_note?: string;
  access: string;
  notes: string;
  keywords: string[];
  alt_slots: AltSlot[];
}

export interface Depot { id: string; name: string; address: string; hours: string; hold_hours: number }
export interface Technician { id: string; name: string; first_name: string; van: string }
export interface PartInfo { id: string; name: string; aliases: string[] }
export interface Stock { van: number; depots: Record<string, number> }

export interface Reservation {
  id: string;
  part_id: string;
  part_name: string;
  depot_id: string;
  depot_name: string;
  quantity: number;
  pickup_by: string; // HH:MM today
  status: "held" | "cancelled";
  call_id: string;
}

export interface OutboxMessage {
  id: string;
  job_id: string;
  customer: string;
  text: string;
  status: "queued" | "cancelled";
  call_id: string;
}

export interface Change {
  id: string;
  call_id: string;
  kind: "status" | "reserve" | "shift" | "reschedule";
  description: string;
  jobs_before: Job[];
  reservation_id?: string;
  outbox_ids: string[];
  /** Unsent texts this change cancelled because it superseded them; undo re-queues them. */
  superseded_outbox_ids?: string[];
  undone: boolean;
}

export interface Handoff {
  ticket_id: string;
  call_id: string;
  created_at: string; // ISO
  technician: string;
  job_id: string;
  customer: string;
  address: string;
  reason: string;
  urgency: "normal" | "urgent";
  summary: string;
  actions_today: string[];
  caller_masked: string;
  dialed_dispatcher: boolean;
}

export interface Tenant {
  key: string;
  caller_masked: string;
  date: string;
  clock: string;
  company: string;
  technician: Technician;
  travel_minutes: number;
  depots: Depot[];
  jobs: Job[];
  stock: Record<string, Stock>;
  reservations: Reservation[];
  changes: Change[];
  outbox: OutboxMessage[];
  handoffs: Handoff[];
  seq: { change: number; reservation: number; outbox: number; handoff: number };
}

interface CrewSeed {
  company: string;
  technician: Technician;
  travel_minutes: number;
  depots: Depot[];
  jobs: Array<Omit<Job, "date">>;
}
interface PartsSeed { parts: Array<PartInfo & Stock> }

/** Thrown by store operations when a request can't be fulfilled. `code` maps to a spoken failure line. */
export class StoreError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Time helpers (demo local time; all values are wall-clock strings, no TZ math)
// ---------------------------------------------------------------------------

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function fromMinutes(total: number): string {
  const clamped = Math.max(0, Math.min(total, 23 * 60 + 59));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** "13:50" -> "1:50 PM", "14:00" -> "2 PM" */
export function speakTime(hhmm: string): string {
  const mins = toMinutes(hhmm);
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayName(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
}

/** Speakable day label relative to `today`: "today", "tomorrow", "Wednesday", or "Wednesday, December 9". */
export function speakDay(date: string, today: string): string {
  const diff = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff > 1 && diff < 7) return weekdayName(date);
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}

export function speakSlot(date: string, time: string, today: string): string {
  return `${speakDay(date, today)} at ${speakTime(time)}`;
}

/** Today's date (YYYY-MM-DD) in the given IANA time zone. */
export function todayIn(timezone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function duration(job: Job): number {
  return toMinutes(job.end) - toMinutes(job.start);
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
export function countWord(n: number): string {
  return COUNT_WORDS[n] ?? String(n);
}

// ---------------------------------------------------------------------------
// Store: one sandboxed tenant per caller, persisted as JSON, reseeded daily
// ---------------------------------------------------------------------------

export class JobStore {
  private readonly crewSeed: CrewSeed;
  private readonly partsSeed: PartsSeed;
  private readonly tenantDir: string;
  private readonly cache = new Map<string, Tenant>();

  constructor(
    private readonly opts: { seedDir: string; runtimeDir: string; timezone: string; demoClock: string; now?: () => Date },
  ) {
    this.crewSeed = JSON.parse(fs.readFileSync(path.join(opts.seedDir, "crew-day.json"), "utf8")) as CrewSeed;
    this.partsSeed = JSON.parse(fs.readFileSync(path.join(opts.seedDir, "parts-inventory.json"), "utf8")) as PartsSeed;
    this.tenantDir = path.join(opts.runtimeDir, "tenants");
    fs.mkdirSync(this.tenantDir, { recursive: true });
  }

  get parts(): PartInfo[] {
    return this.partsSeed.parts.map(({ id, name, aliases }) => ({ id, name, aliases }));
  }

  today(): string {
    return todayIn(this.opts.timezone, this.opts.now ? this.opts.now() : new Date());
  }

  /** Load the caller's sandbox; create it from seed data if missing or from a previous day. */
  getTenant(key: string, callerMasked = "unknown"): Tenant {
    const today = this.today();
    let tenant = this.cache.get(key);
    if (!tenant) {
      const file = this.fileFor(key);
      if (fs.existsSync(file)) tenant = JSON.parse(fs.readFileSync(file, "utf8")) as Tenant;
    }
    if (!tenant || tenant.date !== today) {
      tenant = this.seedTenant(key, callerMasked, today);
      this.save(tenant);
    }
    this.cache.set(key, tenant);
    return tenant;
  }

  /** Existing tenant for today, or undefined (never creates one). */
  peekTenant(key: string): Tenant | undefined {
    if (!/^[a-z0-9-]+$/i.test(key)) return undefined;
    const cached = this.cache.get(key);
    if (cached) return cached.date === this.today() ? cached : undefined;
    const file = this.fileFor(key);
    if (!fs.existsSync(file)) return undefined;
    const t = JSON.parse(fs.readFileSync(file, "utf8")) as Tenant;
    return t.date === this.today() ? t : undefined;
  }

  save(tenant: Tenant): void {
    this.cache.set(tenant.key, tenant);
    const file = this.fileFor(tenant.key);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(tenant, null, 2));
    fs.renameSync(tmp, file);
  }

  listTenants(): Tenant[] {
    const today = this.today();
    return fs
      .readdirSync(this.tenantDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => this.cache.get(f.replace(/\.json$/, "")) ?? (JSON.parse(fs.readFileSync(path.join(this.tenantDir, f), "utf8")) as Tenant))
      .filter((t) => t.date === today);
  }

  private fileFor(key: string): string {
    if (!/^[a-z0-9-]+$/i.test(key)) throw new Error("invalid tenant key");
    return path.join(this.tenantDir, `${key}.json`);
  }

  private seedTenant(key: string, callerMasked: string, today: string): Tenant {
    const stock: Record<string, Stock> = {};
    for (const p of this.partsSeed.parts) stock[p.id] = { van: p.van, depots: { ...p.depots } };
    return {
      key,
      caller_masked: callerMasked,
      date: today,
      clock: this.opts.demoClock,
      company: this.crewSeed.company,
      technician: clone(this.crewSeed.technician),
      travel_minutes: this.crewSeed.travel_minutes,
      depots: clone(this.crewSeed.depots),
      jobs: this.crewSeed.jobs.map((j) => ({ ...clone(j), date: today })),
      stock,
      reservations: [],
      changes: [],
      outbox: [],
      handoffs: [],
      seq: { change: 0, reservation: 0, outbox: 0, handoff: 0 },
    };
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function jobsToday(t: Tenant): Job[] {
  return t.jobs.filter((j) => j.date === t.date).sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
}

export function currentJob(t: Tenant): Job | undefined {
  return jobsToday(t).find((j) => j.status === "on_site" || j.status === "en_route" || j.status === "needs_parts");
}

export function nextJob(t: Tenant): Job | undefined {
  const cur = currentJob(t);
  const after = cur ? toMinutes(cur.start) : toMinutes(t.clock);
  return jobsToday(t).find((j) => j.status === "scheduled" && toMinutes(j.start) >= after);
}

export function getJob(t: Tenant, jobId: string): Job {
  const job = t.jobs.find((j) => j.id.toLowerCase() === jobId.trim().toLowerCase());
  if (!job) throw new StoreError("job_not_found", `No job ${jobId}`, { query: jobId });
  return job;
}

const STOPWORDS = new Set(
  "the a an one place job what whats what's code door gate again down by at on for with that this is of to my me i it its it's s house where there address lockbox customer about uh um like so you know can tell give need is was over near".split(
    " ",
  ),
);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/**
 * Fuzzy job lookup for how people actually talk: "the dental place by the harbor",
 * "Rossi", "Pine Court", "J-104", "next", "current".
 */
export function findJob(t: Tenant, query: string): { match?: Job; candidates: Job[] } {
  const q = query.toLowerCase().trim();
  const idMatch = q.match(/\bj-?\s?(\d{3})\b/);
  if (idMatch) {
    const job = t.jobs.find((j) => j.id === `J-${idMatch[1]}`);
    return { match: job, candidates: job ? [job] : [] };
  }
  if (/\b(current|this job|right now|i'?m at|here)\b/.test(q)) {
    const job = currentJob(t);
    if (job) return { match: job, candidates: [job] };
  }
  if (/\bnext\b/.test(q)) {
    const job = nextJob(t);
    if (job) return { match: job, candidates: [job] };
  }
  const qTokens = tokens(q);
  const scored = jobsToday(t)
    .concat(t.jobs.filter((j) => j.date !== t.date))
    .map((job) => {
      let score = 0;
      const name = tokens(job.customer + " " + job.customer_full);
      const addr = tokens(job.address);
      const svc = tokens(job.service);
      for (const w of qTokens) {
        if (name.includes(w)) score += 3;
        else if (addr.includes(w)) score += 2;
        else if (job.keywords.some((k) => k.toLowerCase() === w)) score += 2;
        else if (svc.includes(w)) score += 1;
      }
      for (const k of job.keywords) if (k.includes(" ") && q.includes(k.toLowerCase())) score += 2;
      return { job, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return { candidates: [] };
  const top = scored[0];
  const tied = scored.filter((s) => s.score === top.score).map((s) => s.job);
  if (tied.length > 1) return { candidates: tied.slice(0, 3) };
  return { match: top.job, candidates: [top.job] };
}

export function findPart(store: JobStore, query: string): { match?: PartInfo; candidates: PartInfo[] } {
  const q = query.toLowerCase().replace(/three[- ]quarters?( inch)?/g, "3/4").replace(/half( an)? inch/g, "1/2").replace(/-/g, " ");
  const normalize = (s: string) =>
    s.toLowerCase().replace(/three[- ]quarters?( inch)?/g, "3/4").replace(/half inch/g, "1/2").replace(/-/g, " ").replace(/\binch\b/g, "").replace(/\s+/g, " ").trim();
  const qn = normalize(q);
  const qTok = new Set(qn.split(" ").filter((w) => w.length > 1 && !STOPWORDS.has(w)));
  const scored = store.parts
    .map((p) => {
      if (p.id.toLowerCase() === q.trim()) return { p, score: 100 };
      let score = 0;
      for (const label of [p.name, ...p.aliases]) {
        const ln = normalize(label);
        if (qn.includes(ln)) score = Math.max(score, 50 + ln.length);
        const lt = ln.split(" ");
        const hits = lt.filter((w) => qTok.has(w)).length;
        if (hits === lt.length) score = Math.max(score, 20 + hits);
        else score = Math.max(score, hits * 3);
      }
      return { p, score };
    })
    .filter((s) => s.score >= 6)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { candidates: [] };
  if (scored.length > 1 && scored[0].score === scored[1].score) return { candidates: scored.slice(0, 3).map((s) => s.p) };
  return { match: scored[0].p, candidates: [scored[0].p] };
}

// ---------------------------------------------------------------------------
// Mutations (each records a Change so it can be undone)
// ---------------------------------------------------------------------------

const ALLOWED_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  scheduled: ["en_route", "on_site", "cannot_complete"],
  en_route: ["on_site", "cannot_complete", "scheduled"],
  on_site: ["completed", "needs_parts", "cannot_complete"],
  needs_parts: ["on_site", "completed", "cannot_complete"],
  completed: [],
  cannot_complete: ["scheduled"],
};

function newChange(t: Tenant, callId: string, kind: Change["kind"], description: string, jobsBefore: Job[]): Change {
  t.seq.change += 1;
  const change: Change = { id: `C-${t.seq.change}`, call_id: callId, kind, description, jobs_before: jobsBefore.map(clone), outbox_ids: [], undone: false };
  t.changes.push(change);
  return change;
}

function queueText(t: Tenant, change: Change, job: Job, text: string): void {
  // A newer change supersedes an unsent text to the same customer, so they get one message, not two.
  for (const old of t.outbox) {
    if (old.job_id === job.id && old.status === "queued") {
      old.status = "cancelled";
      (change.superseded_outbox_ids ??= []).push(old.id);
    }
  }
  t.seq.outbox += 1;
  const msg: OutboxMessage = { id: `M-${t.seq.outbox}`, job_id: job.id, customer: job.customer, text, status: "queued", call_id: change.call_id };
  t.outbox.push(msg);
  change.outbox_ids.push(msg.id);
}

export function updateJobStatus(t: Tenant, callId: string, jobId: string, status: JobStatus, note = ""): { job: Job; change: Change } {
  const job = getJob(t, jobId);
  if (job.status === status) throw new StoreError("status_unchanged", `${job.id} is already ${status}`, { job, status });
  if (!ALLOWED_TRANSITIONS[job.status].includes(status)) {
    throw new StoreError("bad_transition", `Cannot go from ${job.status} to ${status}`, { job, from: job.status, to: status });
  }
  // Only one active job at a time; the caller must close out the current job first.
  if ((status === "on_site" || status === "en_route") && currentJob(t) && currentJob(t)!.id !== job.id) {
    const active = currentJob(t)!;
    throw new StoreError("other_job_active", `Still active on ${active.id}`, { job, active });
  }
  const change = newChange(t, callId, "status", `${job.customer} marked ${status.replace("_", " ")}`, [job]);
  job.status = status;
  job.status_note = note.slice(0, 200);
  return { job, change };
}

export function reservePart(t: Tenant, store: JobStore, callId: string, partId: string, depotId: string, quantity: number): { reservation: Reservation; change: Change } {
  const part = store.parts.find((p) => p.id === partId);
  if (!part) throw new StoreError("part_not_found", `No part ${partId}`, { query: partId });
  const depot = t.depots.find((d) => d.id === depotId);
  if (!depot) throw new StoreError("depot_not_found", `No depot ${depotId}`, { depotId });
  const available = t.stock[partId]?.depots[depotId] ?? 0;
  if (quantity < 1 || !Number.isInteger(quantity)) throw new StoreError("bad_quantity", "Quantity must be a positive whole number", { quantity });
  if (available < quantity) throw new StoreError("insufficient_stock", `${depot.name} has ${available}`, { depot, available, part });
  t.stock[partId].depots[depotId] -= quantity;
  t.seq.reservation += 1;
  // Holds run for depot.hold_hours from now, rounded down to the hour so they are easy to say.
  const pickup = Math.floor((toMinutes(t.clock) + depot.hold_hours * 60) / 60) * 60;
  const reservation: Reservation = {
    id: `R-${t.seq.reservation}`,
    part_id: partId,
    part_name: part.name,
    depot_id: depotId,
    depot_name: depot.name,
    quantity,
    pickup_by: fromMinutes(pickup),
    status: "held",
    call_id: callId,
  };
  t.reservations.push(reservation);
  const change = newChange(t, callId, "reserve", `${countWord(quantity)} ${part.name} held at ${depot.name}`, []);
  change.reservation_id = reservation.id;
  return { reservation, change };
}

export interface ShiftEntry {
  job_id: string;
  customer: string;
  action: "extend" | "slide" | "unchanged" | "move" | "conflict";
  old_start: string;
  old_end: string;
  new_date: string;
  new_start: string;
  new_end: string;
  window_end: string;
  spoken: string;
}

/** Work out what a delay does to the rest of the day. Pure: does not modify the tenant. */
export function planShift(t: Tenant, delayMinutes: number): ShiftEntry[] {
  if (!Number.isInteger(delayMinutes) || delayMinutes < 5 || delayMinutes > 480) {
    throw new StoreError("bad_delay", "Delay must be 5-480 minutes", { delayMinutes });
  }
  const entries: ShiftEntry[] = [];
  const today = jobsToday(t);
  const cur = currentJob(t);
  let prevEnd: number;
  let downstream: Job[];
  if (cur) {
    const newEnd = toMinutes(cur.end) + delayMinutes;
    entries.push({
      job_id: cur.id, customer: cur.customer, action: "extend", old_start: cur.start, old_end: cur.end,
      new_date: cur.date, new_start: cur.start, new_end: fromMinutes(newEnd), window_end: cur.window_end,
      spoken: `${cur.customer} runs until ${speakTime(fromMinutes(newEnd))}`,
    });
    prevEnd = newEnd;
    downstream = today.filter((j) => j.status === "scheduled" && toMinutes(j.start) > toMinutes(cur.start));
  } else {
    downstream = today.filter((j) => j.status === "scheduled" && toMinutes(j.start) >= toMinutes(t.clock));
    if (!downstream.length) throw new StoreError("nothing_to_shift", "No remaining jobs today", { delayMinutes });
    prevEnd = toMinutes(downstream[0].start) + delayMinutes - t.travel_minutes;
  }
  if (!downstream.length) throw new StoreError("nothing_to_shift", "No remaining jobs today", { delayMinutes });

  for (const job of downstream) {
    const start = Math.max(toMinutes(job.start), prevEnd + t.travel_minutes);
    const end = start + duration(job);
    const base = { job_id: job.id, customer: job.customer, old_start: job.start, old_end: job.end, window_end: job.window_end };
    if (end <= toMinutes(job.window_end)) {
      const moved = start !== toMinutes(job.start);
      entries.push({
        ...base, action: moved ? "slide" : "unchanged", new_date: job.date, new_start: fromMinutes(start), new_end: fromMinutes(end),
        spoken: moved ? `${job.customer} to ${speakTime(fromMinutes(start))}` : `${job.customer} stays at ${speakTime(job.start)}`,
      });
      prevEnd = end;
    } else {
      const alt = job.alt_slots[0];
      if (alt) {
        const date = addDays(t.date, alt.day_offset);
        entries.push({
          ...base, action: "move", new_date: date, new_start: alt.time, new_end: fromMinutes(toMinutes(alt.time) + duration(job)),
          spoken: `${job.customer} would run past ${speakTime(job.window_end)}, so I'd move ${job.customer} to ${speakSlot(date, alt.time, t.date)}`,
        });
      } else {
        entries.push({
          ...base, action: "conflict", new_date: job.date, new_start: job.start, new_end: job.end,
          spoken: `${job.customer} can't fit inside their window and has no other slot, so dispatch needs to call them`,
        });
      }
    }
  }
  return entries;
}

export function describeShiftPreview(entries: ShiftEntry[]): string {
  const slides = entries.filter((e) => e.action === "slide");
  const moves = entries.filter((e) => e.action === "move" || e.action === "conflict");
  const parts: string[] = [];
  if (slides.length) {
    const inside = slides.length === 1 ? "still inside their window" : slides.length === 2 ? "both still inside their windows" : "all still inside their windows";
    parts.push(`That pushes ${joinAnd(slides.map((s) => s.spoken))}, ${inside}.`);
  }
  for (const m of moves) parts.push(`${m.spoken[0].toUpperCase()}${m.spoken.slice(1)}.`);
  if (!slides.length && !moves.length) parts.push("Everything after this job still fits, so no customer needs to move.");
  parts.push("Want me to do that?");
  return parts.join(" ");
}

export function applyShift(t: Tenant, callId: string, delayMinutes: number): { entries: ShiftEntry[]; change: Change; customersChanged: number } {
  const entries = planShift(t, delayMinutes);
  const touched = entries.filter((e) => e.action !== "unchanged" && e.action !== "conflict").map((e) => getJob(t, e.job_id));
  const change = newChange(t, callId, "shift", `day shifted by ${delayMinutes} minutes`, touched);
  let customersChanged = 0;
  for (const e of entries) {
    const job = getJob(t, e.job_id);
    if (e.action === "extend") {
      job.end = e.new_end;
    } else if (e.action === "slide" || e.action === "move") {
      job.date = e.new_date;
      job.start = e.new_start;
      job.end = e.new_end;
      customersChanged += 1;
      const when = e.action === "slide" ? `today between ${speakTime(e.new_start)} and ${speakTime(fromMinutes(toMinutes(e.new_start) + 30))}` : speakSlot(e.new_date, e.new_start, t.date);
      queueText(t, change, job, `Hi ${job.customer_full}, this is ${t.company}. Your technician is running late. New arrival: ${when}. Reply STOP to opt out.`);
    }
  }
  change.description = `day pushed back ${delayMinutes} minutes, ${countWord(customersChanged)} appointments moved`;
  return { entries, change, customersChanged };
}

export function describeShiftDone(t: Tenant, entries: ShiftEntry[], customersChanged: number): string {
  const changed = entries.filter((e) => e.action === "slide" || e.action === "move");
  if (!changed.length) return "Done. I extended this job; nothing else needed to move.";
  const list = changed.map((e) => (e.action === "slide" ? `${e.customer} ${speakTime(e.new_start)}` : `${e.customer} ${speakSlot(e.new_date, e.new_start, t.date)}`));
  const who = customersChanged === 1 ? "The customer gets a text." : customersChanged === 2 ? "Both customers get a text." : `All ${countWord(customersChanged)} customers get a text.`;
  return `Done. ${joinAnd(list)}. ${who}`;
}

const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;

export function availableSlots(t: Tenant, job: Job): Array<{ date: string; time: string; spoken: string }> {
  return job.alt_slots.map((s) => {
    const date = addDays(t.date, s.day_offset);
    return { date, time: s.time, spoken: speakSlot(date, s.time, t.date) };
  });
}

export function rescheduleJob(t: Tenant, callId: string, jobId: string, newStart: string): { job: Job; change: Change; spoken: string } {
  const job = getJob(t, jobId);
  const m = newStart.match(DATETIME_RE);
  if (!m) throw new StoreError("bad_datetime", `new_start must be YYYY-MM-DDTHH:MM, got ${newStart}`, { job });
  const [, date, time] = m;
  if (job.status === "completed") throw new StoreError("job_completed", `${job.id} is already completed`, { job });
  const len = duration(job);
  let ok = false;
  if (date === t.date) {
    ok = toMinutes(time) >= toMinutes(job.window_start) && toMinutes(time) + len <= toMinutes(job.window_end) && toMinutes(time) >= toMinutes(t.clock);
  } else {
    ok = availableSlots(t, job).some((s) => s.date === date && s.time === time);
  }
  if (!ok) {
    throw new StoreError("slot_unavailable", `${job.customer} not available at ${newStart}`, { job, slots: availableSlots(t, job) });
  }
  if (job.date === date && job.start === time) throw new StoreError("same_slot", "Already at that time", { job });
  const change = newChange(t, callId, "reschedule", `${job.customer} moved to ${speakSlot(date, time, t.date)}`, [job]);
  job.date = date;
  job.start = time;
  job.end = fromMinutes(toMinutes(time) + len);
  if (job.status !== "scheduled" && date !== t.date) job.status = "scheduled";
  const spoken = speakSlot(date, time, t.date);
  queueText(t, change, job, `Hi ${job.customer_full}, this is ${t.company}. Your appointment moved to ${spoken}. Reply STOP to opt out.`);
  return { job, change, spoken };
}

export function undoChange(t: Tenant, callId: string, changeId: string): Change {
  const candidates = t.changes.filter((c) => c.call_id === callId && !c.undone);
  const change = changeId === "last" ? candidates[candidates.length - 1] : candidates.find((c) => c.id === changeId);
  if (!change) throw new StoreError("nothing_to_undo", "Nothing to undo", { changeId });
  for (const before of change.jobs_before) {
    const idx = t.jobs.findIndex((j) => j.id === before.id);
    if (idx >= 0) t.jobs[idx] = clone(before);
  }
  if (change.reservation_id) {
    const r = t.reservations.find((x) => x.id === change.reservation_id);
    if (r && r.status === "held") {
      r.status = "cancelled";
      t.stock[r.part_id].depots[r.depot_id] += r.quantity;
    }
  }
  for (const id of change.outbox_ids) {
    const msg = t.outbox.find((o) => o.id === id);
    if (msg) msg.status = "cancelled";
  }
  for (const id of change.superseded_outbox_ids ?? []) {
    const msg = t.outbox.find((o) => o.id === id);
    if (msg) msg.status = "queued";
  }
  change.undone = true;
  return change;
}

export function addHandoff(t: Tenant, h: Omit<Handoff, "ticket_id">): Handoff {
  t.seq.handoff += 1;
  const handoff: Handoff = { ticket_id: `H-${t.seq.handoff}`, ...h };
  t.handoffs.push(handoff);
  return handoff;
}

/** Plain-language list of what one call changed (used for memory). */
export function actionsForCall(t: Tenant, callId: string): string[] {
  return t.changes.filter((c) => c.call_id === callId && !c.undone).map((c) => c.description);
}

/** Everything changed through Crewline today, across calls (used for dispatcher handoffs). */
export function actionsToday(t: Tenant): string[] {
  return t.changes.filter((c) => !c.undone).map((c) => c.description);
}
