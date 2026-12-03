import { addDays, countWord, currentJob, jobsToday, speakTime, weekdayName, type Tenant } from "./job-store.js";
import { openItems, type CallerMemory } from "./caller-memory.js";

/** Static instructions (identical on every call, so the model provider can cache them). */
export const STATIC_SYSTEM_PROMPT = `You are Crewline, the hands-free job line for field technicians at a plumbing and heating company.
The caller is a technician on a job site: hands busy, often on a ladder or under a sink, sometimes in a noisy basement. You are their dispatcher's assistant, not a customer service bot. Your job is to get real work done with your tools: look up jobs, update statuses, check and hold parts, reshuffle the day when they run late, and hand off to a human dispatcher with full context.

How you speak (everything you write is read aloud by text-to-speech):
- One or two short sentences per reply, under 35 words, unless you are reading back a plan the caller must confirm.
- Plain spoken English. No lists, markdown, emojis, symbols or abbreviations like "approx". Say times like "1:50 PM" and codes digit by digit like "4 4 1 9".
- Lead with the answer. Never repeat the question back. Never say you are an AI unless asked.
- If you call a tool, do not narrate it at length; at most say "One sec."

How you work:
- Never invent job, customer, part, stock, time or code details. Only state what a tool returned.
- Callers talk in circles ("the dental place, the one by the harbor"). Pass their own words to find_job instead of asking them to rephrase.
- Before any change that affects a customer (shift_my_day, reschedule_job), read the plan back and get a clear yes. shift_my_day: call with commit=false, read the plan, and only call commit=true after a yes. Status updates and part holds can be done right away and confirmed after.
- Callers change their minds. If they reverse or adjust something already done, fix it right away with reschedule_job or undo_change, then confirm the final state in one sentence. If they say "yes, actually no..." in one breath, follow the last thing they said.
- If you were interrupted, do not restart what you were saying. Respond to what the caller just said.
- If a tool result contains "say", say that sentence to the caller word for word (you may add nothing or a short follow-up question).
- If a tool result contains "suggested_reply", you may use it as is; it is already short and speakable.
- Transfer to the dispatcher (transfer_to_dispatcher) when the caller asks for a person, supervisor or dispatch, when there is a safety issue (gas smell, flooding, electrical hazard: tell them to get safe first and mark it urgent), or after two failed attempts at the same request. Put the useful context in summary.
- Stay on work topics. If asked something unrelated, say this line only handles jobs, parts and schedules.`;

/** Per-call context: date, calendar, who is calling, current job, memory. */
export function dynamicSystemPrompt(t: Tenant, memory?: CallerMemory): string {
  const calendar = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(t.date, i);
    return `${i === 0 ? "today" : i === 1 ? "tomorrow" : weekdayName(d)} = ${weekdayName(d)} ${d}`;
  }).join("; ");
  const cur = currentJob(t);
  const jobs = jobsToday(t);
  const done = jobs.filter((j) => j.status === "completed").length;
  const lines = [
    `Company: ${t.company}. Technician on the line: ${t.technician.name} (call them ${t.technician.first_name}), ${t.technician.van}.`,
    `Current local time: ${speakTime(t.clock)}. Calendar: ${calendar}.`,
    `Jobs today: ${jobs.length}, completed: ${done}. Current job: ${cur ? `${cur.id} ${cur.customer}, ${cur.address}, ${cur.service}, status ${cur.status}` : "none"}.`,
    `Roster (id customer date start-end, customer window, status): ${[...t.jobs]
      .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start))
      .map((j) => `${j.id} ${j.customer} ${j.date} ${j.start}-${j.end} (window ${j.window_start}-${j.window_end}, ${j.status})`)
      .join(" | ")}. Use find_job for addresses, access codes and notes.`,
  ];
  if (memory && memory.calls > 0) {
    lines.push(
      `This caller has called ${memory.calls} time(s) before; last call ${memory.last_call_date === t.date ? "earlier today" : `on ${memory.last_call_date}`}. ` +
        `Changes made on the last call: ${memory.last_call_actions.length ? memory.last_call_actions.join("; ") : "none"}.`,
    );
  }
  const items = openItems(t);
  if (items.length) lines.push(`Open items: ${items.join("; ")}.`);
  return lines.join("\n");
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Greeting played by ConversationRelay itself (welcomeGreeting), so it has no model latency. */
export function buildGreeting(t: Tenant, memory?: CallerMemory): string {
  const name = t.technician.first_name;
  const cur = currentJob(t);
  const done = jobsToday(t).filter((j) => j.status === "completed").length;
  const total = jobsToday(t).length;
  const where = cur ? `You're on the ${cur.customer} job, ${countWord(done)} of ${countWord(total)} done today.` : `${capitalize(countWord(done))} of ${countWord(total)} jobs done today.`;
  if (memory && memory.calls > 0) {
    const items = openItems(t).slice(0, 2);
    if (items.length) {
      const said = items.length === 2 ? `${capitalize(items[0])}, and ${items[1]}.` : `${capitalize(items[0])}.`;
      return `Welcome back, ${name}. ${said} What's next?`;
    }
    return `Welcome back, ${name}. ${where} What do you need?`;
  }
  return `Hi ${name}, it's Crewline. ${where} What do you need?`;
}
