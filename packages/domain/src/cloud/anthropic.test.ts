import { describe, expect, it, vi } from "vitest";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";
import { createModelClient } from "./clients.ts";
import { OMITTED_TEXT, type ChatItem, type ToolSpec } from "./model-client.ts";

const harness = { kind: "anthropic" as const, model: "claude-opus-5-5", systemPrompt: "", apiKey: "sk-ant-test", effort: "high" as const };
const tools: ToolSpec[] = [
  {
    name: "web_search",
    description: "Search the web",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
];
const user: ChatItem = { role: "user", text: "Find dispand" };

describe("anthropic client", () => {
  it("replays interrupted text before the next user message without inventing tool calls", async () => {
    const { fetch, sent } = fakeFetch("anthropic-end.sse");
    const items: ChatItem[] = [user, { role: "assistant", text: "Partial answer", toolCalls: [] }, { role: "user", text: "Continue differently" }];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect(sent[0]!.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Find dispand" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial answer" }] },
      { role: "user", content: [{ type: "text", text: "Continue differently" }] },
    ]);
  });

  it("sends text deltas to onText", async () => {
    const { fetch } = fakeFetch("anthropic-tool-use.sse");
    const c = collect();
    const turn = await createModelClient(harness, { fetch }).turn({ system: "Be brief.", items: [user], tools, ...c });
    expect(c.deltas).toEqual(["Let me ", "search."]);
    expect(turn.text).toBe("Let me search.");
  });

  it("parses a tool call with its id and args", async () => {
    const { fetch } = fakeFetch("anthropic-tool-use.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([{ id: "toolu_01", name: "web_search", args: { query: "dispand", limit: 3 } }]);
  });

  it("replays the assistant's raw content unchanged on the next turn", async () => {
    const { fetch, sent } = fakeFetch("anthropic-tool-use.sse", "anthropic-end.sse");
    const client = createModelClient(harness, { fetch });
    const first = await client.turn({ system: "", items: [user], tools, ...collect() });
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, raw: first.raw },
      { role: "tool", callId: "toolu_01", name: "web_search", result: "3 results", isError: false },
    ];
    const second = await client.turn({ system: "", items, tools, ...collect() });
    expect(second.stop).toBe("end");

    const messages = sent[1]!.body.messages as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({ role: "assistant", content: first.raw });
    // The thinking block goes back byte for byte, signature included.
    const thinking = '{"type":"thinking","thinking":"The user wants a search.","signature":"EqQBCkYIBxgCKkDu3sig+/=="}';
    expect(sent[1]!.text).toContain(thinking);
    expect(fixture("anthropic-tool-use.sse")).toContain('"thinking":"The user wants a search."');
    expect(messages[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "3 results", is_error: false }],
    });
  });

  it("once earlier messages are left out, asks the API to drop the thinking blocks that no longer hold", async () => {
    const { fetch, sent } = fakeFetch("anthropic-tool-use.sse", "anthropic-end.sse", "anthropic-end.sse");
    const client = createModelClient(harness, { fetch });
    const first = await client.turn({ system: "", items: [user], tools, ...collect() });
    const tail: ChatItem[] = [
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, raw: first.raw },
      { role: "tool", callId: "toolu_01", name: "web_search", result: "3 results", isError: false },
    ];
    await client.turn({ system: "", items: [user, { role: "user", text: OMITTED_TEXT, omission: true }, ...tail], tools, ...collect() });
    const trimmed = sent[1]!;
    expect(trimmed.headers.get("anthropic-beta")).toBe("thinking-binding-controls-2026-08-01");
    expect(trimmed.body.thinking).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    // The answer goes back as it is, thinking included, after the line saying what is left out.
    const messages = trimmed.body.messages as { role: string; content: unknown }[];
    expect(messages[0]!.content).toEqual([
      { type: "text", text: "Find dispand" },
      { type: "text", text: OMITTED_TEXT },
    ]);
    expect(messages[1]).toEqual({ role: "assistant", content: first.raw });
  });

  it("resumes a chat whose system prompt changed, asking the API to drop the thinking blocks written under the former one", async () => {
    const { fetch, sent } = fakeFetch("anthropic-tool-use.sse", "anthropic-end.sse");
    const client = createModelClient(harness, { fetch });
    const first = await client.turn({ system: "Memory: none yet.", items: [user], tools, ...collect() });
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, raw: first.raw },
      { role: "tool", callId: "toolu_01", name: "web_search", result: "3 results", isError: false },
      { role: "user", text: "And now?" },
    ];
    // Reopened after going idle: the system prompt now carries the memory the first turn wrote.
    await client.turn({ system: "Memory: tables made.", items, tools, ...collect() });
    const resumed = sent[1]!;
    expect(resumed.body.system).toEqual([{ type: "text", text: "Memory: tables made.", cache_control: { type: "ephemeral" } }]);
    expect(resumed.headers.get("anthropic-beta")).toBe("thinking-binding-controls-2026-08-01");
    expect(resumed.body.thinking).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    // The former answer still goes back unchanged, thinking block and signature included: the API decides whether it holds.
    expect((resumed.body.messages as { content: unknown }[])[1]).toEqual({ role: "assistant", content: first.raw });
    expect(resumed.text).toContain('"signature":"EqQBCkYIBxgCKkDu3sig+/=="');
  });

  it("never sends an empty assistant message: the user content around it shares one message", async () => {
    const { fetch, sent } = fakeFetch("anthropic-end.sse");
    const items: ChatItem[] = [
      user,
      { role: "assistant", text: "", toolCalls: [], raw: [] },
      { role: "user", text: "Hello?" },
      { role: "assistant", text: " \n", toolCalls: [] },
      { role: "user", text: "Still there?" },
    ];
    await createModelClient(harness, { fetch }).turn({ system: "", items, tools, ...collect() });
    expect(sent[0]!.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Find dispand" },
          { type: "text", text: "Hello?" },
          { type: "text", text: "Still there?" },
        ],
      },
    ]);
  });

  it("maps a refusal to stop refusal", async () => {
    const { fetch } = fakeFetch("anthropic-refusal.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("refusal");
  });

  it("turns invalid tool JSON into __invalid", async () => {
    const { fetch } = fakeFetch("anthropic-invalid-json.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    expect(turn.stop).toBe("max_tokens");
    expect(turn.toolCalls).toEqual([{ id: "toolu_02", name: "web_search", args: { __invalid: '{"query": "unfinish' } }]);
  });

  it("sends no temperature, tool_choice auto, strict tools, effort, and caches the tools, the system prompt and the conversation", async () => {
    const { fetch, sent } = fakeFetch("anthropic-end.sse");
    await createModelClient({ ...harness, temperature: 0.2 }, { fetch }).turn({ system: "Be brief.", items: [user], tools, ...collect() });
    const body = sent[0]!.body;
    expect(sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(body).not.toHaveProperty("temperature");
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 64000,
      stream: true,
      system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
      tool_choice: { type: "auto" },
      output_config: { effort: "high" },
      cache_control: { type: "ephemeral" },
      tools: [{ name: "web_search", description: "Search the web", input_schema: tools[0]!.inputSchema, strict: true, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Find dispand" }] }],
    });
  });

  it("uses the harness key and base URL, never the environment's", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-from-env";
    process.env.ANTHROPIC_BASE_URL = "https://env.example";
    try {
      const { fetch, sent } = fakeFetch("anthropic-end.sse");
      await createModelClient({ ...harness, baseUrl: "https://proxy.example/anthropic" }, { fetch }).turn({
        system: "",
        items: [user],
        tools: [],
        ...collect(),
      });
      expect(sent[0]!.url).toBe("https://proxy.example/anthropic/v1/messages");
      expect(JSON.stringify([...sent[0]!.headers])).toContain("sk-ant-test");
      expect(JSON.stringify([...sent[0]!.headers])).not.toContain("sk-ant-from-env");
      expect(sent[0]!.body).not.toHaveProperty("tools");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_BASE_URL;
    }
  });

  it("leaves strict off for a schema strict mode refuses", async () => {
    const { fetch, sent } = fakeFetch("anthropic-end.sse");
    const loose = {
      name: "fetch",
      description: "Fetch a URL",
      inputSchema: { type: "object", properties: { url: { type: "string" }, max: { type: "number" } }, required: ["url"] },
    };
    await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools: [...tools, loose], ...collect() });
    const sentTools = sent[0]!.body.tools as Record<string, unknown>[];
    expect(sentTools[0]).toHaveProperty("strict", true);
    expect(sentTools[1]).not.toHaveProperty("strict");
    // Only the last tool marks the end of the tools: a breakpoint each would pass the API's four.
    expect(sentTools[0]).not.toHaveProperty("cache_control");
    expect(sentTools[1]).toHaveProperty("cache_control", { type: "ephemeral" });
  });

  it("throws instead of returning tool calls when the turn is cancelled", async () => {
    const { fetch } = fakeFetch("anthropic-tool-use.sse");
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

  it("logs nothing when the provider sends data it can't parse (it may echo the key)", async () => {
    const body = `event: content_block_delta\ndata: {not json sk-ant-test\n\n`;
    const fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof globalThis.fetch;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The environment can turn the SDK's console logging on: the harness's client stays silent.
    process.env.ANTHROPIC_LOG = "debug";
    try {
      await expect(createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() })).rejects.toThrow();
      expect(JSON.stringify([logged.mock.calls, warned.mock.calls])).not.toContain("sk-ant-test");
    } finally {
      delete process.env.ANTHROPIC_LOG;
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("returns the provider's token counts", async () => {
    const { fetch } = fakeFetch("anthropic-end.sse");
    const turn = await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect() });
    // Input counts the cached tokens too; those read from and written to the cache come apart.
    expect(turn.usage).toEqual({ input: 55, output: 3, cacheRead: 20, cacheWrite: 5, cacheWrite1h: 0 });
  });

  it("tells its counts as they stream, so a call cut after them is still counted", async () => {
    const { fetch } = fakeFetch("anthropic-end.sse");
    const told: unknown[] = [];
    await createModelClient(harness, { fetch }).turn({ system: "", items: [user], tools, ...collect(), onUsage: (u) => told.push(u) });
    expect(told[0]).toMatchObject({ input: 55, cacheRead: 20, cacheWrite: 5 });
    expect(told.at(-1)).toEqual({ input: 55, output: 3, cacheRead: 20, cacheWrite: 5, cacheWrite1h: 0 });
  });
});
