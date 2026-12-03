import fs from "node:fs";
import path from "node:path";

/**
 * One JSON object per line in logs/metrics.jsonl. Event kinds:
 *  - turn:      first_token_ms (prompt received -> first text token sent), total_ms, rounds, tool_calls, aborted
 *  - interrupt: server_abort_ms (interrupt received -> model stream stopped), during, twilio_duration_until_interrupt_ms
 *  - tool:      name, ok, ms, (error)
 *  - call:      duration_s, turns, tool_ok, tool_total, interrupts, ended_by
 * `npm run metrics` (scripts/metrics-report.ts) turns this into p50/p95 numbers.
 */
export type MetricEvent =
  | { ev: "turn"; call: string; llm: string; turn: number; first_token_ms: number | null; first_token_after_tools_ms?: number | null; total_ms: number; rounds: number; tool_calls: number; aborted: boolean }
  | { ev: "interrupt"; call: string; during: "generation" | "playback"; server_abort_ms: number; twilio_duration_until_interrupt_ms: number | null }
  | { ev: "tool"; call: string; name: string; ok: boolean; ms: number; error?: string }
  | { ev: "call"; call: string; llm: string; duration_s: number; turns: number; tool_ok: number; tool_total: number; interrupts: number; ended_by: string };

export interface MetricsSink {
  log(e: MetricEvent): void;
}

export class JsonlMetrics implements MetricsSink {
  readonly file: string;
  constructor(logDir: string, fileName = "metrics.jsonl") {
    fs.mkdirSync(logDir, { recursive: true });
    this.file = path.join(logDir, fileName);
  }
  log(e: MetricEvent): void {
    fs.appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
  }
}

export class MemoryMetrics implements MetricsSink {
  readonly events: MetricEvent[] = [];
  log(e: MetricEvent): void {
    this.events.push(e);
  }
}

export interface MetricsSummary {
  calls: number;
  turns: number;
  first_token_ms: { p50: number | null; p95: number | null; n: number };
  first_token_after_tools_ms: { p50: number | null; p95: number | null; n: number };
  interrupt_server_abort_ms: { p50: number | null; p95: number | null; n: number; during_generation: number; during_playback: number };
  tools: { ok: number; failed_with_line: number; exceptions: number; total: number; ok_rate: number | null };
  llm: string[];
}

export function readMetrics(file: string, since?: Date): Array<MetricEvent & { ts: string }> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as MetricEvent & { ts: string })
    .filter((e) => !since || new Date(e.ts) >= since);
}

export function summarizeMetrics(events: MetricEvent[]): MetricsSummary {
  const turns = events.filter((e): e is Extract<MetricEvent, { ev: "turn" }> => e.ev === "turn");
  const ints = events.filter((e): e is Extract<MetricEvent, { ev: "interrupt" }> => e.ev === "interrupt");
  const tools = events.filter((e): e is Extract<MetricEvent, { ev: "tool" }> => e.ev === "tool");
  const ft = turns.map((t) => t.first_token_ms).filter((v): v is number => typeof v === "number");
  const fta = turns.map((t) => t.first_token_after_tools_ms).filter((v): v is number => typeof v === "number");
  const gen = ints.filter((i) => i.during === "generation").map((i) => i.server_abort_ms);
  const ok = tools.filter((t) => t.ok).length;
  const exceptions = tools.filter((t) => t.error).length;
  return {
    calls: events.filter((e) => e.ev === "call").length,
    turns: turns.length,
    first_token_ms: { p50: percentile(ft, 50), p95: percentile(ft, 95), n: ft.length },
    first_token_after_tools_ms: { p50: percentile(fta, 50), p95: percentile(fta, 95), n: fta.length },
    interrupt_server_abort_ms: { p50: percentile(gen, 50), p95: percentile(gen, 95), n: gen.length, during_generation: gen.length, during_playback: ints.length - gen.length },
    tools: { ok, failed_with_line: tools.length - ok - exceptions, exceptions, total: tools.length, ok_rate: tools.length ? ok / tools.length : null },
    llm: [...new Set(turns.map((t) => t.llm))],
  };
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
