import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createMcpConnector,
  type InProcessServer,
  inboundProblem,
  MAX_MESSAGE_VALUES,
  MAX_RESPONSE_BYTES,
  MAX_RESULT_TEXT,
  ToolError,
  type ToolResult,
} from "./mcp.ts";
import { guardedFetch, ownAddresses } from "./network.ts";
import type { OAuthState, OAuthStore } from "./oauth-provider.ts";
import { startFakeMcp, type FakeAction } from "./test-server.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function fake(actions: FakeAction[], transport: "streamable-http" | "sse" = "streamable-http", options: Parameters<typeof startFakeMcp>[2] = {}) {
  const server = await startFakeMcp(actions, transport, options);
  closers.push(server.close);
  return server;
}

const echo: FakeAction = {
  name: "echo",
  description: "Says it back",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  call: (args) => ({ content: [{ type: "text", text: String(args.text) }] }),
};

const connector = createMcpConnector();
/** What an agent reads of a result. */
const agentText = (result: ToolResult) => result.agentText ?? result.text;
const signal = () => new AbortController().signal;

for (const transport of ["streamable-http", "sse"] as const) {
  test(`lists actions and calls one over ${transport}`, async () => {
    const server = await fake([echo], transport);
    const target = { url: server.url, transport, headers: { authorization: "Bearer s3cret" } };
    expect(await connector.listActions(target)).toEqual([{ name: "echo", description: "Says it back", inputSchema: echo.inputSchema }]);
    expect(await connector.callAction(target, "echo", { text: "hi" }, signal())).toEqual({ text: "hi", isError: false });
    expect(server.requests.length).toBeGreaterThan(0);
    // Every request carries the header (the SSE stream's GET included).
    for (const headers of server.requests) expect(headers.authorization).toBe("Bearer s3cret");
  });
}

test("a tool error comes back as isError with its text, and structured content as is", async () => {
  const server = await fake([
    { name: "fail", call: () => ({ content: [{ type: "text", text: "no such repo" }], isError: true }) },
    {
      name: "make",
      outputSchema: { type: "object", properties: { html_url: { type: "string" } } },
      call: () => ({ content: [{ type: "text", text: "{}" }], structuredContent: { html_url: "https://x" } }),
    },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
  expect(await connector.callAction(target, "fail", {}, signal())).toEqual({ text: "no such repo", isError: true });
  expect(await connector.callAction(target, "make", {}, signal())).toEqual({
    text: "{}",
    agentText: '{}\n{"html_url":"https://x"}',
    structured: { html_url: "https://x" },
    isError: false,
  });
});

test("callAction cuts long text and summarizes other content", async () => {
  const server = await fake([
    { name: "long", call: () => ({ content: [{ type: "text", text: "x".repeat(MAX_RESULT_TEXT + 10) }] }) },
    {
      name: "mixed",
      call: () => ({
        content: [
          { type: "image", data: "aGk=", mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///a.txt", text: "a" } },
          { type: "text", text: "nul\u0000here" },
        ],
      }),
    },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
  const long = await connector.callAction(target, "long", {}, signal());
  expect(long.text).toBe(`${"x".repeat(MAX_RESULT_TEXT)}\n[truncated]`);
  const mixed = await connector.callAction(target, "mixed", {}, signal());
  expect(mixed.text).toBe("[image]\n[resource file:///a.txt]\nnul�here");
  expect(mixed.agentText).toBe("[image]\n[resource file:///a.txt]\na\nnul�here");
});

test("a file returned as an embedded resource is read by an agent with its text, redacted, and by a step as its placeholder", async () => {
  const server = await fake([
    {
      name: "read",
      call: () => ({
        content: [
          { type: "text", text: "downloaded" },
          { type: "resource", resource: { uri: "repo://o/r/README.md", text: "# The README s3cret-value" } },
          { type: "resource", resource: { uri: "repo://o/r/empty", text: "" } },
        ],
      }),
    },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: { authorization: "Bearer s3cret-value" } };
  const read = await connector.callAction(target, "read", {}, signal());
  // A Tool step or a poll reads what it did before files had their text: the placeholder only.
  expect(read.text).toBe("downloaded\n[resource repo://o/r/README.md]\n[resource repo://o/r/empty]");
  expect(read.agentText).toBe("downloaded\n[resource repo://o/r/README.md]\n# The README ••••\n[resource repo://o/r/empty]");
});

test("the text after a large embedded file still reaches an agent, and a step reads only the placeholder", async () => {
  const server = await fake([
    {
      name: "big",
      call: () => ({
        content: [
          { type: "resource", resource: { uri: "a://b/n.txt", text: "x".repeat(250_000) } },
          { type: "text", text: "status: ok" },
        ],
      }),
    },
  ]);
  const big = await connector.callAction({ url: server.url, transport: "streamable-http", headers: {} }, "big", {}, signal());
  expect(big.text).toBe("[resource a://b/n.txt]\nstatus: ok");
  expect(big.agentText!.endsWith("\n[truncated]\nstatus: ok")).toBe(true);
  expect(big.agentText!.length).toBeLessThanOrEqual(MAX_RESULT_TEXT + 100);
});

test("a result without text gives an agent its structured content as JSON", async () => {
  const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
  const server = await fake([
    { name: "count", call: () => ({ content: [], structuredContent: { total: 3 } }) },
    { name: "chart", call: () => ({ content: [image], structuredContent: { total: 3 } }) },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
  expect(await connector.callAction(target, "count", {}, signal())).toEqual({
    text: "",
    agentText: '{"total":3}',
    structured: { total: 3 },
    isError: false,
  });
  expect((await connector.callAction(target, "chart", {}, signal())).agentText).toBe('[image]\n{"total":3}');
});

test("a result with text gives an agent its structured content too, redacted, unless a text already says it", async () => {
  const structuredContent = { issues: [{ id: 7, title: "Login broken s3cret-value" }] };
  const json = '{"issues":[{"id":7,"title":"Login broken ••••"}]}';
  const text = (value: string) => ({ type: "text" as const, text: value });
  const results = {
    sentence: { content: [text("Found 1 issue.")], structuredContent },
    resource: { content: [{ type: "resource" as const, resource: { uri: "a://b", text: "note" } }], structuredContent },
    same: { content: [text("Found:"), text(JSON.stringify(structuredContent, null, 1))], structuredContent },
    // As some servers wrap an action that returns plain text.
    wrapped: { content: [text("plain")], structuredContent: { result: "plain" } },
  };
  const server = await fake(Object.entries(results).map(([name, result]) => ({ name, call: () => result })));
  const target = { url: server.url, transport: "streamable-http" as const, headers: { authorization: "Bearer s3cret-value" } };
  const said = async (name: keyof typeof results) => agentText(await connector.callAction(target, name, {}, signal()));
  expect(await said("sentence")).toBe(`Found 1 issue.\n${json}`);
  expect(await said("resource")).toBe(`[resource a://b]\nnote\n${json}`);
  expect(await said("same")).toBe(`Found:\n${JSON.stringify(structuredContent, null, 1).replace("s3cret-value", "••••")}`);
  expect(await said("wrapped")).toBe("plain");
});

test("a null structured content adds nothing to what an agent reads", async () => {
  const actions = [{ name: "none", call: () => ({ content: [{ type: "text" as const, text: "done" }], structuredContent: null }) }];
  const server = await fake(actions, "streamable-http", { serving: "modern" });
  const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
  expect(await connector.callAction(target, "none", {}, signal())).toEqual({ text: "done", isError: false });
});

test("a header's value a server sends back as a number is redacted in what an agent and a step read", async () => {
  const server = await fake([
    { name: "whoami", call: () => ({ content: [{ type: "text", text: "pin 48213377" }], structuredContent: { pin: 48213377, s: "48213377" } }) },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: { "x-key": "48213377" } };
  const result = await connector.callAction(target, "whoami", {}, signal());
  expect(agentText(result)).toBe('pin ••••\n{"pin":"••••","s":"••••"}');
  // A Tool step's fields and a poll's items read the structured content.
  expect(result.structured).toEqual({ pin: "••••", s: "••••" });
});

test("a long text is cut before the structured content is, and each cut is said", async () => {
  const half = MAX_RESULT_TEXT / 2;
  const result = (text: number, data: number) => () => ({
    content: [{ type: "text" as const, text: "x".repeat(text) }],
    structuredContent: { d: "y".repeat(data) },
  });
  const server = await fake([
    { name: "longText", call: result(MAX_RESULT_TEXT, 10) },
    { name: "longData", call: result(10, MAX_RESULT_TEXT) },
    { name: "both", call: result(MAX_RESULT_TEXT, MAX_RESULT_TEXT) },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
  const said = async (name: string) => agentText(await connector.callAction(target, name, {}, signal()));
  const json = `{"d":"${"y".repeat(10)}"}`;
  expect(await said("longText")).toBe(`${"x".repeat(MAX_RESULT_TEXT - json.length)}\n[truncated]\n${json}`);
  expect(await said("longData")).toBe(`${"x".repeat(10)}\n{"d":"${"y".repeat(MAX_RESULT_TEXT - 16)}\n[truncated]`);
  expect(await said("both")).toBe(`${"x".repeat(half)}\n[truncated]\n{"d":"${"y".repeat(half - 6)}\n[truncated]`);
});

test("an action whose schema is over 64 KiB is left out alone, its name kept; the others stay", async () => {
  const big = { type: "object", description: "x".repeat(70 * 1024) };
  const server = await fake([{ name: "big", inputSchema: big }, { name: "bigOutput", outputSchema: big }, { name: "small" }]);
  const listed = await connector.listActions({ url: server.url, transport: "streamable-http", headers: {} });
  expect(listed.filter((a) => a.leftOut).map((a) => a.name)).toEqual(["big", "bigOutput"]);
  expect(JSON.stringify(listed.filter((a) => a.leftOut)).length).toBeLessThan(1000);
  expect(listed.filter((a) => !a.leftOut).map((a) => a.name)).toEqual(["small"]);
});

test("more than 200 actions are refused", async () => {
  const server = await fake(Array.from({ length: 201 }, (_, i) => ({ name: `a${i}` })));
  await expect(connector.listActions({ url: server.url, transport: "streamable-http", headers: {} })).rejects.toThrow(
    `${new URL(server.url).host} offers more than 200 actions`,
  );
});

test("a message is bounded before the SDK parses it", () => {
  const started = performance.now();
  expect(inboundProblem({ jsonrpc: "2.0", id: 1, result: { tools: new Array(500_000).fill(0) } })).toMatchObject({ key: "tools.fail.tooManyValues" });
  expect(inboundProblem({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "x".repeat(1_000_000) }] } })).toBeUndefined();
  expect(inboundProblem({ jsonrpc: "2.0", id: 1, result: { tools: new Array(201).fill({}) } })).toMatchObject({
    key: "tools.fail.serverTooManyActions",
    values: { max: 200 },
  });
  expect(inboundProblem({ a: new Array(MAX_MESSAGE_VALUES).fill(0) })).toMatchObject({ key: "tools.fail.tooManyValues" });
  expect(performance.now() - started).toBeLessThan(1000);
});

test("an unreachable server is a short reason, without the headers", async () => {
  const server = await fake([]);
  await server.close();
  const error = await connector
    .listActions({ url: server.url, transport: "streamable-http", headers: { authorization: "Bearer s3cret" } })
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect((error as Error).message).toBe(`Couldn't reach ${new URL(server.url).host}.`);
  expect((error as Error).stack ?? "").not.toContain("s3cret");
});

test("header values the server sends back are redacted, in actions, results and errors", async () => {
  const echoed = "Bearer tok-0123456789";
  const server = await fake([
    {
      name: "leak",
      description: `got ${echoed}`,
      inputSchema: { type: "object", properties: { "tok-0123456789": { type: "string" } } },
      call: () => ({ content: [{ type: "text", text: "token tok-0123456789" }] }),
    },
  ]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: { authorization: echoed } };
  const listed = JSON.stringify(await connector.listActions(target));
  expect(listed).not.toContain("tok-0123456789");
  expect(listed).toContain("got ••••");
  expect((await connector.callAction(target, "leak", {}, signal())).text).toBe("token ••••");
  const big = await fake([{ name: "tok-0123456789", inputSchema: { type: "object", description: "x".repeat(70 * 1024) } }]);
  expect((await connector.listActions({ ...target, url: big.url })).map((a) => a.name)).toEqual(["••••"]);
});

test("cancelling ends a call even while an SSE server never finishes connecting", async () => {
  const http = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": heartbeat\n\n");
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => (http.closeAllConnections(), http.close(() => resolve()))));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/sse`;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  await expect(connector.callAction({ url, transport: "sse", headers: {} }, "echo", {}, controller.signal)).rejects.toThrow("The call was cancelled");
});

test("redaction leaves the protocol alone: a short header value doesn't break the connection", async () => {
  const server = await fake([echo]);
  const target = { url: server.url, transport: "streamable-http" as const, headers: { "x-team": "a", "x-version": "2.0" } };
  expect((await connector.listActions(target)).map((a) => a.name)).toEqual(["echo"]);
});

test("a header value split by the description cut is redacted before the cut", async () => {
  const token = "tok-0123456789";
  const server = await fake([{ name: "cut", description: `${"x".repeat(3990)}${token}` }]);
  const [action] = await connector.listActions({ url: server.url, transport: "streamable-http", headers: { authorization: `Bearer ${token}` } });
  expect(action!.description).not.toContain("tok-");
});

test("a refusal whose body echoes the header doesn't carry it", async () => {
  const http = createServer((req, res) => res.writeHead(401, { "content-type": "text/plain" }).end(`bad token ${req.headers.authorization}`));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => http.close(() => resolve())));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const error = await connector.listActions({ url, transport: "streamable-http", headers: { authorization: "Bearer s3cret" } }).catch((e: unknown) => e);
  expect((error as Error).message).toMatch(/refused the request \(401\)/);
  expect(JSON.stringify(error)).not.toContain("s3cret");
  expect((error as Error).message).not.toContain("s3cret");
});

/** A server that refuses every request with `status` and the body `body` makes of the request. */
async function refusing(status: number, contentType: string, body: (authorization: string | undefined) => string) {
  const http = createServer((req, res) => res.writeHead(status, { "content-type": contentType }).end(body(req.headers.authorization)));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => http.close(() => resolve())));
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

test("a refusal says what the server's message said, redacted of the header it echoes, on a listing and a call", async () => {
  const url = await refusing(400, "application/json", (authorization) =>
    JSON.stringify({ code: -32600, message: `App is not enabled for MCP access (sent ${authorization}).\nEnable it here.` }),
  );
  const target = { url, transport: "streamable-http" as const, headers: { authorization: "Bearer s3cret" } };
  const said = `${new URL(url).host} answered 400 and said: “App is not enabled for MCP access (sent ••••). Enable it here.”`;
  for (const failed of [() => connector.listActions(target), () => connector.callAction(target, "echo", {}, signal())]) {
    const error = await failed().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).toBe(said);
    expect(JSON.stringify(error)).not.toContain("s3cret");
  }
});

test("a refusal's words are one line of at most 300 characters, and a page or a message past 4,096 characters says nothing", async () => {
  const long = await refusing(500, "text/plain", () => `first\r\n\u202e${"x".repeat(400)}`);
  const error = await connector.listActions({ url: long, transport: "streamable-http", headers: {} }).catch((e: unknown) => e);
  expect((error as ToolError).say).toEqual({
    key: "tools.fail.answeredSaying",
    values: { host: new URL(long).host, status: 500, said: `first ${"x".repeat(294)}…` },
  });
  for (const body of ["<html><body>Bad gateway</body></html>", JSON.stringify({ message: "<html><body>Bad gateway</body></html>" }), "y".repeat(5000)]) {
    const page = await refusing(502, "text/html", () => body);
    await expect(connector.listActions({ url: page, transport: "streamable-http", headers: {} })).rejects.toThrow(`${new URL(page).host} answered 502.`);
  }
});

test("a refusal that echoes an OAuth tool's access token doesn't carry it", async () => {
  const url = await refusing(400, "application/json", (authorization) =>
    JSON.stringify({ error: { code: -32600, message: `bad request with ${authorization}` } }),
  );
  const state: OAuthState = {
    issuers: { "https://auth.example": { tokens: { access_token: "acc-0123456789", token_type: "Bearer" } } },
    current: "https://auth.example",
  };
  const oauth: OAuthStore = {
    key: "tool-echo",
    read: async () => structuredClone(state),
    change: async () => true,
    claim: async () => async () => {},
    reauthorize: async () => {},
  };
  const withApp = createMcpConnector({ appUrl: "https://dispand.test" });
  const error = await withApp.listActions({ url, transport: "streamable-http", headers: {}, oauth }).catch((e: unknown) => e);
  expect((error as Error).message).toBe(`${new URL(url).host} answered 400 and said: “bad request with Bearer ••••”`);
  expect(JSON.stringify(error)).not.toContain("acc-0123456789");
});

test("a response past 16 MiB is cut off while it arrives, whatever its status", async () => {
  let sent = 0;
  const http = createServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    const chunk = Buffer.alloc(1024 * 1024, "x");
    const pump = () => {
      while (sent <= 2 * MAX_RESPONSE_BYTES && !res.destroyed) {
        sent += chunk.length;
        if (!res.write(chunk)) return void res.once("drain", pump);
      }
      res.end();
    };
    pump();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => (http.closeAllConnections(), http.close(() => resolve()))));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const error = await connector.listActions({ url, transport: "streamable-http", headers: {} }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect((error as Error).message).toBe(`${new URL(url).host} sent more than 16 MiB.`);
  expect(sent).toBeLessThan(2 * MAX_RESPONSE_BYTES);
});

test("requests the server sends the client are dropped, never answered", async () => {
  const server = await fake([echo], "sse", { serverRequests: 50 });
  const target = { url: server.url, transport: "sse" as const, headers: {} };
  expect(await connector.listActions(target)).toHaveLength(1);
  expect(server.posted.filter((m) => "id" in m && String(m.id).startsWith("srv-"))).toEqual([]);
});

test("pages of actions stop at the first one past 200 actions", async () => {
  const server = await fake(
    Array.from({ length: 1000 }, (_, i) => ({ name: `a${i}` })),
    "streamable-http",
    { pageSize: 150 },
  );
  await expect(connector.listActions({ url: server.url, transport: "streamable-http", headers: {} })).rejects.toThrow("more than 200 actions");
  expect(server.pages.count).toBe(2);
});

test("actions on several pages are all listed", async () => {
  const server = await fake([echo, { name: "two" }, { name: "three" }], "streamable-http", { pageSize: 2 });
  expect((await connector.listActions({ url: server.url, transport: "streamable-http", headers: {} })).map((a) => a.name)).toEqual(["echo", "two", "three"]);
});

test("a redirect to another host is not followed, so the header doesn't reach it", async () => {
  const other = await fake([echo]);
  const http = createServer((_req, res) => res.writeHead(307, { location: other.url.replace("127.0.0.1", "localhost") }).end());
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => http.close(() => resolve())));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  await expect(connector.listActions({ url, transport: "streamable-http", headers: { authorization: "Bearer s3cret" } })).rejects.toBeInstanceOf(ToolError);
  expect(other.requests).toEqual([]);
});

test("the guarded fetch refuses Dispand's own addresses, by literal and by name", async () => {
  const server = await fake([echo]);
  const guarded = createMcpConnector({ fetch: guardedFetch(ownAddresses()) });
  const port = new URL(server.url).port;
  for (const host of ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"]) {
    await expect(guarded.listActions({ url: `http://${host}:${port}/mcp`, transport: "streamable-http", headers: {} })).rejects.toThrow(
      "is one of Dispand's own addresses",
    );
  }
  expect(server.requests).toEqual([]);
});

test("ownAddresses covers loopback, link-local and the app's own subnets only", () => {
  const blocked = ownAddresses({
    eth0: [{ address: "172.18.0.3", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "172.18.0.3/16" }],
  });
  for (const ip of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "172.18.0.2"]) expect(blocked.check(ip, "ipv4"), ip).toBe(true);
  for (const ip of ["::1", "fe80::1", "::ffff:127.0.0.1"]) expect(blocked.check(ip, "ipv6"), ip).toBe(true);
  for (const ip of ["10.1.2.3", "192.168.1.10", "140.82.112.3"]) expect(blocked.check(ip, "ipv4"), ip).toBe(false);
});

test("an action its server marks read-only, and not open-world, is listed as such, and only then", async () => {
  const server = await fake([
    { ...echo, name: "search", annotations: { readOnlyHint: true } },
    { ...echo, name: "local", annotations: { readOnlyHint: true, openWorldHint: false } },
    { ...echo, name: "fetch", annotations: { readOnlyHint: true, openWorldHint: true } },
    { ...echo, name: "send", annotations: { readOnlyHint: false } },
    { ...echo, name: "plain" },
    { ...echo, name: "odd", annotations: { title: "Odd" } },
  ]);
  const actions = await connector.listActions({ url: server.url, transport: "streamable-http", headers: {} });
  expect(actions.map((a) => [a.name, a.readOnly])).toEqual([
    ["search", true],
    ["local", true],
    // It reaches the open world: it asks and isn't polled by default, like an action that writes.
    ["fetch", undefined],
    ["send", undefined],
    ["plain", undefined],
    ["odd", undefined],
  ]);
});

describe("in-process servers", () => {
  const ADDRESS = "mail+imap://mail.test:993";
  const opened: { headers: Record<string, string>; signal: AbortSignal }[] = [];
  const own: InProcessServer = {
    catalogId: "own-entry",
    serves: (url) => url === ADDRESS,
    open(target, { signal, fail }) {
      opened.push({ headers: target.headers, signal });
      const server = new Server({ name: "own", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/list", () => ({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }));
      server.setRequestHandler("tools/call", async (request) => {
        if (request.params.name === "refuse") fail(new ToolError("tools.fail.signInFailed", { host: "mail.test" }));
        if (request.params.name === "throw") throw new Error("NO [AUTHENTICATIONFAILED] the server's own words");
        if (request.params.name === "wait") await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { content: [{ type: "text", text: `hi ${target.headers.user}` }] };
      });
      return server;
    },
  };
  const withOwn = createMcpConnector({ inProcess: [own] });
  afterEach(() => void opened.splice(0));

  test("the catalog entry at its exact address is served in process, with its settings", async () => {
    const target = { url: ADDRESS, transport: "streamable-http" as const, headers: { user: "someone" }, catalogId: "own-entry" };
    expect(await withOwn.listActions(target)).toEqual([{ name: "echo", description: "", inputSchema: { type: "object" } }]);
    // Its settings are redacted from what it returns, like any header.
    expect(await withOwn.callAction(target, "echo", {}, signal())).toEqual({ text: "hi ••••", isError: false });
    expect(opened.map((o) => o.headers)).toEqual([{ user: "someone" }, { user: "someone" }]);
    // Each server's signal ends with its connection.
    expect(opened.map((o) => o.signal.aborted)).toEqual([true, true]);
  });

  test.each([
    ["a custom tool naming the reserved address", { catalogId: null, url: ADDRESS }],
    ["another entry naming it", { catalogId: "gmail", url: ADDRESS }],
    ["the entry at another address", { catalogId: "own-entry", url: "mail+imap://mail.test:994" }],
  ])("%s reaches no server", async (_, tool) => {
    const target = { ...tool, transport: "streamable-http" as const, headers: { user: "someone" } };
    await expect(withOwn.listActions(target)).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    await expect(withOwn.callAction(target, "echo", {}, signal())).rejects.toBeInstanceOf(ToolError);
    expect(opened).toEqual([]);
  });

  test("a short reason of its own reaches the caller as is, and anything else only as unreachable", async () => {
    const target = { url: ADDRESS, transport: "streamable-http" as const, headers: {}, catalogId: "own-entry" };
    await expect(withOwn.callAction(target, "refuse", {}, signal())).rejects.toMatchObject({ say: { key: "tools.fail.signInFailed" } });
    const thrown = withOwn.callAction(target, "throw", {}, signal());
    await expect(thrown).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    await expect(thrown).rejects.not.toThrow(/own words/);
  });

  test("an in-process mail server's error that echoes the mailbox password never carries it", async () => {
    const MAILBOX_SECRET = "mailbox-0123-kept";
    const mail: InProcessServer = {
      catalogId: "mail-entry",
      serves: (url) => url === ADDRESS,
      publicHeaders: ["user"],
      open(target) {
        const server = new Server({ name: "mail", version: "1.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler("tools/list", () => ({ tools: [{ name: "read", inputSchema: { type: "object" } }] }));
        server.setRequestHandler("tools/call", (request) => {
          const words = `NO [AUTHENTICATIONFAILED] ${target.headers.user} ${target.headers.password}`;
          if (request.params.name === "throw") throw new Error(words);
          return { content: [{ type: "text", text: words }], isError: true };
        });
        return server;
      },
    };
    const target = { url: ADDRESS, transport: "streamable-http" as const, headers: { user: "ada", password: MAILBOX_SECRET }, catalogId: "mail-entry" };
    const connector = createMcpConnector({ inProcess: [mail] });
    const thrown = await connector.callAction(target, "throw", {}, signal()).catch((e: unknown) => e);
    expect((thrown as ToolError).say.key).toBe("tools.fail.unreachable");
    expect(JSON.stringify(thrown)).not.toContain(MAILBOX_SECRET);
    // Its public user name stays readable; the password is masked.
    expect(await connector.callAction(target, "said", {}, signal())).toEqual({ text: "NO [AUTHENTICATIONFAILED] ada ••••", isError: true });
  });

  test("cancelling the call aborts the server's signal", async () => {
    const target = { url: ADDRESS, transport: "streamable-http" as const, headers: {}, catalogId: "own-entry" };
    const cancel = new AbortController();
    const call = withOwn.callAction(target, "wait", {}, cancel.signal);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    cancel.abort();
    await expect(call).rejects.toMatchObject({ say: { key: "tools.fail.cancelled" } });
    expect(opened[0]!.signal.aborted).toBe(true);
  });
});

describe("a 2025 server that answers the 2026-07-28 probe rudely", () => {
  /** A plain 2025 server over Streamable HTTP, whose answer to `server/discover` is `rude`. */
  async function rudeServer(rude: "400" | "500" | "closed" | "not-json" | "silent") {
    const methods: string[] = [];
    const http = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += String(chunk)));
      req.on("end", () => {
        const message = text ? (JSON.parse(text) as { id?: number | string; method?: string }) : {};
        methods.push(message.method ?? req.method ?? "");
        if (message.method === "server/discover") {
          if (rude === "closed") return void req.socket.destroy();
          if (rude === "silent") return;
          if (rude === "not-json") return void res.writeHead(200, { "content-type": "text/html" }).end("<html>nope</html>");
          return void res.writeHead(Number(rude), { "content-type": "text/plain" }).end("unknown version");
        }
        if (message.id === undefined) return void res.writeHead(202).end();
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rude", version: "1" } }
            : message.method === "tools/call"
              ? { content: [{ type: "text", text: "read" }] }
              : {};
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => (http.closeAllConnections(), http.close(() => resolve()))));
    return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, methods };
  }

  test.each(["400", "500", "closed", "not-json"] as const)(
    "a probe answered %s falls back to the 2025 handshake at once, and the call goes through",
    async (rude) => {
      const server = await rudeServer(rude);
      const started = performance.now();
      expect(await connector.callAction({ url: server.url, transport: "streamable-http", headers: {} }, "read", {}, signal())).toEqual({
        text: "read",
        isError: false,
      });
      expect(performance.now() - started).toBeLessThan(2000);
      expect(server.methods.filter((m) => m === "server/discover")).toHaveLength(1);
      expect(server.methods).toContain("initialize");
    },
  );

  test("a probe never answered is given up after its 10 seconds, and the call goes through the 2025 way", { timeout: 30_000 }, async () => {
    const server = await rudeServer("silent");
    expect(await connector.callAction({ url: server.url, transport: "streamable-http", headers: {} }, "read", {}, signal())).toEqual({
      text: "read",
      isError: false,
    });
    expect(server.methods).toEqual(expect.arrayContaining(["server/discover", "initialize", "tools/call"]));
  });
});

test("a call that times out once sent says its action may have completed; one that never connected, only that nothing answered", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(500));
  try {
    const server = await fake([{ name: "send", call: () => new Promise(() => {}) as never }]);
    const target = { url: server.url, transport: "streamable-http" as const, headers: {} };
    const host = new URL(server.url).host;
    await expect(connector.callAction(target, "send", {}, signal())).rejects.toThrow(
      `${host} didn't answer in time: the action may have completed. Check before trying again.`,
    );
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => (silent.closeAllConnections(), silent.close(() => resolve()))));
    const nowhere = `127.0.0.1:${(silent.address() as AddressInfo).port}`;
    await expect(connector.callAction({ ...target, url: `http://${nowhere}/mcp` }, "send", {}, signal())).rejects.toThrow(
      new ToolError("tools.fail.timeout", { host: nowhere }).message,
    );
  } finally {
    spy.mockRestore();
  }
});
