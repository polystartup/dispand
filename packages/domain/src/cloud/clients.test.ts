import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { expect, onTestFinished, test } from "vitest";
import { SecretError } from "../secrets.ts";
import { stored } from "../messages/index.ts";
import { contextTooLong, createModelClient, MAX_RETRY_WAIT_MS, MODEL_RETRIES, retryDelay } from "./clients.ts";
import { collect, fixture } from "./fake-fetch.ts";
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
  expect(retryDelay(new Error("anything else"), 0)).toBeUndefined();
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

test("a provider's error is told by its status and known type, never its message", () => {
  const h = { kind: "anthropic" as const };
  const refused = new Anthropic.APIError(
    400,
    { type: "error", error: { type: "invalid_request_error", message: "messages.1.content: secret words" } },
    "secret words",
    new Headers(),
  );
  expect(providerError(refused, h)).toBe(stored("cloud.fail.providerErrorType", { status: 400, type: "invalid_request_error" }));
  // A type no API is known to send could be anything a gateway echoes: only the status is shown.
  expect(providerError(Object.assign(new Error("x"), { status: 400, type: "sk-ant-api03-echoed" }), h)).toBe(
    stored("cloud.fail.providerError", { status: 400 }),
  );
  expect(providerError(Object.assign(new Error("x"), { status: 503 }), h)).toBe(stored("cloud.fail.providerError", { status: 503 }));
});

test("an error a provider sends inside its stream is told and retried as the same one sent as its response, never as an unreachable host", async () => {
  /** What the turn of a provider that answers 200, then `sse`, throws. */
  const thrown = (kind: "anthropic" | "openai" | "openai-compatible", sse: string) =>
    createModelClient(
      { kind, model: "m", systemPrompt: "", apiKey: "sk-test", baseUrl: "https://llm.example.test/v1" },
      { fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }) },
    )
      .turn({ system: "", items: [{ role: "user", text: "Hi" }], tools: [], ...collect() })
      .then(
        () => expect.unreachable(),
        (err: unknown) => err,
      );
  const anthropic = (type: string) => `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: "secret words" } })}\n\n`;
  const chat = (error: object) => `data: ${JSON.stringify({ error: { message: "secret words", ...error } })}\n\n`;
  const failed = (error: object | null) =>
    `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", sequence_number: 1, response: { id: "resp_1", status: "failed", output: [], error } })}\n\n`;
  const outOfCredit = stored("cloud.fail.outOfCredit");
  const rateLimited = stored("cloud.fail.rateLimited");
  const keyRefused = stored("cloud.fail.keyRefused");
  const cases: [Parameters<typeof thrown>[0], string, string, boolean][] = [
    // As OpenAI sends it: an `error` event, then the response that failed.
    ["openai", fixture("responses-spend-limit.sse"), outOfCredit, false],
    ["openai", failed({ code: "insufficient_quota", message: "secret words" }), outOfCredit, false],
    ["openai", failed({ code: "project_spend_limit_exceeded", message: "secret words" }), outOfCredit, false],
    ["openai", failed({ code: "rate_limit_exceeded", message: "secret words" }), rateLimited, true],
    ["openai", failed({ code: "server_error", message: "secret words" }), stored("cloud.fail.providerError", { status: 500 }), true],
    ["openai", failed({ code: "context_length_exceeded", message: "secret words" }), stored("cloud.fail.contextTooLong"), false],
    ["openai", failed({ code: "sk-echoed", message: "secret words" }), stored("cloud.fail.providerFailed"), false],
    ["openai", failed(null), stored("cloud.fail.providerFailed"), false],
    ["openai-compatible", chat({ type: "insufficient_quota", code: "insufficient_quota" }), outOfCredit, false],
    // A gateway that streams the status as its code.
    ["openai-compatible", chat({ code: 402 }), outOfCredit, false],
    ["openai-compatible", chat({ code: 429 }), rateLimited, true],
    ["openai-compatible", chat({ code: 502 }), stored("cloud.fail.providerError", { status: 502 }), true],
    ["openai-compatible", chat({ code: "invalid_api_key" }), keyRefused, false],
    ["openai-compatible", chat({ code: 500.123 }), stored("cloud.fail.providerFailed"), false],
    ["openai-compatible", chat({}), stored("cloud.fail.providerFailed"), false],
    ["anthropic", anthropic("billing_error"), outOfCredit, false],
    ["anthropic", anthropic("rate_limit_error"), rateLimited, true],
    ["anthropic", anthropic("authentication_error"), keyRefused, false],
    ["anthropic", anthropic("overloaded_error"), stored("cloud.fail.providerErrorType", { status: 529, type: "overloaded_error" }), true],
  ];
  for (const [kind, sse, said, again] of cases) {
    const err = await thrown(kind, sse);
    expect(providerError(err, { kind, apiKey: "sk" }), sse).toBe(said);
    expect(retryDelay(err, 0) !== undefined, sse).toBe(again);
  }
});

/** What each provider streams as it thinks, then as it starts a tool call. */
const event = (data: { type: string }) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const chunk = (delta: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
const THINKING = {
  anthropic:
    event({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [], usage: { input_tokens: 12, output_tokens: 1 } } } as never) +
    event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } as never) +
    event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm." } } as never),
  openai: event({ type: "response.reasoning_summary_text.delta", delta: "Hmm." } as never),
  "openai-compatible": chunk({ reasoning_content: "Hmm." }),
};
const CALLING = {
  anthropic: event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "search", input: {} } } as never),
  openai: event({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "t1", name: "search" } } as never),
  "openai-compatible": chunk({ tool_calls: [{ index: 0, id: "t1", function: { name: "search", arguments: "" } }] }),
};

test.each(
  (["anthropic", "openai", "openai-compatible"] as const).flatMap((kind) => [
    [kind, "reset"] as const,
    [kind, "closed early"] as const,
    [kind, "closed before anything"] as const,
  ]),
)("a connection to %s %s is one that was lost: asked again, and told as unreachable", async (kind, how) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (how === "closed before anything") return void res.end();
    res.write(THINKING[kind] + CALLING[kind], () => (how === "reset" ? setTimeout(() => res.destroy(), 20) : res.end()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const baseUrl = `http://${host}`;
  let generated = 0;
  let called = 0;
  const err = await createModelClient({ kind, model: "m", systemPrompt: "", apiKey: "sk-test", baseUrl })
    .turn({
      system: "",
      items: [{ role: "user", text: "Hi" }],
      tools: [],
      ...collect(),
      onGenerated: (bytes) => (generated += bytes),
      onToolCall: () => called++,
    })
    .then(
      () => expect.unreachable(),
      (e: unknown) => e,
    );
  expect(retryDelay(err, 0)).toBeDefined();
  expect(providerError(err, { kind, baseUrl })).toBe(stored("cloud.fail.unreachable", { host }));
  if (how === "closed before anything") return;
  expect(generated).toBeGreaterThan(0);
  // The runner makes no call again once told of one.
  expect(called).toBe(1);
});

test("a stream that isn't JSON is no lost connection: it isn't asked again", async () => {
  for (const kind of ["anthropic", "openai", "openai-compatible"] as const) {
    const err = await createModelClient(
      { kind, model: "m", systemPrompt: "", apiKey: "sk-test", baseUrl: "https://llm.example.test/v1" },
      { fetch: async () => new Response("event: x\ndata: {not json\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }) },
    )
      .turn({ system: "", items: [{ role: "user", text: "Hi" }], tools: [], ...collect() })
      .catch((e: unknown) => e);
    expect(err, kind).toBeInstanceOf(Error);
    expect(retryDelay(err, 0), kind).toBeUndefined();
  }
});

test("an answer that ended for a reason no provider documents fails as the provider's error, never as an answer", async () => {
  const anthropic = fixture("anthropic-end.sse").replace('"end_turn"', '"broken_off"');
  const openai = `event: response.incomplete\ndata: ${JSON.stringify({
    type: "response.incomplete",
    sequence_number: 1,
    response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "broken_off" }, output: [] },
  })}\n\n`;
  for (const [kind, sse] of [
    ["anthropic", anthropic],
    ["openai", openai],
  ] as const) {
    const err = await createModelClient(
      { kind, model: "m", systemPrompt: "", apiKey: "sk-test" },
      { fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }) },
    )
      .turn({ system: "", items: [{ role: "user", text: "Hi" }], tools: [], ...collect() })
      .catch((e: unknown) => e);
    expect(err, kind).toBeInstanceOf(Error);
    expect(providerError(err, { kind }), kind).toBe(stored("cloud.fail.providerFailed"));
  }
});

test("an account out of credit isn't asked again, however the provider says so, and a connection that failed still is", () => {
  const h = { kind: "openai" as const };
  const quota = OpenAI.APIError.generate(429, { error: { type: "insufficient_quota", code: "insufficient_quota" } }, undefined, new Headers());
  expect(retryDelay(quota, 0)).toBeUndefined();
  expect(providerError(quota, h)).toBe(stored("cloud.fail.outOfCredit"));
  // A harness whose key was removed: refused as it has none, its owner told to add one.
  const refused401 = Object.assign(new Error("x"), { status: 401 });
  expect(providerError(refused401, { kind: "anthropic" })).toBe(stored("cloud.fail.noKey"));
  expect(providerError(refused401, { kind: "anthropic", apiKey: "sk" })).toBe(stored("cloud.fail.keyRefused"));
  const cut = new OpenAI.APIConnectionError({ message: "reset" });
  expect(retryDelay(cut, 0)).toBeDefined();
  expect(providerError(cut, h)).toBe(stored("cloud.fail.unreachable", { host: "api.openai.com" }));
});

test.each([
  ["anthropic", { kind: "anthropic" as const, model: "claude-opus-5-5", systemPrompt: "", apiKey: "k" }, "anthropic-tool-use.sse"],
  ["openai", { kind: "openai" as const, model: "gpt-5.6", systemPrompt: "", apiKey: "k" }, "responses-tool-use.sse"],
  [
    "openai-compatible",
    { kind: "openai-compatible" as const, model: "m", systemPrompt: "", apiKey: "k", baseUrl: "https://llm.example/v1" },
    "chat-tool-use.sse",
  ],
] as const)("the %s client sizes every streamed delta, its tool arguments too, for a call cut before its counts", async (_kind, harness, name) => {
  const fetch = async () => new Response(fixture(name), { status: 200, headers: { "content-type": "text/event-stream" } });
  let generated = 0;
  const tools = [{ name: "web_search", description: "Search", inputSchema: { type: "object" } }];
  const turn = await createModelClient(harness, { fetch }).turn({
    system: "",
    items: [{ role: "user", text: "Find dispand" }],
    tools,
    ...collect(),
    onGenerated: (bytes) => (generated += bytes),
  });
  // The text and the tool's arguments, as streamed: `{"query":"dispand","limit":3}`.
  expect(turn.text).toBe("Let me search.");
  expect(generated).toBeGreaterThanOrEqual(Buffer.byteLength(turn.text) + Buffer.byteLength(JSON.stringify(turn.toolCalls[0]!.args)));
});
