import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FAILURE_LINES, TOOL_DEFINITIONS, executeTool, handoffContextFields, whisperText, type ToolContext } from "../src/field-tools.js";
import { speakSlot } from "../src/job-store.js";
import { day, testConfig, testStore, today } from "./test-helpers.js";

function ctx(): ToolContext {
  const config = testConfig();
  const store = testStore(config);
  return {
    tenant: store.getTenant("caller1", "***0001"),
    store,
    callId: "CA-test",
    callerMasked: "***0001",
    isCrew: true,
    handoffLogPath: path.join(config.dataDir, "runtime", "handoffs.jsonl"),
  };
}

describe("tool catalogue", () => {
  it("exposes exactly the 9 tools from design.md D3", () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "get_my_day",
      "find_job",
      "update_job_status",
      "check_parts",
      "reserve_part",
      "shift_my_day",
      "reschedule_job",
      "undo_change",
      "transfer_to_dispatcher",
    ]);
    for (const t of TOOL_DEFINITIONS) expect(t.description.length).toBeGreaterThan(30);
  });
});

describe("happy paths return data plus a speakable reply", () => {
  it("get_my_day", () => {
    const r = executeTool("get_my_day", {}, ctx());
    expect(r.ok).toBe(true);
    expect(r.suggested_reply).toBe("You've got five jobs today. Chen is done. You're at Patel until 12 PM. Then Greenway Dental at 12:30 PM, Okafor at 2:30 PM, Rossi at 4:30 PM.");
  });

  it("find_job returns access codes", () => {
    const r = executeTool("find_job", { query: "the dental place by the harbor" }, ctx());
    expect(r.ok).toBe(true);
    expect((r.data as { access: string }).access).toBe("Back door code 4 4 1 9.");
  });

  it("check_parts then reserve_part", () => {
    const c = ctx();
    const check = executeTool("check_parts", { part_query: "three quarter inch ball valve" }, c);
    expect(check.suggested_reply).toBe("None on the van. Eastside depot has four.");
    const hold = executeTool("reserve_part", { part_id: "P-BV34", depot_id: "D-EAST", quantity: 1 }, c);
    expect(hold.suggested_reply).toMatch(/^I've held one three-quarter inch brass ball valve for you at Eastside until 2 PM\./);
  });

  it("shift_my_day preview does not change anything; commit does", () => {
    const c = ctx();
    const preview = executeTool("shift_my_day", { delay_minutes: 90, commit: false }, c);
    expect(preview.suggested_reply).toBe(
      "That pushes Greenway Dental to 1:50 PM and Okafor to 3:40 PM, both still inside their windows. Rossi would run past 6 PM, so I'd move Rossi to tomorrow at 8 AM. Want me to do that?",
    );
    expect(c.tenant.outbox).toHaveLength(0);
    const done = executeTool("shift_my_day", { delay_minutes: 90, commit: true }, c);
    expect(done.suggested_reply).toBe("Done. Greenway Dental 1:50 PM, Okafor 3:40 PM, and Rossi tomorrow at 8 AM. All three customers get a text.");
    expect(c.tenant.outbox).toHaveLength(3);
  });

  it("changes are saved to the caller's sandbox file", () => {
    const c = ctx();
    executeTool("update_job_status", { job_id: "J-102", status: "needs_parts", note: "valve" }, c);
    const file = fs.readdirSync(path.join(c.handoffLogPath, "..", "tenants")).find((f) => f.startsWith("caller1"));
    expect(file).toBeDefined();
  });
});

describe("every failure has the exact spoken line from design.md D3", () => {
  it("get_my_day with no schedule", () => {
    const c = ctx();
    c.tenant.jobs = [];
    expect(executeTool("get_my_day", {}, c).say).toBe("I can't pull up your schedule right now. Want me to get dispatch?");
  });

  it("find_job: no match and ambiguous", () => {
    expect(executeTool("find_job", { query: "flux capacitor" }, ctx()).say).toBe("I don't see a job matching 'flux capacitor' today. Which customer or street is it?");
    expect(executeTool("find_job", { query: "maple birch" }, ctx()).say).toBe("Did you mean Chen or Okafor?");
  });

  it("update_job_status: transition not allowed", () => {
    expect(executeTool("update_job_status", { job_id: "J-101", status: "on_site" }, ctx()).say).toBe(
      "I couldn't update Chen — that status change isn't allowed from completed.",
    );
  });

  it("check_parts: unknown part", () => {
    expect(executeTool("check_parts", { part_query: "flux capacitor" }, ctx()).say).toBe(
      "I can't find a part called 'flux capacitor'. Can you give me the size or the part number?",
    );
  });

  it("reserve_part: not enough stock", () => {
    expect(executeTool("reserve_part", { part_id: "P-BV34", depot_id: "D-WEST", quantity: 2 }, ctx()).say).toBe(
      "Westgate depot only has 1 of those. Want me to hold 1, or check the other depot?",
    );
  });

  it("shift_my_day: impossible delay", () => {
    expect(executeTool("shift_my_day", { delay_minutes: 600, commit: false }, ctx()).say).toBe(
      "I can't work out a new plan for a delay of 600 minutes. Tell me which job you want to move and I'll do it one by one.",
    );
  });

  it("reschedule_job: customer not available, offers their slots", () => {
    const r = executeTool("reschedule_job", { job_id: "J-105", new_start: `${day(3)}T08:00` }, ctx());
    expect(r.say).toBe(`Rossi isn't available then. I can do tomorrow at 8 AM or ${speakSlot(day(2), "08:00", today())}.`);
  });

  it("undo_change: nothing to undo", () => {
    expect(executeTool("undo_change", { change_id: "last" }, ctx()).say).toBe("There's nothing left to undo from this call.");
  });

  it("dispatcher does not answer", () => {
    expect(FAILURE_LINES.dispatchNoAnswer("H-1")).toBe("Dispatch didn't pick up. I've posted ticket H-1 with everything we covered, and they'll call you back.");
  });

  it("unknown tool or bad input never throws", () => {
    expect(executeTool("launch_rocket", {}, ctx()).say).toBe(FAILURE_LINES.generic());
    expect(executeTool("reserve_part", { part_id: "P-BV34" }, ctx()).ok).toBe(false);
    expect(executeTool("reschedule_job", { job_id: "J-105", new_start: "next week" }, ctx()).say).toBe(FAILURE_LINES.badDateTime());
  });
});

describe("transfer_to_dispatcher", () => {
  it("creates a ticket with 6 context fields and logs it", () => {
    const c = ctx();
    executeTool("reserve_part", { part_id: "P-BV34", depot_id: "D-EAST", quantity: 1 }, c);
    executeTool("shift_my_day", { delay_minutes: 90, commit: true }, c);
    const r = executeTool("transfer_to_dispatcher", { reason: "Slab leak at Patel, needs a supervisor.", urgency: "urgent", summary: "Water coming up through the slab." }, c);
    expect(r.ok).toBe(true);
    expect(c.transfer?.ticket_id).toBe("H-1");
    const fields = handoffContextFields(c.transfer!);
    expect(Object.keys(fields)).toHaveLength(6);
    for (const v of Object.values(fields)) expect(v).not.toBe("none");
    expect(whisperText(c.transfer!)).toBe(
      "Crewline transfer, ticket H-1. Alex Rivera at the Patel job, 220 Oak Avenue. Urgent. Slab leak at Patel, needs a supervisor. Changes today: one three-quarter inch brass ball valve held at Eastside depot; day pushed back 90 minutes, three appointments moved.",
    );
    const logged = fs.readFileSync(c.handoffLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0].caller_masked).toBe("***0001");
  });
});
