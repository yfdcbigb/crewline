import { describe, expect, it } from "vitest";
import { AnthropicLlm, type LlmEvent } from "../src/llm.js";
import { TOOL_DEFINITIONS } from "../src/field-tools.js";

/** Raw Messages API stream events, in the order the API sends them for "text + tool call". */
const RAW_EVENTS = [
  { type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "One " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "sec." } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "shift_my_day", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"delay_minutes": 9' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '0, "commit": false}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
  { type: "message_stop" },
];

describe("AnthropicLlm stream adapter (no network)", () => {
  it("turns raw stream events into text deltas and complete tool calls, and sends a cacheable prefix", async () => {
    let captured: any;
    let capturedOpts: any;
    const fakeClient = {
      messages: {
        create: async (body: unknown, opts: unknown) => {
          captured = body;
          capturedOpts = opts;
          return (async function* () {
            for (const e of RAW_EVENTS) yield e;
          })();
        },
      },
    };
    const llm = new AnthropicLlm("unused", "claude-haiku-5-5", fakeClient as any);
    const ac = new AbortController();
    const out: LlmEvent[] = [];
    for await (const ev of llm.stream({
      systemStatic: "static",
      systemDynamic: "dynamic",
      messages: [{ role: "user", content: [{ type: "text", text: "I'm ninety minutes late" }] }],
      tools: TOOL_DEFINITIONS,
      maxTokens: 300,
      signal: ac.signal,
    })) out.push(ev);

    expect(out).toEqual([
      { type: "text", text: "One " },
      { type: "text", text: "sec." },
      { type: "tool_use", id: "toolu_1", name: "shift_my_day", input: { delay_minutes: 90, commit: false } },
      { type: "done", stopReason: "tool_use" },
    ]);
    expect(captured).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 300, stream: true });
    expect(captured.system[0]).toEqual({ type: "text", text: "static", cache_control: { type: "ephemeral" } });
    expect(captured.system[1]).toEqual({ type: "text", text: "dynamic" });
    expect(captured.tools).toHaveLength(9);
    expect(capturedOpts.signal).toBe(ac.signal);
  });
});
