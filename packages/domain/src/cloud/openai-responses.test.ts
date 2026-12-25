import { describe, expect, it } from "vitest";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";
import { createModelClient } from "./clients.ts";
import type { ChatItem, ToolSpec } from "./model-client.ts";
import { outputCap } from "./models.ts";

const uncapped = { kind: "openai" as const, model: "gpt-5.6", systemPrompt: "", apiKey: "sk-test", effort: "low" as const };
const harness = { ...uncapped, maxTokens: 8000 };
const tools: ToolSpec[] = [
  {
    name: "web_search",
    description: "Search the web",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
];
const user: ChatItem = { role: "user", text: "Find dispand" };

describe("openai responses client", () => {
  it("always sends a cap, the harness's or the answer room its context leaves, but none of its own to an endpoint that doesn't charge", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse", "responses-end.sse", "responses-end.sse");
    for (const h of [uncapped, { ...uncapped, free: true as const }, { ...harness, free: true as const }])
      await createModelClient(h, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((x) => x.body.max_output_tokens)).toEqual([outputCap(uncapped), undefined, 8000]);
  });

  it("asks again without a default cap the server refuses, and no more for that model; a harness's own cap is never dropped", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("max_output_tokens" in body)
        return new Response(JSON.stringify({ error: { message: "max_output_tokens is above this model's maximum.", type: "invalid_request_error" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      return new Response(fixture("responses-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const gateway = { ...uncapped, baseUrl: "https://gateway.test/v1" };
    expect((await createModelClient(gateway, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe("end");
    await createModelClient(gateway, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => "max_output_tokens" in b)).toEqual([true, false, false]);
    sent.length = 0;
    await expect(createModelClient({ ...gateway, maxTokens: 16000 }, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).rejects.toThrow();
    expect(sent.map((b) => b.max_output_tokens)).toEqual([16000]);
  });

  it("asks a call once more without a default cap that doesn't fit the model's context, for that call only", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if ("max_output_tokens" in body)
        return new Response(JSON.stringify({ error: { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      return new Response(fixture("responses-end.sse"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const small = { ...uncapped, baseUrl: "https://small-context.test/v1" };
    expect((await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).stop).toBe("end");
    await createModelClient(small, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(sent.map((b) => "max_output_tokens" in b)).toEqual([true, false, true, false]);
  });

  it("never sends an empty assistant message", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse");
    const items: ChatItem[] = [user, { role: "assistant", text: "", toolCalls: [] }, { role: "user", text: "Hello?" }];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect(sent[0]!.body.input).toEqual([
      { role: "user", content: "Find dispand" },
      { role: "user", content: "Hello?" },
    ]);
  });

  it("replays interrupted text before the next user message without inventing tool calls", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse");
    const items: ChatItem[] = [user, { role: "assistant", text: "Partial answer", toolCalls: [] }, { role: "user", text: "Continue differently" }];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect(sent[0]!.body.input).toEqual([
      { role: "user", content: "Find dispand" },
      { role: "assistant", content: "Partial answer" },
      { role: "user", content: "Continue differently" },
    ]);
  });

  it("sends text deltas to onText", async () => {
    const { fetch } = fakeFetch("responses-tool-use.sse");
    const c = collect();
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...c });
    expect(c.deltas).toEqual(["Let me ", "search."]);
    expect(turn.text).toBe("Let me search.");
  });

  it("parses a tool call with its id and args", async () => {
    const { fetch } = fakeFetch("responses-tool-use.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([{ id: "call_01", name: "web_search", args: { query: "dispand", limit: 3 } }]);
  });

  it("replays the output items unchanged on the next turn", async () => {
    const { fetch, sent } = fakeFetch("responses-tool-use.sse", "responses-end.sse");
    const client = createModelClient(harness, { fetch });
    const first = await client.turn({ system: "", items: [user], tools, ...collect() });
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, raw: first.raw },
      { role: "tool", callId: "call_01", name: "web_search", result: "3 results", isError: false },
    ];
    const second = await client.turn({ system: "", items, tools, ...collect() });
    expect(second.stop).toBe("end");
    expect(second.text).toBe("Done.");

    const input = sent[1]!.body.input as unknown[];
    expect(input).toEqual([
      { role: "user", content: "Find dispand" },
      ...(first.raw as unknown[]),
      { type: "function_call_output", call_id: "call_01", output: "3 results" },
    ]);
    expect(sent[1]!.text).toContain('{"type":"reasoning","id":"rs_01","summary":[],"encrypted_content":"gAAAAABencrypted=="}');
  });

  it("replays a call whose arguments aren't JSON with none, for servers that read them", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse");
    const call = { type: "function_call", id: "fc_1", call_id: "a", name: "web_search", arguments: '{"query":"unfinish' };
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: "", toolCalls: [], raw: [call] },
      { role: "tool", callId: "a", name: "web_search", result: "Not JSON", isError: true },
    ];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect((sent[0]!.body.input as object[])[1]).toEqual({ ...call, arguments: "{}" });
  });

  it("maps a refusal to stop refusal", async () => {
    const { fetch } = fakeFetch("responses-refusal.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("refusal");
  });

  it("turns invalid tool JSON into __invalid", async () => {
    const { fetch } = fakeFetch("responses-invalid-json.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("max_tokens");
    expect(turn.toolCalls).toEqual([{ id: "call_04", name: "web_search", args: { __invalid: '{"query":"unfinish' } }]);
  });

  it("sends instructions, strict tools, store false and effort", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse");
    await createModelClient({ ...harness, temperature: 0.3 }, { fetch }).turn({ system: "Be brief.", items: [user], tools, ...collect() });
    const body = sent[0]!.body;
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(body).not.toHaveProperty("temperature");
    expect(body).toMatchObject({
      model: "gpt-5.6",
      instructions: "Be brief.",
      store: false,
      stream: true,
      max_output_tokens: 8000,
      reasoning: { effort: "low" },
      tools: [{ type: "function", name: "web_search", description: "Search the web", parameters: tools[0]!.inputSchema, strict: true }],
    });
  });

  it("uses the harness key, never the environment's", async () => {
    process.env.OPENAI_API_KEY = "sk-from-env";
    process.env.OPENAI_BASE_URL = "https://env.example/v1";
    try {
      const { fetch, sent } = fakeFetch("responses-end.sse");
      await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools: [], ...collect() });
      expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
      expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-test");
      expect(sent[0]!.body).not.toHaveProperty("tools");
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
    }
  });

  it("leaves strict off for a schema strict mode refuses", async () => {
    const { fetch, sent } = fakeFetch("responses-end.sse");
    const loose = { name: "fetch", description: "Fetch a URL", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } };
    await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools: [...tools, loose], ...collect() });
    const sentTools = sent[0]!.body.tools as Record<string, unknown>[];
    expect(sentTools.map((t) => t.strict)).toEqual([true, false]);
  });

  it("throws instead of returning tool calls when the turn is cancelled", async () => {
    const { fetch } = fakeFetch("responses-tool-use.sse");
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

  it("returns the provider's token counts", async () => {
    const { fetch } = fakeFetch("responses-end.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.usage).toEqual({ input: 40, output: 6, cacheRead: 32 });
  });
});
