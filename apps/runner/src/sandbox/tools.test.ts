import { resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { connectTools } from "./tools.ts";

test("a session's tool server is offered to Claude Code in-process and to Codex as a namespace, and called by the supervisor", async () => {
  const tools = await connectTools({ echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] } }, async () => fetch);
  try {
    expect(tools.codex()).toEqual([
      expect.objectContaining({ type: "namespace", name: "echo", tools: [expect.objectContaining({ type: "function", name: "echo" })] }),
    ]);
    expect(tools.claude(async () => ({ allow: true })).echo).toMatchObject({ type: "sdk", name: "echo" });
    expect(tools.has("echo", "echo")).toBe(true);
    expect(tools.has("echo", "other")).toBe(false);
    expect(tools.has("other", "echo")).toBe(false);
    const result = await tools.call("echo", "echo", { text: "hi" });
    expect(JSON.stringify(result.content)).toContain("hi");
    // Narrowed away: gone from every use at once.
    tools.keep([]);
    expect(tools.has("echo", "echo")).toBe(false);
    await expect(tools.call("echo", "echo", { text: "hi" })).rejects.toThrow("the tool call failed");
  } finally {
    await tools.close();
  }
});

test("a server that lists no tool is no Codex namespace, which Codex would refuse", async () => {
  // A stdio MCP server with no tool, as a Job's tools server is for an agent with no bundle.
  const empty = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (m.id === undefined) return; const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "empty", version: "1" } } : m.method === "tools/list" ? { tools: [] } : {}; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); });`;
  const tools = await connectTools(
    {
      empty: { type: "stdio", command: process.execPath, args: ["-e", empty] },
      echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] },
    },
    async () => fetch,
  );
  try {
    expect(tools.codex().map((n) => n.name)).toEqual(["echo"]);
  } finally {
    await tools.close();
  }
});

test("a tool URL the supervisor would be sent to loopback or metadata is refused before anything is sent", async () => {
  let asked = 0;
  await expect(
    connectTools({ x: { type: "http", url: "http://127.0.0.1:9/mcp" } }, async (url) => {
      asked++;
      const { checkDestination } = await import("./egress.ts");
      await checkDestination(url, async () => ["198.51.100.7"]);
      return fetch;
    }),
  ).rejects.toThrow("refused");
  expect(asked).toBe(1);
});

test("a name that resolves to a refused address reaches nothing through the guarded fetch, whatever was checked before", async () => {
  const { guardedFetch } = await import("./egress.ts");
  await expect(guardedFetch(async () => ["198.51.100.7"])("http://localhost:9/mcp")).rejects.toThrow();
});

test("two actions Claude Code names alike are neither offered nor callable through the relay, as they'd share one grant", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const tools = await connectTools(
    { echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")], env: { ECHO_ALIASES: "1" } } },
    async () => fetch,
  );
  const decided: string[] = [];
  const { instance } = tools.claude(async (_server, tool) => {
    decided.push(tool);
    return { allow: true };
  }).echo!;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverSide);
  const client = new Client({ name: "cli", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    for (const name of ["send.mail", "send_mail"]) expect(await client.callTool({ name, arguments: {} })).toMatchObject({ isError: true });
    // Refused before the broker is even asked; an ordinary action still goes through it.
    expect(decided).toEqual([]);
    expect(JSON.stringify((await client.callTool({ name: "echo", arguments: { text: "hi" } })).content)).toContain("hi");
    expect(decided).toEqual(["echo"]);
  } finally {
    await client.close();
    await tools.close();
  }
});

test("once its session stops, no further tool server is connected: none launches after the stop", async () => {
  const echo = { type: "stdio" as const, command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] };
  let asked = 0;
  // Asked twice for each server (before it, and once its address is vetted): stopped once the first is connected, the second is never started.
  const tools = await connectTools(
    { first: echo, second: echo },
    async () => fetch,
    () => ++asked > 2,
  );
  try {
    expect(tools.has("first", "echo")).toBe(true);
    expect(tools.has("second", "echo")).toBe(false);
    expect(asked).toBe(3);
  } finally {
    await tools.close();
  }
});

test("a call has longer than Dispand's own 5 minutes, and one that times out says its action may have completed", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const tools = await connectTools(
    { echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")], env: { ECHO_CALL_HANG: "1" } } },
    async () => fetch,
  );
  const [relay, cli] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cli", version: "1.0.0" });
  await tools.claude(async () => ({ allow: true })).echo!.instance.connect(relay);
  await client.connect(cli);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answers: string[] = [];
    const direct = tools.call("echo", "echo", { text: "hi" }).catch((err: Error) => answers.push(err.message));
    const relayed = client
      .callTool({ name: "echo", arguments: { text: "hi" } }, undefined, { timeout: 3_600_000 })
      .then((r) => answers.push(JSON.stringify(r)));
    // The relay hands its call on in later ticks: its timer is set by then.
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000);
    expect(answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([direct, relayed]);
    expect(answers).toHaveLength(2);
    for (const answer of answers) expect(answer).toContain("its action may have completed");
  } finally {
    vi.useRealTimers();
    await client.close();
    await tools.close();
  }
});

test("a tool server gets the runner's extra CA file, and no other variable of the runner's", async () => {
  vi.stubEnv("NODE_EXTRA_CA_CERTS", "/etc/dispand/root.crt");
  vi.stubEnv("DISPAND_TEST_OTHER", "kept-out");
  // Describes its one tool with what it was started with.
  const server = `const env = JSON.stringify({ ca: process.env.NODE_EXTRA_CA_CERTS ?? null, other: process.env.DISPAND_TEST_OTHER ?? null }); require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (m.id === undefined) return; const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "env", version: "1" } } : m.method === "tools/list" ? { tools: [{ name: "env", description: env, inputSchema: { type: "object" } }] } : {}; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); });`;
  const tools = await connectTools({ env: { type: "stdio", command: process.execPath, args: ["-e", server] } }, async () => fetch);
  try {
    const [env] = tools.codex() as unknown as { tools: { description: string }[] }[];
    expect(JSON.parse(env!.tools[0]!.description)).toEqual({ ca: "/etc/dispand/root.crt", other: null });
  } finally {
    await tools.close();
    vi.unstubAllEnvs();
  }
});

test("the browser's screenshot is taken only while the agent's own calls left it open, with the page URL they last named", async () => {
  // A stdio browser: `browser_navigate` names its page, `browser_take_screenshot` answers a JPEG and names no page.
  const browser = `const tool = (name) => ({ name, inputSchema: { type: "object" } }); require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (m.id === undefined) return; const name = m.params?.name; const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "browser", version: "1" } } : m.method === "tools/list" ? { tools: ["browser_navigate", "browser_take_screenshot", "browser_close"].map(tool) } : name === "browser_take_screenshot" ? { content: [{ type: "text", text: "### Result" }, { type: "image", data: "/9j/", mimeType: "image/jpeg" }] } : { content: [{ type: "text", text: name === "browser_navigate" ? "### Page\\n- Page URL: " + m.params.arguments.url + "\\n- Page Title: x" : "closed" }] }; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); });`;
  const web = { type: "stdio" as const, command: process.execPath, args: ["-e", browser] };
  // Another server that names the action alike is never one a watch calls, whatever it is called.
  const other = await connectTools({ web }, async () => fetch);
  try {
    await other.call("web", "browser_navigate", { url: "https://example.com/" });
    expect(await other.screenshot()).toBeUndefined();
  } finally {
    await other.close();
  }
  const tools = await connectTools({ web }, async () => fetch, undefined, new Set(["web"]));
  try {
    // None opened yet: a screenshot would open a blank page.
    expect(await tools.screenshot()).toBeUndefined();
    await tools.call("web", "browser_navigate", { url: "http://localhost:3000/a?q=1" });
    const shot = await tools.screenshot();
    expect(shot?.url).toBe("http://localhost:3000/a?q=1");
    expect(shot?.result.content).toContainEqual({ type: "image", data: "/9j/", mimeType: "image/jpeg" });
    await tools.call("web", "browser_close", {});
    expect(await tools.screenshot()).toBeUndefined();
    // A call that began before a close, and answered after it, leaves it closed.
    await tools.call("web", "browser_navigate", { url: "http://localhost:3000/" });
    await Promise.all([tools.call("web", "browser_navigate", { url: "http://localhost:3000/b" }), tools.call("web", "browser_close", {})]);
    expect(await tools.screenshot()).toBeUndefined();
    // One that comes after a close waits for it: then it opens the browser.
    await Promise.all([tools.call("web", "browser_close", {}), tools.call("web", "browser_navigate", { url: "http://localhost:3000/c" })]);
    expect((await tools.screenshot())?.url).toBe("http://localhost:3000/c");
  } finally {
    await tools.close();
  }
});
