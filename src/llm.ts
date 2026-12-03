import Anthropic from "@anthropic-ai/sdk";
import type { ToolDefinition } from "./field-tools.js";

// Conversation format (same shape as the Anthropic Messages API, kept provider-neutral here).
export interface TextBlock { type: "text"; text: string }
export interface ToolUseBlock { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
export interface ToolResultBlock { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }
export type Block = TextBlock | ToolUseBlock | ToolResultBlock;
export interface ConvMessage { role: "user" | "assistant"; content: Block[] }

export type LlmEvent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "done"; stopReason: string };

export interface LlmRequest {
  systemStatic: string;
  systemDynamic: string;
  messages: ConvMessage[];
  tools: ToolDefinition[];
  maxTokens: number;
  signal: AbortSignal;
}

/** Anything that can stream a reply. Implemented by Claude (below) and by the offline brain. */
export interface LlmClient {
  readonly name: string;
  stream(req: LlmRequest): AsyncIterable<LlmEvent>;
}

export class AnthropicLlm implements LlmClient {
  readonly name: string;
  private readonly client: Pick<Anthropic, "messages">;

  /** `client` is injectable so tests can replay recorded stream events without a network call. */
  constructor(apiKey: string, private readonly model: string, client?: Pick<Anthropic, "messages">) {
    this.client = client ?? new Anthropic({ apiKey, maxRetries: 1, timeout: 20_000 });
    this.name = `anthropic:${model}`;
  }

  async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
    const stream = await this.client.messages.create(
      {
        model: this.model,
        max_tokens: req.maxTokens,
        // Tools + static system prompt form a stable prefix; mark it cacheable.
        system: [
          { type: "text", text: req.systemStatic, cache_control: { type: "ephemeral" } },
          { type: "text", text: req.systemDynamic },
        ],
        tools: req.tools as unknown as Anthropic.Messages.ToolUnion[],
        messages: req.messages as unknown as Anthropic.Messages.MessageParam[],
        stream: true,
      },
      { signal: req.signal },
    );

    const pending = new Map<number, { id: string; name: string; json: string }>();
    let stopReason = "end_turn";
    for await (const ev of stream) {
      if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
        pending.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: "" });
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") yield { type: "text", text: ev.delta.text };
        else if (ev.delta.type === "input_json_delta") {
          const p = pending.get(ev.index);
          if (p) p.json += ev.delta.partial_json;
        }
      } else if (ev.type === "content_block_stop") {
        const p = pending.get(ev.index);
        if (p) {
          pending.delete(ev.index);
          let input: Record<string, unknown> = {};
          try {
            input = p.json ? (JSON.parse(p.json) as Record<string, unknown>) : {};
          } catch {
            input = {};
          }
          yield { type: "tool_use", id: p.id, name: p.name, input };
        }
      } else if (ev.type === "message_delta" && ev.delta.stop_reason) {
        stopReason = ev.delta.stop_reason;
      }
    }
    yield { type: "done", stopReason };
  }
}
