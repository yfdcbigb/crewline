import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobStore, addDays, todayIn } from "../src/job-store.js";
import type { LlmClient, LlmEvent, LlmRequest } from "../src/llm.js";

/** Fresh temp data dir with a copy of the seed files. */
export function tempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewline-test-"));
  fs.cpSync(path.resolve("data/seed"), path.join(dir, "seed"), { recursive: true });
  return dir;
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir ?? tempDataDir();
  return loadConfig(
    {},
    {
      port: 0,
      host: "127.0.0.1",
      dataDir,
      seedDir: path.join(dataDir, "seed"),
      logDir: path.join(dataDir, "logs"),
      llmProvider: "offline",
      ...overrides,
    },
  );
}

export function testStore(config: AppConfig): JobStore {
  return new JobStore({ seedDir: config.seedDir, runtimeDir: path.join(config.dataDir, "runtime"), timezone: config.timezone, demoClock: config.demoClock });
}

export const today = () => todayIn("America/Chicago");
export const day = (offset: number) => addDays(today(), offset);

export type Script = Array<Array<LlmEvent | { type: "delay"; ms: number }>>;

/**
 * Fake model: each call to stream() plays the next scripted response.
 * Honors the abort signal between events, like the real SDK stream does.
 */
export class ScriptedLlm implements LlmClient {
  readonly name = "scripted";
  readonly requests: LlmRequest[] = [];
  private i = 0;
  constructor(private readonly script: Script) {}

  async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
    this.requests.push({ ...req, messages: JSON.parse(JSON.stringify(req.messages)) });
    const events = this.script[this.i++] ?? [{ type: "text", text: "(script exhausted)" }];
    for (const ev of events) {
      if (req.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (ev.type === "delay") {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ev.ms);
          req.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });
        continue;
      }
      if ((ev as LlmEvent).type === "text" && (ev as { text: string }).text === "__THROW__") throw new Error("model exploded");
      yield ev as LlmEvent;
    }
  }
}

export const words = (s: string, delayMs = 0): Script[number] =>
  s.split(/(?<=\s)/).flatMap((w) => (delayMs ? [{ type: "delay" as const, ms: delayMs }, { type: "text" as const, text: w }] : [{ type: "text" as const, text: w }]));
