import { APIConnectionError as AnthropicConnectionError, APIError as AnthropicError, APIUserAbortError as AnthropicAbortError } from "@anthropic-ai/sdk";
import { APIConnectionError as OpenAIConnectionError, APIError as OpenAIError, APIUserAbortError as OpenAIAbortError } from "openai";
import { createAnthropicClient } from "./anthropic.ts";
import type { ClientDeps, ClientHarness, ModelClient } from "./model-client.ts";
import { promptTooLong } from "./models.ts";
import { createChatClient } from "./openai-chat.ts";
import { createResponsesClient } from "./openai-responses.ts";

// Apart from `model-client.ts`, which each of these clients imports.
export function createModelClient(h: ClientHarness, deps: ClientDeps = {}): ModelClient {
  switch (h.kind) {
    case "anthropic":
      return createAnthropicClient(h, deps);
    case "openai":
      return createResponsesClient(h, deps);
    case "openai-compatible":
      return createChatClient(h, deps);
  }
}

/**
 * The error types and codes the providers document, with the HTTP status each comes with: one sent inside a stream that had
 * already answered 200 has no status of its own (`failureOf`).
 */
const STATUS_OF = new Map([
  ["invalid_request_error", 400],
  ["context_length_exceeded", 400],
  ["authentication_error", 401],
  ["invalid_api_key", 401],
  ["billing_error", 402],
  ["permission_error", 403],
  ["not_found_error", 404],
  ["conflict_error", 409],
  ["request_too_large", 413],
  ["insufficient_quota", 429],
  ["project_spend_limit_exceeded", 429],
  ["rate_limit_error", 429],
  ["rate_limit_exceeded", 429],
  ["api_error", 500],
  ["server_error", 500],
  ["timeout_error", 504],
  ["overloaded_error", 529],
]);

/** The types and codes of an account with no credit left, or at its spend limit: asking again changes nothing. */
const OUT_OF_CREDIT = ["billing_error", "insufficient_quota", "project_spend_limit_exceeded"];

/**
 * What a provider answered a failed call with, whether as the response itself or inside its stream: its status (from its
 * type or code when it has none; some gateways stream the status as the code), its type when it is a documented one, and
 * whether the account is out of credit. Undefined when no provider answered: a connection that failed or was cut.
 */
export function failureOf(err: unknown): { status?: number; type?: string; outOfCredit: boolean } | undefined {
  const { status, type, code } = (err ?? {}) as { status?: unknown; type?: unknown; code?: unknown };
  const streamed =
    (err instanceof AnthropicError || err instanceof OpenAIError) &&
    !(err instanceof AnthropicConnectionError || err instanceof OpenAIConnectionError || err instanceof AnthropicAbortError || err instanceof OpenAIAbortError);
  if (typeof status !== "number" && !streamed) return undefined;
  // What a gateway sends could be anything: only what is documented is kept.
  const known = [type, code].filter((t): t is string => typeof t === "string" && STATUS_OF.has(t));
  const told = Number(code);
  const found = typeof status === "number" ? status : Number.isInteger(told) && told >= 400 && told < 600 ? told : known.map((t) => STATUS_OF.get(t)!)[0];
  return {
    ...(found === undefined ? {} : { status: found }),
    ...(typeof type === "string" && known.includes(type) ? { type } : {}),
    outOfCredit: found === 402 || known.some((t) => OUT_OF_CREDIT.includes(t)),
  };
}

/** Retries of a model call that failed transiently (`retryDelay`). */
export const MODEL_RETRIES = 5;
/** The longest wait before a retry: a provider that asks for more fails the call at once. */
export const MAX_RETRY_WAIT_MS = 5 * 60_000;

/**
 * How long to wait before making a failed model call again, or undefined when it isn't retried:
 * after `MODEL_RETRIES` retries, or when the error isn't transient. Transient errors are those
 * the SDKs retry: the status codes 408, 409, 429 and 5xx, and a connection that failed or timed
 * out. So is one of these the provider streamed after its 200 (`failureOf`). A provider's
 * `x-should-retry` header overrides that, and an account out of credit is never asked again. The wait is what the provider asks
 * for (`retry-after-ms`, `retry-after`), up to `MAX_RETRY_WAIT_MS`. Otherwise it is 5 s, doubled
 * on each retry, less up to a quarter, so retries spread out. The clients turn off their SDK's
 * own retries, which bound their waits each their own way (Anthropic's not at all).
 */
export function retryDelay(err: unknown, retried: number): number | undefined {
  if (retried >= MODEL_RETRIES) return undefined;
  const { status, outOfCredit } = failureOf(err) ?? {};
  if (outOfCredit) return undefined;
  const { headers } = (err ?? {}) as { headers?: { get?: (name: string) => string | null } };
  const header = (name: string) => (typeof headers?.get === "function" ? headers.get(name) : null);
  const told = header("x-should-retry");
  const transient =
    told === "true" ||
    (told !== "false" &&
      ((status !== undefined && (status === 408 || status === 409 || status === 429 || status >= 500)) ||
        err instanceof AnthropicConnectionError ||
        err instanceof OpenAIConnectionError));
  if (!transient) return undefined;
  const asked = askedWait(header("retry-after-ms"), header("retry-after"));
  if (asked !== undefined) return asked <= MAX_RETRY_WAIT_MS ? asked : undefined;
  return 5_000 * 2 ** retried * (1 - Math.random() * 0.25);
}

/**
 * Whether the provider refused the call for passing the model's context window: OpenAI's code,
 * Anthropic's "prompt is too long", or the words OpenAI-compatible servers use (vLLM, llama.cpp,
 * Mistral, Gemini). Only a 400 is read: the runner makes the call again with less history.
 */
export function contextTooLong(err: unknown): boolean {
  if (!(err instanceof AnthropicError || err instanceof OpenAIError) || failureOf(err)?.status !== 400) return false;
  return promptTooLong({ status: 400, message: err.message, code: err instanceof OpenAIError ? err.code : undefined });
}

/** The wait a provider asks for, in milliseconds: `retry-after-ms`, else `retry-after` in seconds or as a date. */
function askedWait(ms: string | null, after: string | null): number | undefined {
  const millis = Number.parseFloat(ms ?? "");
  if (Number.isFinite(millis) && millis >= 0) return millis;
  if (!after) return undefined;
  const seconds = Number.parseFloat(after);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(after) - Date.now();
  return Number.isNaN(wait) ? undefined : Math.max(wait, 0);
}
