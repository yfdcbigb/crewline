import { describe, expect, it } from "vitest";
import {
  JobStore,
  StoreError,
  applyShift,
  findJob,
  findPart,
  getJob,
  planShift,
  rescheduleJob,
  reservePart,
  speakDay,
  speakTime,
  undoChange,
  updateJobStatus,
} from "../src/job-store.js";
import path from "node:path";
import { day, testConfig, testStore, today } from "./test-helpers.js";

function fresh() {
  const config = testConfig();
  const store = testStore(config);
  return { store, t: store.getTenant("caller1", "***0001") };
}

describe("time helpers", () => {
  it("speaks times and days the way a dispatcher would", () => {
    expect(speakTime("13:50")).toBe("1:50 PM");
    expect(speakTime("14:00")).toBe("2 PM");
    expect(speakTime("00:30")).toBe("12:30 AM");
    expect(speakDay(today(), today())).toBe("today");
    expect(speakDay(day(1), today())).toBe("tomorrow");
  });
});

describe("shift_my_day planning (design.md D4 0:40)", () => {
  it("90 minutes late: Greenway 1:50 PM, Okafor 3:40 PM, Rossi moves to tomorrow 8 AM", () => {
    const { t } = fresh();
    const plan = planShift(t, 90);
    const by = Object.fromEntries(plan.map((e) => [e.customer, e]));
    expect(by["Patel"]).toMatchObject({ action: "extend", new_end: "13:30" });
    expect(by["Greenway Dental"]).toMatchObject({ action: "slide", new_start: "13:50", new_end: "15:20" });
    expect(by["Okafor"]).toMatchObject({ action: "slide", new_start: "15:40", new_end: "17:10" });
    expect(by["Rossi"]).toMatchObject({ action: "move", new_date: day(1), new_start: "08:00" });
    // planning is pure
    expect(getJob(t, "J-103").start).toBe("12:30");
  });

  it("a short delay that fits everything changes nobody", () => {
    const { t } = fresh();
    const plan = planShift(t, 10);
    expect(plan.filter((e) => e.action === "slide" || e.action === "move")).toHaveLength(0);
  });

  it("commit applies the plan, queues 3 customer texts, and undo reverts all of it", () => {
    const { t } = fresh();
    const { change, customersChanged } = applyShift(t, "CA1", 90);
    expect(customersChanged).toBe(3);
    expect(t.outbox.filter((m) => m.status === "queued")).toHaveLength(3);
    expect(getJob(t, "J-105").date).toBe(day(1));
    undoChange(t, "CA1", change.id);
    expect(getJob(t, "J-105").date).toBe(today());
    expect(getJob(t, "J-103").start).toBe("12:30");
    expect(getJob(t, "J-102").end).toBe("12:00");
    expect(t.outbox.every((m) => m.status === "cancelled")).toBe(true);
  });

  it("rejects absurd delays", () => {
    const { t } = fresh();
    expect(() => planShift(t, 2)).toThrow(StoreError);
    expect(() => planShift(t, 1000)).toThrow(StoreError);
  });
});

describe("reschedule_job", () => {
  it("accepts a customer's available slot on another day", () => {
    const { t } = fresh();
    const { job, spoken } = rescheduleJob(t, "CA1", "J-105", `${day(2)}T08:00`);
    expect(job.date).toBe(day(2));
    expect(spoken).toMatch(/at 8 AM$/);
    expect(t.outbox).toHaveLength(1);
  });

  it("refuses a slot the customer did not offer and lists the ones they did", () => {
    const { t } = fresh();
    try {
      rescheduleJob(t, "CA1", "J-105", `${day(3)}T08:00`);
      expect.unreachable();
    } catch (err) {
      expect((err as StoreError).code).toBe("slot_unavailable");
      expect(((err as StoreError).details.slots as unknown[]).length).toBe(3);
    }
  });

  it("refuses same-day times outside the customer window or in the past", () => {
    const { t } = fresh();
    expect(() => rescheduleJob(t, "CA1", "J-103", `${today()}T15:00`)).toThrow(/not available/); // would end 16:30 > 15:30
    expect(() => rescheduleJob(t, "CA1", "J-103", `${today()}T09:00`)).toThrow(/not available/);
    expect(() => rescheduleJob(t, "CA1", "J-101", `${day(1)}T08:00`)).toThrow(/completed/);
    expect(() => rescheduleJob(t, "CA1", "J-103", "tomorrow 9")).toThrow(/YYYY-MM-DD/);
  });
});

describe("find_job understands how people refer to jobs", () => {
  const cases: Array<[string, string]> = [
    ["the dental place… the one down by the harbor, what's the door code?", "J-103"],
    ["Rossi", "J-105"],
    ["the one on Pine Court", "J-105"],
    ["the kitchen faucet job", "J-104"],
    ["J-104", "J-104"],
    ["next", "J-103"],
    ["the job I'm at right now", "J-102"],
  ];
  for (const [q, id] of cases) {
    it(`"${q}" -> ${id}`, () => {
      const { t } = fresh();
      expect(findJob(t, q).match?.id).toBe(id);
    });
  }

  it("returns candidates instead of guessing when two jobs tie", () => {
    const { t } = fresh();
    const r = findJob(t, "maple birch");
    expect(r.match).toBeUndefined();
    expect(r.candidates.map((j) => j.customer)).toEqual(["Chen", "Okafor"]);
  });

  it("finds nothing for unrelated words", () => {
    const { t } = fresh();
    expect(findJob(t, "flux capacitor").match).toBeUndefined();
  });
});

describe("parts", () => {
  it("matches spoken part names", () => {
    const { store } = fresh();
    expect(findPart(store, "I need a three-quarter inch ball valve, and I'm gonna be late.").match?.id).toBe("P-BV34");
    expect(findPart(store, "half inch ball valve").match?.id).toBe("P-BV12");
    expect(findPart(store, "a PEX coupling").match?.id).toBe("P-PEX34");
    expect(findPart(store, "flux capacitor").match).toBeUndefined();
  });

  it("holds stock and gives it back on undo", () => {
    const { store, t } = fresh();
    const { reservation, change } = reservePart(t, store, "CA1", "P-BV34", "D-EAST", 1);
    expect(reservation.pickup_by).toBe("14:00"); // 11:15 + 3h, rounded down to the hour
    expect(t.stock["P-BV34"].depots["D-EAST"]).toBe(3);
    undoChange(t, "CA1", change.id);
    expect(t.stock["P-BV34"].depots["D-EAST"]).toBe(4);
    expect(() => reservePart(t, store, "CA1", "P-BV34", "D-WEST", 2)).toThrow(/has 1/);
  });
});

describe("job status", () => {
  it("allows real transitions and refuses impossible ones", () => {
    const { t } = fresh();
    expect(updateJobStatus(t, "CA1", "J-102", "completed").job.status).toBe("completed");
    expect(() => updateJobStatus(t, "CA1", "J-101", "on_site")).toThrow(/Cannot go from completed/);
  });

  it("only one job can be active at a time", () => {
    const { t } = fresh();
    expect(() => updateJobStatus(t, "CA1", "J-103", "en_route")).toThrow(/Still active on J-102/);
  });

  it("undo only touches changes from the same call", () => {
    const { t } = fresh();
    updateJobStatus(t, "CA1", "J-102", "needs_parts");
    expect(() => undoChange(t, "CA2", "last")).toThrow(/Nothing to undo/);
    undoChange(t, "CA1", "last");
    expect(getJob(t, "J-102").status).toBe("on_site");
  });
});

describe("per-caller sandbox", () => {
  it("persists per caller and reseeds on a new day", () => {
    const config = testConfig();
    let now = new Date("2026-12-04T17:00:00Z");
    const opts = { seedDir: config.seedDir, runtimeDir: path.join(config.dataDir, "runtime"), timezone: "America/Chicago", demoClock: "11:15", now: () => now };
    const s1 = new JobStore(opts);
    const t = s1.getTenant("abc", "***1111");
    updateJobStatus(t, "CA1", "J-102", "completed");
    s1.save(t);
    expect(new JobStore(opts).getTenant("abc").jobs.find((j) => j.id === "J-102")?.status).toBe("completed");
    expect(new JobStore(opts).getTenant("other").jobs.find((j) => j.id === "J-102")?.status).toBe("on_site");
    now = new Date("2026-12-05T17:00:00Z");
    const next = new JobStore(opts).getTenant("abc");
    expect(next.date).toBe("2026-12-05");
    expect(next.jobs.find((j) => j.id === "J-102")?.status).toBe("on_site");
  });
});
