import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { ADDRESS_LIMIT, memoryRateLimits, VENDOR_LIMIT } from "./limits.ts";
import { type ConnectorApp, handleConnectorMcp, MAX_BODY_BYTES, protectedResourceMetadataResponse } from "./mcp.ts";

const APP_URL = "https://dispand.test";
const URL_ = `${APP_URL}/mcp`;
const METADATA = `${APP_URL}/.well-known/oauth-protected-resource/mcp`;
/** A database that fails the test if touched: without a connector-shaped bearer, nothing is looked up. */
const untouchable = new Proxy(
  {},
  {
    get: () => {
      throw new Error("database touched");
    },
  },
) as Db;
const appOf = () =>
  ({ rateLimits: memoryRateLimits(), appUrl: APP_URL, db: untouchable, authDb: untouchable, engine: untouchable as never }) as unknown as ConnectorApp;
type App = ReturnType<typeof appOf>;

/** A verifier that knows one token, for this resource, with no grant behind it: the protocol past the gate (`grants.test.ts` has the real one). */
const TOKEN = "dc_test-token-0123456789";
const KNOWN = new Set([TOKEN]);
const oneToken: OAuthTokenVerifier = {
  verifyAccessToken: async (token) => {
    if (!KNOWN.has(token)) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown token");
    return { token, clientId: "test", scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL(URL_) };
  },
};

/** One JSON-RPC request, as a host would send it on `revision`. */
const request = (method: string, params: unknown, headers: Record<string, string> = {}, revision = "2025-11-25") =>
  new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": revision, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const CHALLENGE = `Bearer error="invalid_token", error_description="Sign in to Dispand", resource_metadata="${METADATA}"`;

/** Fails the test if anything reaches the network, as a database or an outside service would. */
function noFetch() {
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("touched");
  });
  onTestFinished(() => spy.mockRestore());
  return spy;
}

test("without a valid connector token, every method, tool name and bearer gets the 401 pointing to the metadata, and nothing else", async () => {
  const fetchSpy = noFetch();
  // A verifier that throws on any lookup: a bearer not shaped as a connector token never reaches it.
  const lookups = vi.fn<OAuthTokenVerifier["verifyAccessToken"]>(() => Promise.reject(new Error("looked up")));
  const app = appOf();
  const methods: [string, unknown][] = [
    ["server/discover", {}],
    ["initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "1" } }],
    ["tools/list", {}],
    ["tools/call", { name: "stem_start", arguments: {} }],
    ["tools/call", { name: "anything", arguments: {} }],
    ["prompts/list", {}],
    ["prompts/get", { name: "dispand_guide" }],
    ["resources/list", {}],
    ["resources/read", { uri: "dispand://guide" }],
    ["ping", {}],
  ];
  const bearers: Record<string, string>[] = [
    {},
    { authorization: "Bearer junk" },
    { authorization: "Basic abc" },
    { authorization: "Bearer " },
    { authorization: "Bearer dc_" },
  ];
  let caller = 0;
  for (const [method, params] of methods)
    for (const headers of bearers)
      for (const revision of ["2025-11-25", "2026-07-28"]) {
        const response = await handleConnectorMcp(request(method, params, { ...headers, "x-real-ip": `192.0.2.${++caller}` }, revision), app, {
          verifyAccessToken: lookups,
        });
        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
        expect(await response.json()).toEqual({ error: "invalid_token", error_description: "Sign in to Dispand" });
      }
  for (const method of ["GET", "DELETE"]) {
    const response = await handleConnectorMcp(new Request(URL_, { method, headers: { "x-real-ip": "192.0.2.1" } }), app);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
  }
  expect(lookups).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("a connector-shaped token nobody issued gets the same 401", async () => {
  noFetch();
  const response = await handleConnectorMcp(request("tools/list", {}, { authorization: "Bearer dc_not-a-token-0123456789" }), appOf(), oneToken);
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
});

test("a verifier failing for another reason than the token is an error, never a sign-in", async () => {
  const broken: OAuthTokenVerifier = { verifyAccessToken: () => Promise.reject(new Error("database down")) };
  await expect(handleConnectorMcp(request("tools/list", {}, { authorization: `Bearer ${TOKEN}` }), appOf(), broken)).rejects.toThrow("database down");
});

test("the protected resource metadata names the install's /mcp, its Better Auth issuer and offline_access, whatever Host the request names", async () => {
  const response = protectedResourceMetadataResponse(appOf());
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(await response.json()).toEqual({
    resource: URL_,
    authorization_servers: [`${APP_URL}/api/auth`],
    scopes_supported: ["offline_access"],
    resource_name: "Dispand",
  });
  // A plain-HTTP install (a first try) still answers it.
  expect(protectedResourceMetadataResponse({ ...appOf(), appUrl: "http://dispand.lan:3000" }).status).toBe(200);
  // The challenge names the install's own URL even when the request names another host.
  const spoofed = await handleConnectorMcp(new Request("https://attacker.example/mcp", { method: "POST", headers: { host: "attacker.example" } }), appOf());
  expect(spoofed.headers.get("www-authenticate")).toBe(CHALLENGE);
});

test("past its bucket, a caller without a token gets a 429 with Retry-After; an address's limit stays apart from a vendor's range", async () => {
  const app = appOf();
  const status = async (ip: string) => (await handleConnectorMcp(request("tools/list", {}, { "x-real-ip": ip }), app)).status;
  for (let i = 0; i < ADDRESS_LIMIT.max; i++) expect(await status("198.51.100.7")).toBe(401);
  const limited = await handleConnectorMcp(request("tools/list", {}, { "x-real-ip": "198.51.100.7", authorization: "Bearer junk" }), app);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(limited.headers.get("www-authenticate")).toBeNull();
  // Another address of the same /64 (IPv6) shares its limit; Anthropic's range has its own, larger budget.
  for (let i = 0; i < ADDRESS_LIMIT.max; i++) await status("2001:db8:1:2::1");
  expect(await status("2001:db8:1:2:ffff::9")).toBe(429);
  for (let i = 0; i < ADDRESS_LIMIT.max + 1; i++) expect(await status("160.79.104.10")).toBe(401);
  expect(VENDOR_LIMIT.max).toBeGreaterThan(ADDRESS_LIMIT.max);
  // No budget is shared across addresses: many limited /64s leave an unrelated caller untouched.
  for (let net = 0; net < 20; net++) for (let i = 0; i <= ADDRESS_LIMIT.max; i++) await status(`2001:db8:9:${net}::1`);
  expect(await status("198.51.100.8")).toBe(401);
});

test("the memory limiter starts a new window once one is past, forgetting the addresses it held", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const storage = memoryRateLimits();
    const rule = { window: 60, max: 1 };
    expect((await storage.consume("a", rule)).allowed).toBe(true);
    expect(await storage.consume("a", rule)).toEqual({ allowed: false, retryAfter: 60 });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await storage.consume("b", rule)).allowed).toBe(true);
    expect((await storage.consume("a", rule)).allowed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

// Past the gate (a verifier standing in for connector tokens, with no grant): the protocol.

/** An MCP client on the current revision with the one token, its requests going straight to the handler; `seen` records each. */
async function connect(app: App, seen: Request[] = []) {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const transport = new StreamableHTTPClientTransport(new URL(URL_), {
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    fetch: (input, init) => {
      const r = new Request(input, init);
      seen.push(r.clone());
      return handleConnectorMcp(r, app, oneToken);
    },
  });
  await client.connect(transport);
  onTestFinished(() => client.close());
  return client;
}

test("past the gate, a token with no grant behind it lists nothing, on either revision", async () => {
  const app = appOf();
  const client = await connect(app);
  expect((await client.listTools()).tools).toEqual([]);
  const legacy = await handleConnectorMcp(request("tools/list", {}, { authorization: `Bearer ${TOKEN}` }), app, oneToken);
  expect(legacy.status).toBe(200);
  const message = JSON.parse(/^data: (.*)$/m.exec(await legacy.text())?.[1] ?? "{}") as { result?: { tools: unknown[] } };
  expect(message.result?.tools).toEqual([]);
});

test("a token bound to another resource gets the 401", async () => {
  const other: OAuthTokenVerifier = {
    verifyAccessToken: async (token) => ({ ...(await oneToken.verifyAccessToken(token)), resource: new URL("https://elsewhere.test/mcp") }),
  };
  const response = await handleConnectorMcp(request("tools/list", {}, { authorization: `Bearer ${TOKEN}` }), appOf(), other);
  expect(response.status).toBe(401);
});

test("a request whose Mcp-Name differs from its body is refused", async () => {
  const app = appOf();
  const seen: Request[] = [];
  const client = await connect(app, seen);
  await client.callTool({ name: "stem_start", arguments: {} }).catch(() => undefined);
  const sent = seen.findLast((r) => r.headers.get("mcp-name") === "stem_start")!;
  const headers = new Headers(sent.headers);
  headers.set("mcp-name", "something_else");
  const refused = await handleConnectorMcp(new Request(URL_, { method: "POST", headers, body: await sent.text() }), app, oneToken);
  expect(refused.status).toBe(400);
});

test("a body past the cap is refused before it is parsed", async () => {
  const large = await handleConnectorMcp(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}` },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    }),
    appOf(),
    oneToken,
  );
  expect(large.status).toBe(413);
});
