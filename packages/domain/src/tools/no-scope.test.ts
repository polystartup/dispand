import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { CATALOG } from "./catalog.ts";
import { createMcpConnector } from "./mcp.ts";
import { startFakeAuthServer } from "./test-auth-server.ts";
import { startFakeMcp } from "./test-server.ts";

const APP = "http://dispand.test";
const ADVERTISED = ["all:read", "all:write", "admin"];
const oauthEntries = CATALOG.flatMap((e) => (e.kind === "http" && e.oauth ? [{ ...e, oauth: e.oauth }] : []));
const noScope = oauthEntries.filter((e) => e.oauth.scopes.length === 0);
const withScopes = oauthEntries.find((e) => e.oauth.scopes.length > 0 && e.oauth.client === "registers")!;

/** A sign-in of catalog entry `entry` against a server that advertises every scope it has: what was registered and asked. */
async function signIn(entry: (typeof oauthEntries)[number]) {
  const context = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: APP }) };
  const as = await startFakeAuthServer({ client: { id: "own-client", secret: "own-s3cret" }, registration: true });
  onTestFinished(as.close);
  const mcp = await startFakeMcp([{ name: "read", annotations: { readOnlyHint: true } }], "streamable-http", {
    oauth: { authorizationServer: as.url, accepts: (t) => as.accepts(t), scopesSupported: ADVERTISED },
  });
  onTestFinished(mcp.close);
  const settings = Object.fromEntries(entry.settings.map((s) => [s.key, "x"]));
  const installed = await call(router.tools.installFromCatalog, { catalogId: entry.id, settings }, { context });
  if (!("tool" in installed)) throw new Error("expected a tool");
  await context.db.update(tools).set({ url: mcp.url }).where(eq(tools.id, installed.tool.id));
  const client = entry.oauth.client === "registers" ? {} : { client: { clientId: "own-client", clientSecret: "own-s3cret" } };
  const { url } = await call(router.tools.authorize, { id: installed.tool.id, ...client }, { context });
  return { asked: new URL(url).searchParams.get("scope"), registered: as.registrations.map((r) => r.scope) };
}

test("an entry that asks for no scope asks for none, nor registers any, even from a server that advertises some", async () => {
  expect(noScope.map((e) => e.id).length).toBeGreaterThan(0);
  for (const entry of noScope) {
    const { asked, registered } = await signIn(entry);
    expect({ id: entry.id, asked, registered: registered.filter((s) => s !== undefined) }).toEqual({ id: entry.id, asked: null, registered: [] });
  }
});

test("an entry with scopes asks for exactly them, whatever else the server advertises", async () => {
  const { asked } = await signIn(withScopes);
  expect(asked).toBe(withScopes.oauth.scopes.join(" "));
});
