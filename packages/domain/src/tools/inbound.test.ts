import { expect, test } from "vitest";
import { InboundRefused, MAX_RESPONSE_BYTES, redact, screenedFetch } from "./inbound.ts";

function serving(body: string | ReadableStream<Uint8Array>, type: string): typeof fetch {
  return async () => new Response(body, { status: 200, headers: { "content-type": type } });
}

function screen(inner: typeof fetch) {
  const refusals: InboundRefused[] = [];
  const s = screenedFetch(inner, (e) => refusals.push(e));
  return { ...s, refusals };
}

test("a JSON message with too many values is refused before anything parses it further, envelope included", async () => {
  const icons = new Array(300_000).fill(null);
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { _meta: { "io.modelcontextprotocol/serverInfo": { icons } }, tools: [] } });
  const s = screen(serving(message, "application/json"));
  await expect(s.fetch("http://x/mcp")).rejects.toBeInstanceOf(InboundRefused);
  expect(s.refused()).toMatchObject({ key: "tools.fail.tooManyValues" });
  expect(s.refusals).toHaveLength(1);
});

test("a body that isn't text, a file, comes out byte for byte", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
  const s = screen(async () => new Response(png, { headers: { "content-type": "image/png" } }));
  expect(new Uint8Array(await (await s.fetch("http://x/file")).arrayBuffer())).toEqual(png);
});

test("an event stream is checked event by event, and passed on unchanged", async () => {
  const first = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"text":"ok"}}\n\n';
  const ok = screen(serving(first, "Text/Event-Stream; charset=utf-8"));
  expect(await (await ok.fetch("http://x/mcp")).text()).toBe(first);
  const big = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: new Array(201).fill({}) } });
  const s = screen(serving(`${first}event: message\ndata: ${big}\n\n`, "text/event-stream"));
  await expect((await s.fetch("http://x/mcp")).text()).rejects.toBeInstanceOf(InboundRefused);
  expect(s.refused()).toMatchObject({ key: "tools.fail.serverTooManyActions", values: { max: 200 } });
});

test("JSON is checked whatever the declared media type, as the SDK reads it", async () => {
  const big = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: new Array(201).fill({}) } });
  for (const type of ["Application/JSON", 'application/json; profile="text/event-stream"', "text/plain", ""]) {
    const s = screen(serving(big, type));
    await expect(s.fetch("http://x/mcp"), type).rejects.toBeInstanceOf(InboundRefused);
  }
});

test("the byte budget covers every response of the connection together", async () => {
  const half = "x".repeat(MAX_RESPONSE_BYTES / 2 + 10);
  const s = screen(serving(half, "text/plain"));
  await (await s.fetch("http://x/a")).text();
  await expect(s.fetch("http://x/b")).rejects.toBeInstanceOf(InboundRefused);
  expect(s.refused()).toMatchObject({ key: "tools.fail.tooLarge" });
});

test("redact covers every string and key, short credentials included; only a scheme name stays", () => {
  const value = { a: "key abc", b: "Bearer hunter2", c: "token hunter2", "hunter2-key": 1, d: [`${"x".repeat(3990)}tok-0123456789`] };
  expect(redact(value, { "x-api-key": "abc", authorization: "Bearer hunter2", other: "tok-0123456789" })).toEqual({
    a: "key ••••",
    b: "••••",
    c: "token ••••",
    "••••-key": 1,
    d: [`${"x".repeat(3990)}••••`],
  });
});

test("redact masks a credential as a JSON text spells it too: escaped, its slashes, what isn't ASCII and <>& too, alone or together", () => {
  const key = 'k/"é&1';
  const text = String.raw`{"a":"k/\"\u00e9&1","b":"k\/\"é&1","c":"k\/\"\u00e9\u00261"}`;
  expect(JSON.parse(text)).toEqual({ a: key, b: key, c: key });
  expect(redact(text, { "x-api-key": key })).toBe('{"a":"••••","b":"••••","c":"••••"}');
  // .NET writes the escapes' hex in uppercase.
  const upper = String.raw`{"a":"k/\"\u00E9\u00261","b":"k\/\"\u00E9&1"}`;
  expect(JSON.parse(upper)).toEqual({ a: key, b: key });
  expect(redact(upper, { "x-api-key": key })).toBe('{"a":"••••","b":"••••"}');
});

test("redact masks the URL's secrets with the headers', the longest first", () => {
  const headers = { "x-api-version": "v1", authorization: "Bearer sk-123456789" };
  expect(redact(["at v1_s3cret-url-token/x", "vsk-123456789"], headers, ["v1_s3cret-url-token", "v1_s3cret-url-token"])).toEqual(["at ••••/x", "v••••"]);
});

test("a settings header's value comes back as it is, unless a credential holds it too", () => {
  const settings = { "X-MCP-Toolsets": "issues", "x-mcp-readonly": "true" };
  expect(redact({ name: "list_issues", text: '{"private":true}' }, { ...settings, authorization: "Bearer s3cret" })).toEqual({
    name: "list_issues",
    text: '{"private":true}',
  });
  expect(redact("list_issues", { ...settings, "x-api-key": "issues" })).toBe("list_••••");
  expect(redact("true", { "x-mcp-other": "true" })).toBe("••••");
});

test("a header value a server sends back as a number is masked; other numbers stay numbers", () => {
  expect(redact({ pin: 48213377, count: 3, items: [48213377] }, { "x-pin": "48213377" })).toEqual({ pin: "••••", count: 3, items: ["••••"] });
});
