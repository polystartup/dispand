import Anthropic from "@anthropic-ai/sdk";
import {
  fileInput,
  parseArgs,
  strictCompatible,
  type ChatFile,
  type ChatItem,
  type ClientDeps,
  type ClientHarness,
  type ModelClient,
  type ModelTurn,
} from "./model-client.ts";

const DEFAULT_MAX_TOKENS = 64_000;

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
    async turn({ system, items, tools, signal, onText }) {
      const stream = client.messages.stream(
        {
          model: h.model,
          max_tokens: h.maxTokens ?? DEFAULT_MAX_TOKENS,
          ...(system ? { system } : {}),
          messages: toMessages(items),
          ...(tools.length > 0
            ? {
                tools: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
                  ...(strictCompatible(t.inputSchema) ? { strict: true } : {}),
                })),
                tool_choice: { type: "auto" as const },
              }
            : {}),
          thinking: { type: "adaptive" },
          ...(h.effort ? { output_config: { effort: h.effort } } : {}),
          cache_control: { type: "ephemeral" },
        },
        { signal },
      );
      // Tool input as the model wrote it, so a cut or malformed one is seen as such (the SDK's
      // own parse is tolerant and would hand back a partial object).
      const json = new Map<number, string>();
      for await (const event of stream) {
        if (event.type !== "content_block_delta") continue;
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
        usage: {
          input: message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0) + (message.usage.cache_read_input_tokens ?? 0),
          output: message.usage.output_tokens,
        },
      };
    },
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
    default:
      return "end";
  }
}

function fileBlock(file: ChatFile): Anthropic.ContentBlockParam {
  const input = fileInput(file);
  if (input.kind === "image") return { type: "image", source: { type: "base64", media_type: input.mime, data: input.base64 } };
  if (input.kind === "pdf")
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: input.base64 }, title: file.name.slice(0, 255) };
  return { type: "text", text: input.text };
}

// Tool results and the user text that follows them share one user message, as the API expects.
function toMessages(items: ChatItem[]): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  // A thinking block is valid only after the very messages it was written after: once some are left
  // out (`budgetContext`), every one is dropped, which the API accepts, rather than refused.
  const trimmed = items.some((x) => x.role === "user" && x.omission);
  const replayed = (raw: Anthropic.ContentBlockParam[]) => (trimmed ? raw.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking") : raw);
  const userBlocks = (): Anthropic.ContentBlockParam[] => {
    const last = messages.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) return last.content;
    const content: Anthropic.ContentBlockParam[] = [];
    messages.push({ role: "user", content });
    return content;
  };
  for (const item of items) {
    if (item.role === "assistant") {
      const content = item.raw === undefined ? [{ type: "text" as const, text: item.text }] : replayed(item.raw as Anthropic.ContentBlockParam[]);
      // Nothing left but its thinking: no message (the API refuses an empty one).
      if (content.length > 0) messages.push({ role: "assistant", content });
    } else if (item.role === "user") userBlocks().push({ type: "text", text: item.text }, ...(item.files ?? []).map(fileBlock));
    else userBlocks().push({ type: "tool_result", tool_use_id: item.callId, content: item.result, is_error: item.isError });
  }
  return messages;
}
