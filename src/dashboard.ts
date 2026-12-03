import { xml } from "./twiml.js";
import { handoffContextFields } from "./field-tools.js";
import { speakSlot, speakTime, type Tenant } from "./job-store.js";
import type { MetricsSummary } from "./call-metrics.js";

/**
 * Read-only dispatch board shown next to the phone in the demo video.
 * Caller numbers only ever appear masked (***1234). Refreshes every 2 seconds.
 */
export function renderDashboard(tenants: Tenant[], guard: { date: string; total: number; paused: boolean; pausedReason: string }, metrics: MetricsSummary): string {
  const sorted = [...tenants].sort((a, b) => b.changes.length + b.handoffs.length - (a.changes.length + a.handoffs.length));
  const body = sorted.length ? sorted.map(renderTenant).join("") : `<p class="muted">No calls yet today. Call the line to see jobs update here.</p>`;
  const fmt = (v: number | null) => (v === null ? "–" : `${Math.round(v)} ms`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Crewline dispatch board</title>
<style>
  :root { --ink:#1d2430; --muted:#6b7585; --line:#e3e7ee; --accent:#0b6bcb; --warn:#b54708; --ok:#027a48; --bg:#f6f8fb; }
  * { box-sizing:border-box } body { margin:0; font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif; color:var(--ink); background:var(--bg) }
  header { display:flex; gap:24px; align-items:baseline; padding:16px 24px; background:#fff; border-bottom:1px solid var(--line) }
  header h1 { font-size:20px; margin:0 } .muted { color:var(--muted) } main { padding:16px 24px; display:grid; gap:16px }
  .card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:16px }
  table { width:100%; border-collapse:collapse } th,td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top }
  th { font-size:12px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted) }
  .pill { display:inline-block; padding:1px 8px; border-radius:99px; font-size:12px; background:#eef2f7 }
  .on_site,.en_route { background:#e0efff; color:var(--accent) } .completed { background:#e3f6ec; color:var(--ok) } .needs_parts,.cannot_complete { background:#fff1e6; color:var(--warn) }
  .changed { background:#fffbe6 } .urgent { color:#b42318; font-weight:600 } .grid { display:grid; grid-template-columns:1fr 1fr; gap:16px }
  .stats { display:flex; gap:24px } .stat b { display:block; font-size:18px } h2 { font-size:16px; margin:0 0 8px } h3 { font-size:14px; margin:12px 0 6px }
  .paused { color:#b42318; font-weight:600 }
</style></head><body>
<header><h1>Crewline · dispatch board</h1><span class="muted">${xml(guard.date)}</span>
<span class="${guard.paused ? "paused" : "muted"}">${guard.paused ? `Line paused: ${xml(guard.pausedReason)}` : `Line open · ${guard.total} calls today`}</span></header>
<main>
<section class="card stats">
  <div class="stat"><span class="muted">First token p50 / p95</span><b>${fmt(metrics.first_token_ms.p50)} / ${fmt(metrics.first_token_ms.p95)}</b></div>
  <div class="stat"><span class="muted">Interrupt → model stopped p50</span><b>${fmt(metrics.interrupt_server_abort_ms.p50)}</b></div>
  <div class="stat"><span class="muted">Tool calls ok</span><b>${metrics.tools.ok}/${metrics.tools.total}</b></div>
  <div class="stat"><span class="muted">Model</span><b>${xml(metrics.llm.join(", ") || "–")}</b></div>
</section>
${body}
</main></body></html>`;
}

function renderTenant(t: Tenant): string {
  const changedJobs = new Set(t.changes.filter((c) => !c.undone && (c.kind === "shift" || c.kind === "reschedule")).flatMap((c) => c.jobs_before.map((j) => j.id)));
  const jobs = [...t.jobs].sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  const rows = jobs
    .map(
      (j) => `<tr class="${changedJobs.has(j.id) ? "changed" : ""}"><td>${xml(speakSlot(j.date, j.start, t.date))}</td><td><b>${xml(j.customer)}</b><br><span class="muted">${xml(j.address)}</span></td>
<td>${xml(j.service)}</td><td><span class="pill ${j.status}">${xml(j.status.replace("_", " "))}</span></td><td class="muted">${speakTime(j.window_start)}–${speakTime(j.window_end)}</td></tr>`,
    )
    .join("");
  const holds = t.reservations.map((r) => `<li>${xml(r.id)} · ${r.quantity} × ${xml(r.part_name)} at ${xml(r.depot_name)} until ${speakTime(r.pickup_by)} <span class="pill">${r.status}</span></li>`).join("");
  const texts = t.outbox.map((m) => `<li><span class="pill">${m.status}</span> to ${xml(m.customer)}: ${xml(m.text)}</li>`).join("");
  const tickets = [...t.handoffs]
    .reverse()
    .map((h) => {
      const f = handoffContextFields(h);
      return `<li><b>${xml(h.ticket_id)}</b> <span class="${h.urgency === "urgent" ? "urgent" : ""}">${xml(h.urgency)}</span> · ${xml(f.technician)} · ${xml(f.job)} · ${xml(f.address)}<br>
Reason: ${xml(f.reason)}<br>Changes today: ${xml(f.actions_today)}<br><span class="muted">${h.dialed_dispatcher ? "dispatcher dialed" : "posted to board (no outbound call)"}</span></li>`;
    })
    .join("");
  return `<section class="card"><h2>${xml(t.technician.name)} · ${xml(t.technician.van)} <span class="muted">caller ${xml(t.caller_masked)}</span></h2>
<table><thead><tr><th>When</th><th>Customer</th><th>Job</th><th>Status</th><th>Customer window</th></tr></thead><tbody>${rows}</tbody></table>
<div class="grid"><div><h3>Handoff tickets</h3><ul>${tickets || '<li class="muted">none</li>'}</ul><h3>Part holds</h3><ul>${holds || '<li class="muted">none</li>'}</ul></div>
<div><h3>Customer texts (queued, not sent in demo)</h3><ul>${texts || '<li class="muted">none</li>'}</ul></div></div></section>`;
}
