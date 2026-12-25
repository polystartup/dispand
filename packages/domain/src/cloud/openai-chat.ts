import OpenAI from "openai";
import { newId } from "../ids.ts";
import {
  fileInput,
  generatedBytes,
  parseArgs,
  replayedArgs,
  type ChatFile,
  type ChatItem,
  type ClientDeps,
  type ClientHarness,
  type ModelClient,
  type ModelTurn,
} from "./model-client.ts";
import { capRefused, outputCap, promptTooLong } from "./models.ts";
import { openAIClient, received } from "./openai-responses.ts";

type Message = OpenAI.Chat.ChatCompletionMessageParam;
type Assistant = OpenAI.Chat.ChatCompletionAssistantMessageParam;

// Chat Completions on any OpenAI-compatible server (base URL required, key optional). The
// assistant message is rebuilt from the stream and replayed as such.

// The servers that refused `stream_options` (some strict gateways do), or a default output cap, by
// base URL and model: asked without it from then on, as a client is made per call. And those that
// take the cap only as `max_completion_tokens` (OpenAI's newer models): sent it so, still bounded.
const refusesUsage = new Set<string>();
const refusesCap = new Set<string>();
const completionCap = new Set<string>();

/** How a request sends its output cap: as `max_tokens`, as `max_completion_tokens`, or not at all. */
type CapField = "max_tokens" | "max_completion_tokens" | null;

export function createChatClient(h: ClientHarness, deps: ClientDeps): ModelClient {
  const client = openAIClient(h, h.baseUrl ?? "", deps);
  const server = JSON.stringify([h.baseUrl ?? "", h.model]);
  // Every call is capped (`outputCap`), but on an endpoint that doesn't charge, which keeps the harness's own cap only.
  const cap = h.free && !h.maxTokens ? undefined : outputCap(h);
  return {
    async turn({ system, items, tools, signal, onText, onUsage, onGenerated, onToolCall }) {
      const create = (withUsage: boolean, field: CapField) =>
        client.chat.completions.create(
          {
            model: h.model,
            messages: [...(system ? [{ role: "system" as const, content: system }] : []), ...toMessages(items)],
            stream: true,
            ...(withUsage ? { stream_options: { include_usage: true } } : {}),
            ...(tools.length > 0
              ? { tools: tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
              : {}),
            ...(h.temperature !== undefined ? { temperature: h.temperature } : {}),
            ...(field === "max_tokens" ? { max_tokens: cap } : field === "max_completion_tokens" ? { max_completion_tokens: cap } : {}),
          },
          { signal },
        );
      // Retried on what this request sent: another turn may have learned of the refusal meanwhile.
      const send = (withUsage: boolean, field: CapField): Promise<Awaited<ReturnType<typeof create>>> =>
        create(withUsage, field).catch((err: unknown) => {
          if (!(err instanceof OpenAI.APIError)) throw err;
          if (withUsage && err.status === 400 && /stream_options|include_usage/i.test(err.message)) {
            refusesUsage.add(server);
            return send(false, field);
          }
          if (field === "max_tokens" && err.status === 400 && /max_completion_tokens/.test(err.message)) {
            completionCap.add(server);
            return send(withUsage, "max_completion_tokens");
          }
          // A prompt too long with a default cap: asked once more without it, for this call only.
          // Prompt and cap together passed the model's context, so what it may write is less than the cap.
          if (field && !h.maxTokens && promptTooLong(err)) return send(withUsage, null);
          // A default cap past the model's own most: asked again without it, the model's own most
          // keeping the answer within what was reserved; a harness's own stays.
          if (field && !h.maxTokens && capRefused(err)) {
            refusesCap.add(server);
            return send(withUsage, null);
          }
          throw err;
        });
      const field: CapField =
        cap === undefined || (refusesCap.has(server) && !h.maxTokens) ? null : completionCap.has(server) ? "max_completion_tokens" : "max_tokens";
      const stream = await send(!refusesUsage.has(server), field);
      let text = "";
      let refusal = "";
      let finish: string | null = null;
      let usage: ModelTurn["usage"];
      const calls: { id: string; name: string; arguments: string }[] = [];
      for await (const chunk of received(stream)) {
        // The last chunk, with no choice, carries the counts.
        if (chunk.usage) {
          usage = { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens, cacheRead: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0 };
          onUsage?.(usage);
        }
        const choice = chunk.choices[0];
        if (!choice) continue;
        const { delta } = choice;
        onGenerated?.(generatedBytes(delta));
        if (delta.content) {
          text += delta.content;
          onText(delta.content);
        }
        if (delta.refusal) refusal += delta.refusal;
        if (delta.tool_calls?.length) onToolCall?.();
        for (const tc of delta.tool_calls ?? []) {
          // Some servers send no index: a name then starts a call, and what has none goes on with the last one.
          const at = (tc.index as number | undefined) ?? (tc.function?.name ? calls.length : Math.max(calls.length - 1, 0));
          const call = (calls[at] ??= { id: "", name: "", arguments: "" });
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name += tc.function.name;
          if (tc.function?.arguments) call.arguments += tc.function.arguments;
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
      // A cancelled or cut stream can end without an error: its tool calls must not run.
      signal.throwIfAborted();
      if (finish === null) throw new OpenAI.APIConnectionError({ message: "The model's stream ended before the response did" });
      const present = calls.filter(Boolean);
      const stop = stopOf(finish, refusal !== "", present.length > 0);
      // Some servers send no id, or one twice: a result answers its call by id, so each call has its own.
      const ids = new Set<string>();
      for (const c of present) {
        if (!c.id || ids.has(c.id)) c.id = newId("call");
        ids.add(c.id);
      }
      const raw: Assistant = {
        role: "assistant",
        content: text,
        ...(refusal ? { refusal } : {}),
        ...(present.length > 0
          ? { tool_calls: present.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) }
          : {}),
      };
      return { text, toolCalls: present.map((c) => ({ id: c.id, name: c.name, args: parseArgs(c.arguments) })), raw, stop, ...(usage ? { usage } : {}) };
    },
  };
}

/** What ends a whole answer: `stop`, or on some compatible servers the end-of-sequence token's name. */
const NORMAL_ENDS = ["stop", "eos", "eos_token"];

/** How an answer ended. One its server broke off, or whose calls can't be found, is a provider's error, never an answer. */
function stopOf(finish: string, refused: boolean, called: boolean): ModelTurn["stop"] {
  if (finish === "length" || finish === "model_length") return "max_tokens";
  if (finish === "content_filter" || refused) return "refusal";
  if (called && [...NORMAL_ENDS, "tool_calls", "function_call"].includes(finish)) return "tool_use";
  if (NORMAL_ENDS.includes(finish)) return "end";
  throw new OpenAI.APIError(undefined, undefined, "The model's answer was broken off", undefined);
}

function filePart(file: ChatFile): OpenAI.Chat.ChatCompletionContentPart {
  // Not every server behind this API takes a PDF part, and one it refuses would end the session: none is sent.
  const input = fileInput(file, { pdf: false });
  if (input.kind === "image") return { type: "image_url", image_url: { url: `data:${input.mime};base64,${input.base64}` } };
  return { type: "text", text: "text" in input ? input.text : "" };
}

// A tool message holds text only: a text file a tool read joins its result, as the tool's output; an image comes after
// the run of tool messages, in a user message of its own, since nothing may come between an assistant's tool calls and
// their results.
function toMessages(items: ChatItem[]): Message[] {
  const out: Message[] = [];
  let read: OpenAI.Chat.ChatCompletionContentPart[] = [];
  for (const [i, item] of items.entries()) {
    if (item.role === "tool" && item.files?.length) {
      const parts = item.files.map(filePart);
      const texts = parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
      out.push({ role: "tool", tool_call_id: item.callId, content: [item.result, ...texts].join("\n\n") });
      read.push(...parts.filter((p) => p.type !== "text"));
    } else out.push(...toMessage(item));
    if (read.length > 0 && items[i + 1]?.role !== "tool") {
      out.push({ role: "user", content: [{ type: "text", text: "The images read by the tool calls above:" }, ...read] });
      read = [];
    }
  }
  return out;
}

function toMessage(item: ChatItem): Message[] {
  if (item.role === "user") {
    if (!item.files?.length) return [{ role: "user", content: item.text }];
    return [{ role: "user", content: [{ type: "text", text: item.text }, ...item.files.map(filePart)] }];
  }
  if (item.role === "assistant") {
    const raw = item.raw === undefined ? { role: "assistant" as const, content: item.text } : (item.raw as Assistant);
    const calls = raw.tool_calls?.map((c) =>
      c.type === "function" ? { ...c, function: { ...c.function, arguments: replayedArgs(c.function.arguments) } } : c,
    );
    const message: Assistant = calls ? { ...raw, tool_calls: calls } : raw;
    // An empty answer is left out: servers refuse an assistant message with neither content nor tool calls.
    return (typeof message.content === "string" ? message.content.trim() : message.content?.length) || message.tool_calls?.length || message.refusal
      ? [message]
      : [];
  }
  return [{ role: "tool", tool_call_id: item.callId, content: item.result }];
}
