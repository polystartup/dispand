import { describe, expect, it, vi } from "vitest";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";
import { stored } from "../messages/index.ts";
import { createModelClient, retryDelay } from "./clients.ts";
import type { ChatItem, ToolSpec } from "./model-client.ts";
import { outputCap } from "./models.ts";
import { providerError } from "./runner.ts";

const uncapped = {
  kind: "openai-compatible" as const,
  baseUrl: "http://llm.local:8000/v1",
  model: "llama-4",
  systemPrompt: "",
  temperature: 0.2,
};
const harness = { ...uncapped, maxTokens: 4000 };
const tools: ToolSpec[] = [
  {
    name: "web_search",
    description: "Search the web",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
];
const user: ChatItem = { role: "user", text: "Find dispand" };

/** A `fetch` that answers with one streamed choice per item: its delta and finish reason. */
const streams = (...choices: { delta: object; finish_reason: string | null }[]) =>
  (async () =>
    new Response(choices.map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof globalThis.fetch;

describe("openai-compatible chat client", () => {
  it.each(["error", "network_error", "abort"])("fails an answer the provider broke off (%s), as the provider's error", async (finish) => {
    const fetch = streams({ delta: { content: "The three risks are: 1." }, finish_reason: finish });
    const err = await createModelClient(harness, { fetch })
      .turn({ system: "", items: [user], tools, ...collect() })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(providerError(err, harness)).toBe(stored("cloud.fail.providerFailed"));
    expect(retryDelay(err, 0)).toBeUndefined();
  });

  it.each([
    ["stop", "end"],
    ["eos", "end"],
    ["eos_token", "end"],
    ["length", "max_tokens"],
    ["model_length", "max_tokens"],
    ["content_filter", "refusal"],
  ])("ends an answer finished by %s as %s", async (finish, stop) => {
    const fetch = streams({ delta: { content: "One." }, finish_reason: finish });
    expect((await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe(stop);
  });

  it.each(["stop", "eos", "eos_token"])("runs the tool call of an answer finished by %s", async (finish) => {
    const call = { index: 0, id: "a", function: { name: "web_search", arguments: '{"query":"one"}' } };
    const fetch = streams({ delta: { tool_calls: [call] }, finish_reason: finish });
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([{ id: "a", name: "web_search", args: { query: "one" } }]);
  });

  it.each(["tool_calls", "function_call"])("fails an answer finished by %s that holds no call", async (finish) => {
    const fetch = streams({ delta: { content: "" }, finish_reason: finish });
    await expect(createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).rejects.toThrow();
  });

  it("keeps each tool call a server sends without an index, its arguments whole", async () => {
    const fetch = streams(
      { delta: { tool_calls: [{ id: "a", function: { name: "web_search", arguments: '{"query":' } }] }, finish_reason: null },
      { delta: { tool_calls: [{ function: { arguments: '"one"}' } }] }, finish_reason: null },
      { delta: { tool_calls: [{ id: "b", function: { name: "web_search", arguments: '{"query":"two"}' } }] }, finish_reason: null },
      { delta: {}, finish_reason: "tool_calls" },
    );
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "a", name: "web_search", args: { query: "one" } },
      { id: "b", name: "web_search", args: { query: "two" } },
    ]);
  });

  it("asks again without stream_options when a strict gateway refuses it, and no more for that gateway", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("stream_options" in body)
        return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: stream_options", type: "invalid_request_error" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      return new Response(fixture("chat-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const strict = { ...harness, baseUrl: "http://strict.local:8000/v1" };
    expect((await createModelClient(strict, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe("end");
    // A client is made per call: the next one remembers the refusal.
    await createModelClient(strict, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => "stream_options" in b)).toEqual([true, false, false]);
    // Two turns sent before either learned of the refusal both ask again; another model there is still asked for usage.
    sent.length = 0;
    const both = { ...strict, model: "other" };
    await Promise.all([
      createModelClient(both, { fetch }).turn({ system: "", items: [user], tools, ...collect() }),
      createModelClient(both, { fetch }).turn({ system: "", items: [user], tools, ...collect() }),
    ]);
    expect(sent.map((b) => "stream_options" in b)).toEqual([true, true, false, false]);
  });

  it("always sends a cap, the harness's or the answer room its context leaves, but none of its own to an endpoint that doesn't charge", async () => {
    const { fetch, sent } = fakeFetch("chat-end.sse", "chat-end.sse", "chat-end.sse");
    for (const h of [uncapped, { ...uncapped, free: true as const }, { ...harness, free: true as const }])
      await createModelClient(h, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((x) => x.body.max_tokens)).toEqual([outputCap(uncapped), undefined, 4000]);
  });

  it("asks again without a default cap the server refuses, and no more for that model; a harness's own cap is never dropped", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("max_tokens" in body)
        return new Response(
          JSON.stringify({
            error: { message: "max_tokens is too large: 16000. This model supports at most 8192 completion tokens.", type: "invalid_request_error" },
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      return new Response(fixture("chat-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const small = { ...uncapped, baseUrl: "http://small.local:8000/v1" };
    expect((await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe("end");
    await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => "max_tokens" in b)).toEqual([true, false, false]);
    sent.length = 0;
    await expect(createModelClient({ ...small, maxTokens: 16000 }, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).rejects.toThrow();
    expect(sent.map((b) => b.max_tokens)).toEqual([16000]);
  });

  it("asks a call once more without a default cap that doesn't fit the model's context, for that call only", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("max_tokens" in body)
        return new Response(
          JSON.stringify({
            error: {
              message:
                "This model's maximum context length is 8192 tokens. However, you requested 16100 tokens (100 in the messages, 16000 in the completion).",
              type: "BadRequestError",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      return new Response(fixture("chat-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const small = { ...uncapped, baseUrl: "http://small-context.local:8000/v1" };
    expect((await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe("end");
    await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => "max_tokens" in b)).toEqual([true, false, true, false]);
  });

  it("sends the cap as max_completion_tokens to a server that asks for it, keeping its bound", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("max_tokens" in body)
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      return new Response(fixture("chat-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const newer = { ...harness, baseUrl: "http://newer.local:8000/v1" };
    await createModelClient(newer, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    await createModelClient(newer, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => [b.max_tokens, b.max_completion_tokens])).toEqual([
      [4000, undefined],
      [undefined, 4000],
      [undefined, 4000],
    ]);
  });

  it("never sends an empty assistant message", async () => {
    const { fetch, sent } = fakeFetch("chat-end.sse");
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: "", toolCalls: [], raw: { role: "assistant", content: "" } },
      { role: "user", text: "Hello?" },
      { role: "assistant", text: "", toolCalls: [] },
      { role: "user", text: "Still there?" },
    ];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect((sent[0]!.body.messages as { role: string }[]).map((m) => m.role)).toEqual(["user", "user", "user"]);
  });

  it("replays interrupted text before the next user message without inventing tool calls", async () => {
    const { fetch, sent } = fakeFetch("chat-end.sse");
    const items: ChatItem[] = [user, { role: "assistant", text: "Partial answer", toolCalls: [] }, { role: "user", text: "Continue differently" }];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect(sent[0]!.body.messages).toEqual([
      { role: "user", content: "Find dispand" },
      { role: "assistant", content: "Partial answer" },
      { role: "user", content: "Continue differently" },
    ]);
  });

  it("sends text deltas to onText", async () => {
    const { fetch } = fakeFetch("chat-tool-use.sse");
    const c = collect();
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...c });
    expect(c.deltas).toEqual(["Let me ", "search."]);
    expect(turn.text).toBe("Let me search.");
  });

  it("parses a tool call with its id and args", async () => {
    const { fetch } = fakeFetch("chat-tool-use.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([{ id: "call_01", name: "web_search", args: { query: "dispand", limit: 3 } }]);
  });

  it.each(["", "call_1"])("gives each call of an answer an id of its own when the server sends them all as %j", async (id) => {
    const toolCalls = ["list_repos", "create_repo", "web_search"].map((name, index) => ({ index, id, type: "function", function: { name, arguments: "{}" } }));
    const body = [
      { delta: { tool_calls: toolCalls }, finish_reason: null },
      { delta: {}, finish_reason: "tool_calls" },
    ]
      .map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`)
      .join("");
    const fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof globalThis.fetch;
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.toolCalls.map((c) => c.name)).toEqual(["list_repos", "create_repo", "web_search"]);
    const ids = turn.toolCalls.map((c) => c.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(3);
    if (id) expect(ids[0]).toBe(id);
    // Replayed under the ids their results answer.
    expect((turn.raw as { tool_calls: { id: string }[] }).tool_calls.map((c) => c.id)).toEqual(ids);
  });

  it("replays the assistant message unchanged on the next turn", async () => {
    const { fetch, sent } = fakeFetch("chat-tool-use.sse", "chat-end.sse");
    const client = createModelClient(harness, { fetch });
    const first = await client.turn({ system: "Be brief.", items: [user], tools, ...collect() });
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, raw: first.raw },
      { role: "tool", callId: "call_01", name: "web_search", result: "3 results", isError: false },
    ];
    const second = await client.turn({ system: "Be brief.", items, tools, ...collect() });
    expect(second.stop).toBe("end");

    expect(first.raw).toEqual({
      role: "assistant",
      content: "Let me search.",
      tool_calls: [{ id: "call_01", type: "function", function: { name: "web_search", arguments: '{"query":"dispand","limit":3}' } }],
    });
    expect(sent[1]!.body.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Find dispand" },
      first.raw,
      { role: "tool", tool_call_id: "call_01", content: "3 results" },
    ]);
  });

  it.each(['{"query":"unfinish', ""])("replays a call whose arguments aren't JSON (%j) with none, for servers that read them", async (args) => {
    const { fetch, sent } = fakeFetch("chat-end.sse");
    const call = (id: string, given: string) => ({ id, type: "function", function: { name: "web_search", arguments: given } });
    const raw = { role: "assistant", content: "", tool_calls: [call("a", args), call("b", '{"query": "dispand"}')] };
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: "", toolCalls: [], raw },
      { role: "tool", callId: "a", name: "web_search", result: "Not JSON", isError: true },
      { role: "tool", callId: "b", name: "web_search", result: "3 results", isError: false },
    ];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect((sent[0]!.body.messages as object[])[1]).toEqual({ ...raw, tool_calls: [call("a", "{}"), raw.tool_calls[1]] });
  });

  it("maps a refusal to stop refusal", async () => {
    const { fetch } = fakeFetch("chat-refusal.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("refusal");
  });

  it("turns invalid tool JSON into __invalid", async () => {
    const { fetch } = fakeFetch("chat-invalid-json.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("max_tokens");
    expect(turn.toolCalls).toEqual([{ id: "call_04", name: "web_search", args: { __invalid: '{"query":"unfinish' } }]);
  });

  it("sends tools, temperature and max tokens to the base URL, without a key when it has none", async () => {
    process.env.OPENAI_API_KEY = "sk-from-env";
    try {
      const { fetch, sent } = fakeFetch("chat-end.sse");
      await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
      expect(sent[0]!.url).toBe("http://llm.local:8000/v1/chat/completions");
      expect(sent[0]!.headers.get("authorization")).toBeNull();
      expect(sent[0]!.body).toMatchObject({
        model: "llama-4",
        stream: true,
        temperature: 0.2,
        max_tokens: 4000,
        tools: [{ type: "function", function: { name: "web_search", description: "Search the web", parameters: tools[0]!.inputSchema } }],
        messages: [{ role: "user", content: "Find dispand" }],
      });
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it("sends the harness key when it has one", async () => {
    const { fetch, sent } = fakeFetch("chat-end.sse");
    await createModelClient({ ...harness, apiKey: "sk-local" }, { fetch }).turn({ system: "", items: [user], tools: [], ...collect() });
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-local");
    expect(sent[0]!.body).not.toHaveProperty("tools");
  });

  it("throws instead of returning tool calls when the turn is cancelled", async () => {
    const { fetch } = fakeFetch("chat-tool-use.sse");
    const controller = new AbortController();
    const turn = createModelClient(harness, { fetch }).turn({
      system: "",
      items: [user],
      tools,
      signal: controller.signal,
      onText: () => controller.abort(),
    });
    await expect(turn).rejects.toThrow();
  });

  it("throws when the stream ends before a finish reason", async () => {
    const { fetch } = fakeFetch("chat-cut.sse");
    await expect(createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).rejects.toThrow(
      "The model's stream ended before the response did",
    );
  });

  it("logs nothing when the server sends data it can't parse (it may echo the key)", async () => {
    const body = `data: {not json sk-compat-test\n\n`;
    const fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof globalThis.fetch;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.OPENAI_LOG = "debug";
    try {
      await expect(
        createModelClient({ ...harness, apiKey: "sk-compat-test" }, { fetch }).turn({ system: "", items: [user], tools, ...collect() }),
      ).rejects.toThrow();
      expect(JSON.stringify([logged.mock.calls, warned.mock.calls])).not.toContain("sk-compat-test");
    } finally {
      delete process.env.OPENAI_LOG;
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("returns the provider's token counts", async () => {
    const { fetch } = fakeFetch("chat-end.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.usage).toEqual({ input: 25, output: 4, cacheRead: 16 });
  });
});
