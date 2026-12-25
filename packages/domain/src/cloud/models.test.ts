import { expect, test } from "vitest";
import { capRefused, contextBudget, defaultModel, listModels, ModelListError, outputCap } from "./models.ts";

const KEY = "sk-secret-0123456789";

function fake(status: number, body: unknown, calls: { url: string; init: RequestInit }[] = []) {
  return (async (url: URL | string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("anthropic lists /v1/models with its headers and display names", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const models = await listModels(
    "anthropic",
    undefined,
    KEY,
    fake(200, { data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }], has_more: false }, calls),
  );
  expect(models).toEqual([{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }]);
  expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
  expect(calls[0]!.init.headers).toMatchObject({ "x-api-key": KEY, "anthropic-version": "2023-06-01" });
  expect(calls[0]!.init.redirect).toBe("error");
});

test("openai and compatible list /models with a bearer key", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  expect(await listModels("openai", undefined, KEY, fake(200, { data: [{ id: "gpt-6" }] }, calls))).toEqual([{ id: "gpt-6", label: "gpt-6" }]);
  expect(calls[0]!.url).toBe("https://api.openai.com/v1/models");
  expect(calls[0]!.init.headers).toEqual({ authorization: `Bearer ${KEY}` });
  await listModels("openai-compatible", "http://127.0.0.1:9/v1/", undefined, fake(200, { data: [] }, calls));
  expect(calls[1]!.url).toBe("http://127.0.0.1:9/v1/models");
  expect(calls[1]!.init.headers).toEqual({});
});

test("models maps a provider 401 or 403 to a clean error", async () => {
  const body = { error: { message: `Incorrect API key provided: ${KEY}` } };
  for (const [status, text] of [
    [401, "The provider refused the key."],
    [403, "The provider accepted the key but refuses its calls."],
  ] as const) {
    const error = await listModels("openai", undefined, KEY, fake(status, body)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelListError);
    expect((error as Error).message).toBe(text);
  }
  // A server that answers was reached: what it answered, and where a wrong path is likely.
  for (const [status, reply, text] of [
    [404, body, "llm.test answered 404: check the path of the base URL, often /v1."],
    [500, body, "llm.test answered 500 instead of its list of models."],
    [200, `not json ${KEY}`, "llm.test didn't answer with a list of models: check the path of the base URL, often /v1."],
    [200, { data: `${KEY}` }, "llm.test didn't answer with a list of models: check the path of the base URL, often /v1."],
  ] as const) {
    const error = (await listModels("openai", "https://llm.test/v1", KEY, fake(status, reply)).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(text);
    expect(error.message).not.toContain(KEY);
  }
  const down = (async () => {
    throw new Error(`connect ECONNREFUSED with ${KEY}`);
  }) as typeof fetch;
  const error = (await listModels("anthropic", "https://llm.test", KEY, down).catch((e: unknown) => e)) as Error;
  expect(error.message).toBe("Couldn't reach llm.test.");
});

test("a call's context budget follows the model's limit, less the answer's room and a fifth to spare", () => {
  expect(contextBudget({ model: "claude-opus-5-5" })).toBe(700_000);
  expect(contextBudget({ model: "claude-haiku-4-5-20251001" })).toBe(140_000);
  expect(contextBudget({ model: "claude-sonnet-4-5", maxTokens: 64_000 })).toBe(108_800);
  expect(contextBudget({ model: "anthropic.claude-sonnet-4-6" })).toBe(700_000);
  expect(contextBudget({ model: "anthropic/claude-opus-4.8" })).toBe(700_000);
  expect(contextBudget({ model: "anthropic/claude-sonnet-4.5" })).toBe(140_000);
  expect(contextBudget({ model: "gpt-5.4-mini" })).toBe(190_400);
  expect(contextBudget({ model: "gpt-5.6-sol" })).toBe(645_400);
  expect(contextBudget({ model: "o3" })).toBe(140_000);
  // Unknown (`gpt-4o` is 128k too): the default; an answer's room past half the limit counts as half.
  expect(contextBudget({ model: "llama-3.3-70b" })).toBe(89_600);
  expect(contextBudget({ model: "gpt-4o", maxTokens: 500_000 })).toBe(51_200);
});

test("every call's output cap: the harness's, else Anthropic's default, else the answer room its context leaves, up to that default", () => {
  expect(outputCap({ kind: "anthropic", model: "claude-opus-5-5", maxTokens: 8000 })).toBe(8000);
  expect(outputCap({ kind: "anthropic", model: "claude-opus-5-5" })).toBe(64_000);
  expect(outputCap({ kind: "openai", model: "o3" })).toBe(25_000);
  expect(outputCap({ kind: "openai-compatible", model: "llama-3.3-70b" })).toBe(16_000);
  // An eighth of a 922K window would be 115,250 tokens: no default cap passes Anthropic's.
  expect(outputCap({ kind: "openai", model: "gpt-6.2-astra" })).toBe(64_000);
});

test("a refused cap is told from other refusals by the provider's words", () => {
  expect(capRefused({ status: 400, message: "max_tokens is too large: 16000. This model supports at most 8192 completion tokens." })).toBe(true);
  expect(capRefused({ status: 400, message: "Invalid 'max_output_tokens': integer above maximum value." })).toBe(true);
  expect(capRefused({ status: 400, message: "Unrecognized request argument supplied: stream_options" })).toBe(false);
  expect(capRefused({ status: 429, message: "max_tokens per minute exceeded" })).toBe(false);
  // A prompt too long names a maximum too, but no cap: the runner shrinks the prompt instead.
  expect(capRefused({ status: 400, message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130123 tokens." })).toBe(
    false,
  );
  expect(capRefused({ status: 400, message: "The input token count exceeds the maximum number of tokens allowed." })).toBe(false);
  expect(capRefused({ status: 400, code: "context_length_exceeded", message: "max_tokens and the input exceed the model's maximum." })).toBe(false);
});

test("a new harness starts from Anthropic's default, else the newest listed model the prices know, else none", () => {
  const models = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
  expect(defaultModel("anthropic", models("claude-haiku-4-5", "claude-opus-5-5"))).toBe("claude-opus-5-5");
  expect(defaultModel("anthropic", models("claude-haiku-4-5", "claude-sonnet-5-5"))).toBe("claude-sonnet-5-5");
  // OpenAI lists embeddings and images too, in no order.
  expect(defaultModel("openai", models("text-embedding-3-large", "gpt-5.4-mini", "dall-e-3", "gpt-6.1-sol"))).toBe("gpt-6.1-sol");
  expect(defaultModel("openai", models("text-embedding-3-large"))).toBeNull();
  expect(defaultModel("openai-compatible", models("local-model"))).toBe("local-model");
  expect(defaultModel("openai-compatible", models("a", "b"))).toBeNull();
});
