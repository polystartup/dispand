import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { expect, test } from "vitest";
import { SecretError } from "../secrets.ts";
import { stored } from "../messages/index.ts";
import { contextTooLong, MAX_RETRY_WAIT_MS, MODEL_RETRIES, retryDelay } from "./clients.ts";
import { providerError } from "./runner.ts";

const failure = (status: number | undefined, headers: Record<string, string> = {}) =>
  Object.assign(new Error("provider"), { status, headers: new Headers(headers) });

test("a transient failure waits what the provider asks for", () => {
  expect(retryDelay(failure(429, { "retry-after-ms": "250" }), 0)).toBe(250);
  expect(retryDelay(failure(503, { "retry-after": "2" }), 0)).toBe(2_000);
  const date = retryDelay(failure(529, { "retry-after": new Date(Date.now() + 60_000).toUTCString() }), 0);
  expect(date).toBeGreaterThan(55_000);
  expect(date).toBeLessThanOrEqual(60_000);
  expect(retryDelay(failure(429, { "retry-after-ms": "", "retry-after": "1" }), 0)).toBe(1_000);
  expect(retryDelay(failure(429, { "retry-after": new Date(Date.now() - 60_000).toUTCString() }), 0)).toBe(0);
});

test("without a wait asked, retries back off from 5 s, doubling", () => {
  for (const [retried, full] of [
    [0, 5_000],
    [1, 10_000],
    [4, 80_000],
  ] as const) {
    const wait = retryDelay(failure(500), retried)!;
    expect(wait).toBeGreaterThan(full * 0.75 - 1);
    expect(wait).toBeLessThanOrEqual(full);
  }
});

test("a failure is retried at most MODEL_RETRIES times, and never past the longest wait", () => {
  expect(retryDelay(failure(429, { "retry-after": "1" }), MODEL_RETRIES - 1)).toBe(1_000);
  expect(retryDelay(failure(429, { "retry-after": "1" }), MODEL_RETRIES)).toBeUndefined();
  expect(retryDelay(failure(429, { "retry-after-ms": String(MAX_RETRY_WAIT_MS) }), 0)).toBe(MAX_RETRY_WAIT_MS);
  expect(retryDelay(failure(429, { "retry-after": String(MAX_RETRY_WAIT_MS / 1000 + 1) }), 0)).toBeUndefined();
});

test("only what the SDKs retry is transient, unless the provider says otherwise", () => {
  for (const status of [408, 409, 429, 500, 502, 503, 529]) expect(retryDelay(failure(status), 0), String(status)).toBeDefined();
  for (const status of [400, 401, 403, 404, 413, 422]) expect(retryDelay(failure(status), 0), String(status)).toBeUndefined();
  expect(retryDelay(failure(503, { "x-should-retry": "false" }), 0)).toBeUndefined();
  expect(retryDelay(failure(400, { "x-should-retry": "true" }), 0)).toBeDefined();
  expect(retryDelay(new Anthropic.APIConnectionError({ message: "reset" }), 0)).toBeDefined();
  expect(retryDelay(new OpenAI.APIConnectionTimeoutError(), 0)).toBeDefined();
  const streamed = (type: string) =>
    new Anthropic.APIError(undefined, { type: "error", error: { type, message: "" } }, undefined, new Headers(), type as never);
  expect(retryDelay(streamed("overloaded_error"), 0)).toBeDefined();
  expect(retryDelay(streamed("api_error"), 0)).toBeDefined();
  expect(retryDelay(streamed("invalid_request_error"), 0)).toBeUndefined();
  expect(retryDelay(new OpenAI.APIUserAbortError(), 0)).toBeUndefined();
  expect(retryDelay(new SecretError(), 0)).toBeUndefined();
  expect(retryDelay(new Error("The model's stream ended before the response did"), 0)).toBeUndefined();
  expect(retryDelay(undefined, 0)).toBeUndefined();
});

test("a provider's context-length refusal is told from any other 400", () => {
  const anthropic = (status: number, message: string) =>
    Anthropic.APIError.generate(status, { type: "error", error: { type: "invalid_request_error", message } }, undefined, new Headers());
  const openai = (status: number, error: Record<string, unknown>) => OpenAI.APIError.generate(status, { error }, undefined, new Headers());
  expect(contextTooLong(anthropic(400, "prompt is too long: 215000 tokens > 200000 maximum"))).toBe(true);
  expect(contextTooLong(openai(400, { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" }))).toBe(true);
  // vLLM, llama.cpp, Mistral and Gemini behind the OpenAI-compatible API.
  for (const message of [
    "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens.",
    "the request exceeds the available context size, try increasing it",
    "Prompt contains 40000 tokens, too large for model with 32768 maximum context length",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
  ])
    expect(contextTooLong(openai(400, { message, code: null })), message).toBe(true);
  expect(contextTooLong(anthropic(400, "max_tokens: 200000 > 128000, which is the maximum allowed"))).toBe(false);
  expect(contextTooLong(anthropic(429, "prompt is too long"))).toBe(false);
  expect(contextTooLong(failure(400))).toBe(false);
  expect(contextTooLong(Object.assign(new Error("prompt is too long"), { status: 400 }))).toBe(false);
});

test("a provider's error is told by its status, type and code, never its message", () => {
  const h = { kind: "anthropic" as const };
  const refused = new Anthropic.APIError(
    400,
    { type: "error", error: { type: "invalid_request_error", message: "messages.1.content: secret words" } },
    "secret words",
    new Headers(),
  );
  expect(providerError(refused, h)).toBe(stored("cloud.fail.providerErrorType", { status: 400, type: "invalid_request_error" }));
  expect(providerError(Object.assign(new Error("x"), { status: 404, type: "not_found_error", errorCode: "model_not_found" }), h)).toBe(
    stored("cloud.fail.providerErrorType", { status: 404, type: "not_found_error/model_not_found" }),
  );
  expect(providerError(Object.assign(new Error("x"), { status: 422, type: "words a server wrote" }), h)).toBe(
    stored("cloud.fail.providerError", { status: 422 }),
  );
  expect(providerError(Object.assign(new Error("x"), { status: 503 }), h)).toBe(stored("cloud.fail.providerError", { status: 503 }));
});
