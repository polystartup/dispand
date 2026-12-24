import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, connectorGrants, oauthAccessToken, oauthClient, oauthRefreshToken, organizationMembers, organizations, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, refusing, secondWorkspace } from "../runners/test-support.ts";
import { storedToken } from "./grants.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { memoryRateLimits } from "./limits.ts";
import { handleConnectorMcp } from "./mcp.ts";

const APP_URL = "https://dispand.test";
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const HOUR = 3600_000;

type Owner = Awaited<ReturnType<typeof ownerContext>>;

let n = 0;
/** A grant of `userId` in `workspaceId`, with the tokens the plugin holds after the exchange, the access token issued `usedAt`; `exchanged: false` leaves it pending. */
async function grant(
  owner: Owner,
  id: string,
  userId: string,
  opts: { organizationId?: string; workspaceId?: string; exchanged?: boolean; usedAt?: Date } = {},
) {
  await owner.db.insert(connectorGrants).values({
    id,
    userId,
    organizationId: opts.organizationId ?? owner.organizationId,
    workspaceId: opts.workspaceId ?? owner.workspaceId,
    clientId: CLIENT,
    label: "Claude",
  });
  const token = `dc_${id}-access-${++n}-0123456789`;
  if (opts.exchanged === false) return token;
  const at = opts.usedAt ?? new Date();
  const issued = { clientId: CLIENT, userId, referenceId: id, scopes: ["offline_access"], createdAt: at };
  await owner.db.insert(oauthRefreshToken).values({ id: `r-${id}`, token: `refresh-${id}`, expiresAt: new Date(Date.now() + 30 * 24 * HOUR), ...issued });
  const hashed = storedToken(token);
  await owner.db.insert(oauthAccessToken).values({
    id: `a-${id}`,
    token: hashed,
    refreshId: `r-${id}`,
    expiresAt: new Date(Date.now() + HOUR),
    resources: [`${APP_URL}/mcp`],
    ...issued,
  });
  return token;
}

async function install() {
  const owner = await ownerContext();
  await owner.db.insert(oauthClient).values({ id: "c1", clientId: CLIENT, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
  return owner;
}

const listed = (rows: { grantId: string }[] | null) => rows?.map((r) => r.grantId) ?? null;

const toolsList = (owner: Owner, token: string) =>
  handleConnectorMcp(
    new Request(`${APP_URL}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${token}`,
        "x-real-ip": "192.0.2.1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    { db: owner.db, authDb: owner.db, engine: owner.engine, rateLimits: memoryRateLimits(), appUrl: APP_URL },
  );

test("a person sees their connections in every workspace they open, with when they connected and last used them; a pending or ended one isn't listed", async () => {
  const owner = await install();
  const { a, b } = await secondWorkspace(owner);
  const usedAt = new Date(Date.now() - 2 * HOUR);
  await grant(owner, "g_here", owner.ownerId, { usedAt });
  await grant(owner, "g_there", owner.ownerId, { workspaceId: b.workspaceId });
  await grant(owner, "g_pending", owner.ownerId, { exchanged: false });
  await grant(owner, "g_ended", owner.ownerId);
  await owner.db.update(connectorGrants).set({ endedAt: new Date(), endReason: "person" }).where(eq(connectorGrants.id, "g_ended"));

  const { mine, others } = await call(router.connectedApps.list, undefined, { context: a });
  expect(mine.map((g) => g.grantId).sort()).toEqual(["g_here", "g_there"]);
  expect(mine.find((g) => g.grantId === "g_here")).toMatchObject({ label: "Claude", workspaceId: owner.workspaceId, lastUsedAt: usedAt });
  expect(mine.find((g) => g.grantId === "g_there")).toMatchObject({ workspaceId: b.workspaceId });
  expect(others).toEqual([]);
});

test("a member sees and ends only their own; a manager sees the workspace's others by person and ends one, whose token stops at once", async () => {
  const owner = await install();
  const pat = await personContext(owner, "pat", "member");
  const mia = await personContext(owner, "mia", "manager");
  const patToken = await grant(owner, "g_pat", "pat");
  await grant(owner, "g_owner", owner.ownerId);

  const asPat = await call(router.connectedApps.list, undefined, { context: pat });
  expect(listed(asPat.mine)).toEqual(["g_pat"]);
  expect(asPat.others).toBeNull();
  await expect(call(router.connectedApps.disconnect, { grantId: "g_owner" }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });

  const asMia = await call(router.connectedApps.list, undefined, { context: mia });
  expect(asMia.mine).toEqual([]);
  expect(asMia.others?.map((g) => [g.grantId, g.person]).sort()).toEqual([
    ["g_owner", "Ada"],
    ["g_pat", "pat"],
  ]);
  expect((await toolsList(owner, patToken)).status).toBe(200);
  await expect(call(router.connectedApps.disconnect, { grantId: "g_pat" }, { context: mia })).resolves.toEqual({ ended: true });
  expect((await toolsList(owner, patToken)).status).toBe(401);
  expect(await owner.db.select().from(audit).where(eq(audit.action, "connector.revoked"))).toEqual([
    expect.objectContaining({
      resourceId: "g_pat",
      ownerId: "pat",
      actor: { type: "user", userId: "mia" },
      details: { clientLabel: "Claude", reason: "manager" },
    }),
  ]);
  expect(listed((await call(router.connectedApps.list, undefined, { context: pat })).mine)).toEqual([]);
});

test("a person ends their own connection, in another workspace too; a made-up or ended one is refused or does nothing", async () => {
  const owner = await install();
  const { a, b } = await secondWorkspace(owner);
  const pat = await personContext(owner, "pat", "member");
  await grant(owner, "g_there", owner.ownerId, { workspaceId: b.workspaceId });
  await grant(owner, "g_pat", "pat");
  await expect(call(router.connectedApps.disconnect, { grantId: "g_pat" }, { context: pat })).resolves.toEqual({ ended: true });
  await expect(call(router.connectedApps.disconnect, { grantId: "g_pat" }, { context: pat })).resolves.toEqual({ ended: false });
  await expect(call(router.connectedApps.disconnect, { grantId: "g_there" }, { context: a })).resolves.toEqual({ ended: true });
  await expect(call(router.connectedApps.disconnect, { grantId: "g_nobody" }, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // A grant left in a workspace they no longer belong to is not theirs to end by id.
  await grant(owner, "g_left", "pat", { workspaceId: b.workspaceId });
  await expect(call(router.connectedApps.disconnect, { grantId: "g_left" }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const rows = await owner.db.select({ id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "connector.revoked"));
  expect(rows.map((r) => [r.id, (r.details as { reason: string }).reason]).sort()).toEqual([
    ["g_pat", "person"],
    ["g_there", "person"],
  ]);
});

test("a connection in an organization the install refuses is neither listed nor ended from another one", async () => {
  const owner = await install();
  await owner.db.insert(organizations).values({ id: "org_b" });
  await owner.db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await owner.db.insert(organizationMembers).values({ organizationId: "org_b", userId: owner.ownerId, role: "owner" });
  const here = {
    ...owner,
    headers: new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId }),
  };
  await grant(owner, "g_here", owner.ownerId);
  await grant(owner, "g_refused", owner.ownerId, { organizationId: "org_b", workspaceId: "ws_b" });
  expect(listed((await call(router.connectedApps.list, {}, { context: here })).mine)?.sort()).toEqual(["g_here", "g_refused"]);
  refusing(owner.db, "org_b", { key: "organization.refused", link: "/refused" });
  expect(listed((await call(router.connectedApps.list, {}, { context: here })).mine)).toEqual(["g_here"]);
  await expect(call(router.connectedApps.disconnect, { grantId: "g_refused" }, { context: here })).rejects.toMatchObject({ code: "FORBIDDEN" });
});
