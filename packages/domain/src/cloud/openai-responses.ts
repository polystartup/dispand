import OpenAI from "openai";
import type { ResponseInputItem, ResponseOutputItem } from "openai/resources/responses/responses";
import {
  fileInput,
  generatedBytes,
  parseArgs,
  replayedArgs,
  strictCompatible,
  type ChatFile,
  type ChatItem,
  type ClientDeps,
  type ClientHarness,
  type ModelClient,
  type ModelTurn,
  type Usage,
} from "./model-client.ts";
import { capRefused, outputCap, promptTooLong } from "./models.ts";

// The servers that refused a default output cap, by base URL and model: asked without it from then on, as a client is made per call.
const refusesCap = new Set<string>();

// Responses API, stateless: `store: false`, so every turn sends the whole history, and the
// output items (reasoning items carry their `encrypted_content` when nothing is stored) go
// back unchanged as input.
export function createResponsesClient(h: ClientHarness, deps: ClientDeps): ModelClient {
  const client = openAIClient(h, h.baseUrl ?? "https://api.openai.com/v1", deps);
  const server = JSON.stringify([h.baseUrl ?? "", h.model]);
  // Every call is capped (`outputCap`), but on an endpoint that doesn't charge, which keeps the harness's own cap only.
  const cap = h.free && !h.maxTokens ? undefined : outputCap(h);
  return {
    async turn({ system, items, tools, signal, onText, onUsage, onGenerated, onToolCall }) {
      const create = (withCap: boolean) =>
        client.responses.create(
          {
            model: h.model,
            ...(system ? { instructions: system } : {}),
            input: toInput(items),
            store: false,
            stream: true,
            ...(tools.length > 0
              ? {
                  tools: tools.map((t) => ({
                    type: "function" as const,
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema,
                    strict: t.strict !== false && strictCompatible(t.inputSchema),
                  })),
                }
              : {}),
            ...(withCap ? { max_output_tokens: cap } : {}),
            ...(h.effort ? { reasoning: { effort: h.effort } } : {}),
          },
          { signal },
        );
      // A default cap past the model's own most: asked again without it, and from then on, the model's
      // own most keeping the answer within what was reserved; a harness's own stays.
      const withCap = cap !== undefined && !(refusesCap.has(server) && !h.maxTokens);
      const stream = await create(withCap).catch((err: unknown) => {
        if (!withCap || h.maxTokens || !(err instanceof OpenAI.APIError)) throw err;
        // A prompt too long: asked once more without the default cap, for this call only. Prompt and
        // cap together passed the model's context, so what it may write is less than the cap.
        if (promptTooLong(err)) return create(false);
        if (!capRefused(err)) throw err;
        refusesCap.add(server);
        return create(false);
      });
      let final: OpenAI.Responses.Response | undefined;
      for await (const event of received(stream)) {
        // Text, reasoning, refusals and tool arguments all stream as `delta`s.
        if ("delta" in event) onGenerated?.(generatedBytes(event.delta));
        if (event.type === "response.output_item.added" && event.item.type === "function_call") onToolCall?.();
        if (event.type === "response.output_text.delta") onText(event.delta);
        else if (event.type === "response.completed" || event.type === "response.incomplete") {
          final = event.response;
          if (final.usage) onUsage?.(usageOf(final.usage));
        } else if (event.type === "response.failed") {
          // Billed for what it counted before it failed.
          if (event.response.usage) onUsage?.(usageOf(event.response.usage));
          // As the SDK throws the `error` event that comes before it, when one does.
          throw new OpenAI.APIError(undefined, event.response.error ?? undefined, "The model failed", undefined);
        }
      }
      signal.throwIfAborted();
      if (!final) throw new OpenAI.APIConnectionError({ message: "The model's stream ended before the response did" });
      return toTurn(final);
    },
  };
}

/** A stream's events, a connection lost while they come told as the SDK tells one lost before: `fetch` throws it as a `TypeError`. */
export async function* received<T>(stream: AsyncIterable<T>): AsyncGenerator<T> {
  try {
    yield* stream;
  } catch (err) {
    if (err instanceof TypeError) throw new OpenAI.APIConnectionError({ message: "The connection was lost before the response ended", cause: err });
    throw err;
  }
}

// Only what the harness says: no key, organization, project or URL from the server's environment.
export function openAIClient(h: ClientHarness, baseURL: string, deps: ClientDeps): OpenAI {
  return new OpenAI({
    // The SDK logs nothing: it would write raw provider data (which may echo the key) to the console.
    logLevel: "off",
    // It retries nothing either: the runner does, within bounds (`retryDelay`).
    maxRetries: 0,
    // The SDK insists on a credential; without one the Authorization header is removed below.
    apiKey: h.apiKey || "none",
    ...(h.apiKey ? {} : { defaultHeaders: { Authorization: null } }),
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    baseURL,
    fetch: deps.fetch,
  });
}

function filePart(file: ChatFile): OpenAI.Responses.ResponseInputContent {
  const input = fileInput(file);
  if (input.kind === "image") return { type: "input_image", detail: "auto", image_url: `data:${input.mime};base64,${input.base64}` };
  if (input.kind === "pdf") return { type: "input_file", filename: file.name.slice(0, 255), file_data: `data:application/pdf;base64,${input.base64}` };
  return { type: "input_text", text: input.text };
}

function toInput(items: ChatItem[]): ResponseInputItem[] {
  return items.flatMap((item): ResponseInputItem[] => {
    if (item.role === "user") {
      if (!item.files?.length) return [{ role: "user", content: item.text }];
      return [{ role: "user", content: [{ type: "input_text", text: item.text }, ...item.files.map(filePart)] }];
    }
    // An empty answer is left out: an assistant message needs content.
    if (item.role === "assistant")
      return item.raw !== undefined
        ? (item.raw as ResponseInputItem[]).map((x) => (x.type === "function_call" ? { ...x, arguments: replayedArgs(x.arguments) } : x))
        : item.text.trim()
          ? [{ role: "assistant", content: item.text }]
          : [];
    // A file a tool read goes in its output, after the output's text.
    if (item.files?.length)
      return [
        {
          type: "function_call_output",
          call_id: item.callId,
          output: [{ type: "input_text", text: item.result }, ...(item.files.map(filePart) as OpenAI.Responses.ResponseFunctionCallOutputItemList)],
        },
      ];
    return [{ type: "function_call_output", call_id: item.callId, output: item.result }];
  });
}

function toTurn(response: OpenAI.Responses.Response): ModelTurn {
  const output: ResponseOutputItem[] = response.output;
  let text = "";
  let refused = false;
  const toolCalls: ModelTurn["toolCalls"] = [];
  for (const item of output) {
    if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "output_text") text += part.text;
        else if (part.type === "refusal") refused = true;
      }
    } else if (item.type === "function_call") {
      toolCalls.push({ id: item.call_id, name: item.name, args: parseArgs(item.arguments) });
    }
  }
  const reason = response.status === "incomplete" ? response.incomplete_details?.reason : undefined;
  // Cut short for a reason it doesn't document: a provider's error, never an answer.
  if (response.status === "incomplete" && reason !== "max_output_tokens" && reason !== "content_filter")
    throw new OpenAI.APIError(undefined, undefined, "The model's answer was broken off", undefined);
  const stop: ModelTurn["stop"] =
    reason === "max_output_tokens" ? "max_tokens" : reason === "content_filter" || refused ? "refusal" : toolCalls.length > 0 ? "tool_use" : "end";
  return {
    text,
    toolCalls,
    raw: output,
    stop,
    ...(response.usage ? { usage: usageOf(response.usage) } : {}),
  };
}

function usageOf(u: OpenAI.Responses.ResponseUsage): Usage {
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.input_tokens_details?.cached_tokens ?? 0 };
}
