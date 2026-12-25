import Anthropic from "@anthropic-ai/sdk";
import {
  fileInput,
  generatedBytes,
  parseArgs,
  strictCompatible,
  type ChatFile,
  type ChatItem,
  type ClientDeps,
  type ClientHarness,
  type ModelClient,
  type ModelTurn,
  type Usage,
} from "./model-client.ts";
import { outputCap } from "./models.ts";

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const EPHEMERAL = { type: "ephemeral" as const };

// Messages API. No `temperature`: API version 2026-10-21 refuses sampling parameters; `effort`
// takes its place. Thinking is adaptive and its blocks go back unchanged in `raw`.
export function createAnthropicClient(h: ClientHarness, deps: ClientDeps): ModelClient {
  // The harness's key and URL only: an empty key fails at the provider instead of falling back
  // to the server's environment or a local `ant` profile.
  // The SDK logs nothing: it would write raw provider data (which may echo the key) to the console.
  // It retries nothing either: the runner does, within bounds (`retryDelay`).
  const client = new Anthropic({
    apiKey: h.apiKey ?? "",
    baseURL: h.baseUrl ?? "https://api.anthropic.com",
    fetch: deps.fetch,
    logLevel: "off",
    maxRetries: 0,
  });
  return {
    async turn({ system, items, tools, signal, onText, onUsage, onGenerated, onToolCall }) {
      const stream = client.messages.stream(
        {
          model: h.model,
          max_tokens: outputCap(h),
          // Cached at each seam, from the most shared part to the least: the tools (the same in every conversation of
          // the agent), the system prompt (which adds the person's memory), then the conversation (top-level
          // `cache_control`). With only the last, a new conversation found no entry to read and wrote them all again.
          ...(system ? { system: [{ type: "text" as const, text: system, cache_control: EPHEMERAL }] } : {}),
          messages: toMessages(items),
          ...(tools.length > 0
            ? {
                tools: tools.map((t, i) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
                  ...(t.strict !== false && strictCompatible(t.inputSchema) ? { strict: true } : {}),
                  ...(i === tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
                })),
                tool_choice: { type: "auto" as const },
              }
            : {}),
          // A thinking block holds only after the very system prompt, tools and messages it was written
          // after. Those change between calls (memory and skills in the system prompt, history left out by
          // `budgetContext`), so the API is always asked to drop the blocks that no longer hold rather than
          // refuse the call. A block that still holds is kept. `block_binding` is in the SDK's beta types only.
          thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } } as Anthropic.ThinkingConfigAdaptive,
          ...(h.effort ? { output_config: { effort: h.effort } } : {}),
          cache_control: EPHEMERAL,
        },
        { signal, headers: { "anthropic-beta": BINDING_BETA } },
      );
      // Tool input as the model wrote it, so a cut or malformed one is seen as such (the SDK's
      // own parse is tolerant and would hand back a partial object).
      const json = new Map<number, string>();
      let usage: Usage | undefined;
      for await (const event of received(stream, signal)) {
        // Counted as they come: the input at the start, the output so far with each delta.
        if (event.type === "message_start") usage = usageOf(event.message.usage);
        // A delta's counts are cumulative; its input ones, when it has them, revise the start's.
        else if (event.type === "message_delta" && usage) {
          // Each count a delta has replaces the one before; the others stay.
          const d = event.usage;
          const cacheRead = d.cache_read_input_tokens ?? usage.cacheRead ?? 0;
          const cacheWrite = d.cache_creation_input_tokens ?? usage.cacheWrite ?? 0;
          const uncached = d.input_tokens ?? usage.input - (usage.cacheRead ?? 0) - (usage.cacheWrite ?? 0);
          usage = { input: uncached + cacheRead + cacheWrite, output: d.output_tokens, cacheRead, cacheWrite, cacheWrite1h: usage.cacheWrite1h ?? 0 };
        }
        if (usage && (event.type === "message_start" || event.type === "message_delta")) onUsage?.(usage);
        if (event.type === "content_block_start" && event.content_block.type === "tool_use") onToolCall?.();
        if (event.type !== "content_block_delta") continue;
        onGenerated?.(generatedBytes(event.delta));
        if (event.delta.type === "text_delta") onText(event.delta.text);
        else if (event.delta.type === "input_json_delta") json.set(event.index, (json.get(event.index) ?? "") + event.delta.partial_json);
      }
      const message = await stream.finalMessage();
      signal.throwIfAborted();
      const toolCalls = message.content.flatMap((block, i) =>
        block.type === "tool_use" ? [{ id: block.id, name: block.name, args: json.has(i) ? parseArgs(json.get(i)!) : block.input }] : [],
      );
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      return {
        text,
        toolCalls,
        raw: message.content,
        stop: stopOf(message.stop_reason),
        usage: usageOf(message.usage),
      };
    },
  };
}

/**
 * A stream's events, one that closes before its message ends told as a lost connection, as the SDK tells one that
 * was reset: the SDK's own error for it, when it has one, is a plain one with no cause.
 */
async function* received(stream: AsyncIterable<Anthropic.MessageStreamEvent>, signal: AbortSignal): AsyncGenerator<Anthropic.MessageStreamEvent> {
  let ended = false;
  try {
    for await (const event of stream) {
      if (event.type === "message_stop") ended = true;
      yield event;
    }
  } catch (err) {
    if (!(err instanceof Anthropic.AnthropicError) || err instanceof Anthropic.APIError || err.cause) throw err;
  }
  signal.throwIfAborted();
  if (!ended) throw new Anthropic.APIConnectionError({ message: "The model's stream ended before the response did" });
}

/** Anthropic's counts, its input with both cache kinds in it as every client's is. */
function usageOf(
  u: Pick<Anthropic.Usage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens"> & {
    cache_creation?: Anthropic.CacheCreation | null;
  },
): Usage {
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return {
    input: u.input_tokens + cacheWrite + cacheRead,
    output: u.output_tokens,
    cacheRead,
    cacheWrite,
    cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
}

function stopOf(reason: Anthropic.StopReason | null): ModelTurn["stop"] {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    case "end_turn":
    case "stop_sequence":
      return "end";
    // Broken off, or for a reason not documented: a provider's error, never an answer.
    default:
      throw new Anthropic.APIError(undefined, undefined, "The model's answer was broken off", undefined);
  }
}

function fileBlock(file: ChatFile): Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam {
  const input = fileInput(file);
  if (input.kind === "image") return { type: "image", source: { type: "base64", media_type: input.mime, data: input.base64 } };
  if (input.kind === "pdf")
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: input.base64 }, title: file.name.slice(0, 255) };
  return { type: "text", text: input.text };
}

// Tool results and the user text that follows them share one user message, as the API expects.
function toMessages(items: ChatItem[]): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  const userBlocks = (): Anthropic.ContentBlockParam[] => {
    const last = messages.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) return last.content;
    const content: Anthropic.ContentBlockParam[] = [];
    messages.push({ role: "user", content });
    return content;
  };
  for (const item of items) {
    if (item.role === "assistant") {
      const content =
        item.raw === undefined ? (item.text.trim() ? [{ type: "text" as const, text: item.text }] : []) : (item.raw as Anthropic.ContentBlockParam[]);
      // An empty answer is refused on replay: left out, the user content around it shares one message.
      if (content.length > 0) messages.push({ role: "assistant", content });
    } else if (item.role === "user") userBlocks().push({ type: "text", text: item.text }, ...(item.files ?? []).map(fileBlock));
    else
      userBlocks().push({
        type: "tool_result",
        tool_use_id: item.callId,
        // A file a tool read goes in its result, after the result's text.
        content: item.files?.length ? [{ type: "text", text: item.result }, ...item.files.map(fileBlock)] : item.result,
        is_error: item.isError,
      });
  }
  return messages;
}
