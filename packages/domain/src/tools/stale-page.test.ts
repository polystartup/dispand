import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { tools } from "../db/schema.ts";
import { forced } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { openState } from "./oauth-store.ts";
import { toolTarget } from "./store.ts";
import { startFakeMcp, type FakeMcp } from "./test-server.ts";

// A tool's page open since before a colleague's save: what it sends is refused when it would undo that save.

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function fake() {
  const server = await startFakeMcp([{ name: "echo" }], "streamable-http");
  servers.push(server);
  return server.url;
}

type Context = Awaited<ReturnType<typeof ownerContext>>;
const stored = async (context: Context, id: string) => (await context.db.select().from(tools).where(eq(tools.id, id)))[0]!;
const changed = { code: "CONFLICT", data: { key: "tools.changed" } };

/** A tool with a header, as a page opened on it. */
async function opened() {
  const context = await ownerContext();
  const url = await fake();
  const page = await call(router.tools.create, { name: "Echo", url, transport: "streamable-http", headers: { authorization: "Bearer old" } }, { context });
  return { context, page };
}

test("a header removed on an outdated page never deletes the one a colleague entered since", async () => {
  const { context, page } = await opened();
  const url = await fake();
  await call(router.tools.update, { id: page.id, url, transport: "streamable-http", headers: { authorization: "Bearer new" } }, { context });
  await expect(call(router.tools.update, { id: page.id, headers: { authorization: "" }, reviewed: page.reviewed }, { context })).rejects.toMatchObject(changed);
  expect(toolTarget(await stored(context, page.id), context.secrets)).toMatchObject({ url, headers: { authorization: "Bearer new" } });
});

test.each([
  ["a header entered", { headers: { "x-team": "a" } }],
  ["another address", { url: "http://127.0.0.1:9/mcp" }],
  ["another sign-in", { auth: "oauth" as const }],
])("%s on an outdated page never drops a header replaced since, and goes through once the page is current", async (_what, change) => {
  const { context, page } = await opened();
  // The same name: only its value says it changed.
  const now = await call(router.tools.update, { id: page.id, headers: { authorization: "Bearer new" } }, { context });
  expect(now.headerNames).toEqual(page.headerNames);
  await expect(call(router.tools.update, { id: page.id, ...change, reviewed: page.reviewed }, { context })).rejects.toMatchObject(changed);
  expect(toolTarget(await stored(context, page.id), context.secrets).headers).toEqual({ authorization: "Bearer new" });
  await call(router.tools.update, { id: page.id, ...change, reviewed: now.reviewed }, { context });
});

test("what changes by itself, or says nothing of the address and the sign-in, doesn't outdate a page", async () => {
  const { context, page } = await opened();
  await call(router.tools.refresh, { id: page.id }, { context });
  await call(router.tools.setActionEnabled, { toolId: page.id, action: "echo", enabled: false }, { context });
  await call(router.tools.update, { id: page.id, name: "Echo 2" }, { context });
  expect((await call(router.tools.get, { id: page.id }, { context })).reviewed).toBe(page.reviewed);
  // A sign-in that ran out is no one's change.
  await context.db.update(tools).set({ auth: "oauth", oauthStatus: "connected" }).where(eq(tools.id, page.id));
  const connected = await call(router.tools.get, { id: page.id }, { context });
  await context.db.update(tools).set({ oauthStatus: "reauthorize" }).where(eq(tools.id, page.id));
  expect((await call(router.tools.get, { id: page.id }, { context })).reviewed).toBe(connected.reviewed);
});

test("a client entered on an outdated page never replaces the one a colleague entered, nor reaches a server they moved the tool to", async () => {
  const context = await ownerContext();
  const page = await call(router.tools.create, { name: "Mail", url: await fake(), transport: "streamable-http", headers: {}, auth: "oauth" }, { context });
  // The server asks for no sign-in: the client is kept, the sign-in itself fails.
  const enter = (clientId: string, reviewed?: string) => call(router.tools.authorize, { id: page.id, client: { clientId }, reviewed }, { context });
  await expect(enter("colleague", page.reviewed)).rejects.not.toMatchObject(changed);
  await expect(enter("mine", page.reviewed)).rejects.toMatchObject(changed);
  const row = await stored(context, page.id);
  expect(openState(context.secrets, page.id, row.oauthSealed).entered).toEqual({ client_id: "colleague" });
  const moved = await call(router.tools.update, { id: page.id, url: await fake() }, { context });
  await expect(enter("mine", page.reviewed)).rejects.toMatchObject(changed);
  expect(openState(context.secrets, page.id, (await stored(context, page.id)).oauthSealed).entered).toBeUndefined();
  await expect(enter("mine", moved.reviewed)).rejects.not.toMatchObject(changed);
});

test("a client whose sign-in fails gives its page the token to go on with, and no one else's change since", async () => {
  const context = await ownerContext();
  const page = await call(router.tools.create, { name: "Mail", url: await fake(), transport: "streamable-http", headers: {}, auth: "oauth" }, { context });
  const enter = (clientId: string, reviewed: string) =>
    call(router.tools.authorize, { id: page.id, client: { clientId }, reviewed }, { context }).then(
      () => undefined,
      (e: unknown) => (e as { data: { key: string; reviewed: string } }).data,
    );
  const first = (await enter("wrong", page.reviewed))!;
  expect(first.key).not.toBe("tools.changed");
  expect(first.reviewed).toBe((await call(router.tools.get, { id: page.id }, { context })).reviewed);
  const second = (await enter("right", first.reviewed))!;
  expect(second.key).not.toBe("tools.changed");
  // A colleague signs in: the page's token stays the one of its own write.
  await context.db.update(tools).set({ oauthStatus: "connected" }).where(eq(tools.id, page.id));
  await expect(call(router.tools.update, { id: page.id, url: await fake(), reviewed: second.reviewed }, { context })).rejects.toMatchObject(changed);
});

test("a catalog tool's key saved on an outdated page never replaces the one a colleague saved", async () => {
  const owner = await ownerContext();
  // Its real server is never reached.
  const context = { ...owner, tools: { ...owner.tools, listActions: async () => [] } };
  const page = await call(router.tools.addFromCatalog, { catalogId: "firecrawl" }, { context });
  const save = (apiKey: string) => call(router.tools.fillSettings, { id: page.id, settings: { apiKey }, reviewed: page.reviewed }, { context });
  await save("colleague");
  const row = await stored(context, page.id);
  await expect(save("mine")).rejects.toMatchObject(changed);
  expect((await stored(context, page.id)).headersSealed).toEqual(row.headersSealed);
});

test("the plugin's address put back from an outdated page never drops the headers entered for another since", async () => {
  const { context, page } = await opened();
  await context.db
    .update(tools)
    .set({ upstream: { name: page.name, url: "http://127.0.0.1:9/mcp", transport: "streamable-http" } })
    .where(eq(tools.id, page.id));
  await call(router.tools.update, { id: page.id, headers: { authorization: "Bearer new" } }, { context });
  const reset = { kind: "tool" as const, id: page.id, field: "url", reviewed: page.reviewed };
  await expect(call(router.plugins.resetOverride, reset, { context })).rejects.toMatchObject(changed);
  expect(toolTarget(await stored(context, page.id), context.secrets)).toMatchObject({ url: page.url, headers: { authorization: "Bearer new" } });
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two saves.
test.skipIf(!onPostgres)("of two saves from the same page at once, the second is refused", async () => {
  const { context, page } = await opened();
  const results = await forced(
    context.db,
    (tx) => tx.select({ id: tools.id }).from(tools).where(eq(tools.id, page.id)).for("update"),
    () => call(router.tools.update, { id: page.id, headers: { authorization: "Bearer new" }, reviewed: page.reviewed }, { context }),
    () => call(router.tools.update, { id: page.id, headers: { authorization: "" }, reviewed: page.reviewed }, { context }),
  );
  expect(results).toEqual([null, expect.objectContaining({ code: "CONFLICT" })]);
  expect(toolTarget(await stored(context, page.id), context.secrets).headers).toEqual({ authorization: "Bearer new" });
});

test.skipIf(!onPostgres)("two members choosing what polls may read at once each change their own action", async () => {
  const context = await ownerContext();
  const server = await startFakeMcp([{ name: "search" }, { name: "read" }], "streamable-http");
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const results = await forced(
    context.db,
    (tx) => tx.select({ id: tools.id }).from(tools).where(eq(tools.id, tool.id)).for("update"),
    () => call(router.tools.setPollable, { id: tool.id, action: "search", allowed: true }, { context }),
    () => call(router.tools.setPollable, { id: tool.id, action: "read", allowed: true }, { context }),
  );
  expect(results).toEqual([null, null]);
  expect((await stored(context, tool.id)).pollable).toEqual(["search", "read"]);
});
