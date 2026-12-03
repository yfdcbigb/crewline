/**
 * Summarise call metrics (design.md D5).
 *
 *   npm run metrics                                   # logs/metrics.jsonl (real calls)
 *   npm run metrics -- --file logs/sim-metrics.jsonl  # simulator runs
 *   npm run metrics -- --since 2026-12-20T10:00       # only events after a time
 *   npm run metrics -- --json
 */
import path from "node:path";
import { readMetrics, summarizeMetrics } from "../src/call-metrics.js";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = path.resolve(opt("--file") ?? "logs/metrics.jsonl");
const since = opt("--since") ? new Date(opt("--since")!) : undefined;
const s = summarizeMetrics(readMetrics(file, since));

if (args.includes("--json")) {
  console.log(JSON.stringify(s, null, 2));
} else {
  const ms = (v: number | null) => (v === null ? "n/a" : `${v} ms`);
  console.log(`Crewline call metrics — ${file}${since ? ` since ${since.toISOString()}` : ""}`);
  console.log(`  model(s):                         ${s.llm.join(", ") || "n/a"}`);
  console.log(`  calls / turns:                    ${s.calls} / ${s.turns}`);
  console.log(`  first token (prompt → 1st token): p50 ${ms(s.first_token_ms.p50)}, p95 ${ms(s.first_token_ms.p95)} (n=${s.first_token_ms.n})`);
  console.log(`  first token after tool results:   p50 ${ms(s.first_token_after_tools_ms.p50)}, p95 ${ms(s.first_token_after_tools_ms.p95)} (n=${s.first_token_after_tools_ms.n})`);
  console.log(`  interrupt → model stream stopped: p50 ${ms(s.interrupt_server_abort_ms.p50)}, p95 ${ms(s.interrupt_server_abort_ms.p95)} (n=${s.interrupt_server_abort_ms.during_generation} during generation, ${s.interrupt_server_abort_ms.during_playback} during playback)`);
  const rate = s.tools.ok_rate === null ? "n/a" : `${(s.tools.ok_rate * 100).toFixed(1)}%`;
  console.log(`  tool calls:                       ${s.tools.ok}/${s.tools.total} ok (${rate}); ${s.tools.failed_with_line} failed with a spoken fallback; ${s.tools.exceptions} exceptions`);
  console.log("  note: server-side numbers. Caller-perceived latency also includes Twilio STT end-of-speech + TTS; measure on recordings (design.md D5).");
}
