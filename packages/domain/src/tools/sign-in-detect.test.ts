import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, tools } from "../db/schema.ts";
import { storedText } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { createMcpConnector } from "./mcp.ts";

/** An MCP server that refuses every request without a token: with a challenge naming its resource metadata, or a bare 401. */
function refusing(challenge: boolean) {
  const seen: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    seen.push(`${req.method} ${req.url}`);
    const url = new URL(req.url);
    const headers: Record<string, string> = challenge
      ? { "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` }
      : { "www-authenticate": `Bearer realm="mcp"` };
    return new Response(null, { status: 401, headers });
  };
  return { fetch, seen };
}

async function setup(challenge = true) {
  const server = refusing(challenge);
  const base = await ownerContext();
  const context = { ...base, tools: createMcpConnector({ appUrl: "https://dispand.test", fetch: server.fetch }) };
  const stored = async (id: string) => (await context.db.select().from(tools).where(eq(tools.id, id)))[0]!;
  return { context, server, stored };
}

test("a tool added by its address whose server asks for a sign-in is saved as a sign-in tool waiting for Connect, after one listing", async () => {
  const { context, server, stored } = await setup();
  const tool = await call(router.tools.add, { name: "Notes", url: "https://mcp.example.com/mcp", transport: "streamable-http" }, { context });
  expect(tool).toMatchObject({ auth: "oauth", oauthStatus: "authorize" });
  expect(await stored(tool.id)).toMatchObject({ auth: "oauth", oauthStatus: "authorize", actionsError: null });
  // Recorded as a change of the tool, with no address.
  const rows = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "tool.updated"));
  expect(rows.map((r) => r.details)).toEqual([{ operation: "sign-in-asked" }]);
  // Found from the listing's own answer: no request but the listing's.
  expect(server.seen.every((r) => r.endsWith(" https://mcp.example.com/mcp"))).toBe(true);
});

test("a bare 401 isn't taken for a sign-in, and its words now offer OAuth sign-in", async () => {
  const { context, stored } = await setup(false);
  const tool = await call(router.tools.add, { name: "Notes", url: "https://mcp.example.com/mcp", transport: "streamable-http" }, { context });
  const row = await stored(tool.id);
  expect(row.auth).toBe("none");
  expect(storedText(row.actionsError!)).toMatchObject({ key: "tools.fail.refusedHeaders" });
});

test("only a new tool with no headers at an https or local address: one with headers, or at a plain http address, stays as it is", async () => {
  const { context, stored } = await setup();
  const keyed = await call(
    router.tools.create,
    { name: "Keyed", url: "https://mcp.example.com/mcp", transport: "streamable-http", headers: { Authorization: "Bearer k" } },
    { context },
  );
  expect((await stored(keyed.id)).auth).toBe("headers");
  const plain = await call(router.tools.add, { name: "Plain", url: "http://mcp.example.com/mcp", transport: "streamable-http" }, { context });
  const row = await stored(plain.id);
  expect(row.auth).toBe("none");
  // Its words say what the server asked for, so the person can choose it once the address is https.
  expect(storedText(row.actionsError!)).toMatchObject({ key: "tools.fail.signInAsked" });
  const local = await call(router.tools.add, { name: "Local", url: "http://localhost:4100/mcp", transport: "streamable-http" }, { context });
  expect((await stored(local.id)).auth).toBe("oauth");
});

test("a challenge to a request after connecting (the listing itself) isn't taken for a sign-in Connect could start", async () => {
  const base = await ownerContext();
  // Initialization goes through; only tools/list is refused with a challenge.
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(await req.text()) as { id?: number; method: string; params?: { protocolVersion?: string } };
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "initialize")
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } },
      });
    return new Response(null, {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"` },
    });
  };
  const context = { ...base, tools: createMcpConnector({ appUrl: "https://dispand.test", fetch }) };
  const tool = await call(router.tools.add, { name: "Later", url: "https://mcp.example.com/mcp", transport: "streamable-http" }, { context });
  const [row] = await context.db.select().from(tools).where(eq(tools.id, tool.id));
  expect(row!.auth).toBe("none");
});
