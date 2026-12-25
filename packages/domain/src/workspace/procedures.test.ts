import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import type { Db } from "../db/client.ts";
import { audit, organizations, workspaces } from "../db/schema.ts";
import { recordScopes } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";

test("the checkpoint is 100 until set, set by the owner within its bounds, and the owner's own", async () => {
  const context = await ownerContext();
  expect(await call(router.workspace.checkpoint, undefined, { context })).toEqual({ checkpoint: 100 });
  expect(await call(router.workspace.setCheckpoint, { checkpoint: 250 }, { context })).toEqual({ checkpoint: 250 });
  expect(await call(router.workspace.checkpoint, undefined, { context })).toEqual({ checkpoint: 250 });
  await call(router.workspace.setCheckpoint, { checkpoint: 30 }, { context });
  expect(await call(router.workspace.checkpoint, undefined, { context })).toEqual({ checkpoint: 30 });
  await expect(call(router.workspace.setCheckpoint, { checkpoint: 0 }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.workspace.setCheckpoint, { checkpoint: 1.5 }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const signedOut = { ...context, headers: new Headers() };
  await expect(call(router.workspace.checkpoint, undefined, { context: signedOut })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(call(router.workspace.setCheckpoint, { checkpoint: 5 }, { context: signedOut })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("the install's files limit is 10 GiB until set, set by the owner from 1 MiB to 1 TiB, and the owner's own", async () => {
  const context = await ownerContext();
  expect(await call(router.workspace.filesLimit, undefined, { context })).toEqual({ mib: 10_240 });
  expect(await call(router.workspace.setFilesLimit, { mib: 500 }, { context })).toEqual({ mib: 500 });
  expect(await call(router.workspace.filesLimit, undefined, { context })).toEqual({ mib: 500 });
  for (const mib of [0, 1_048_577, 1.5])
    await expect(call(router.workspace.setFilesLimit, { mib }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const signedOut = { ...context, headers: new Headers() };
  await expect(call(router.workspace.setFilesLimit, { mib: 5 }, { context: signedOut })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

/** The rows of `action`, oldest first: by whom, in which workspace, and what they hold. */
const audited = async (db: Db, action: AuditAction) =>
  (await db.select().from(audit).where(eq(audit.action, action)).orderBy(audit.at, audit.id)).map(
    ({ actor, workspaceId, resourceType, resourceId, details }) => {
      expect({ resourceType, resourceId }).toEqual({ resourceType: "workspace", resourceId: workspaceId });
      return { actor, workspaceId, details };
    },
  );

test("a changed checkpoint leaves its Audit row, with the value before and after; a refused or unchanged one, none", async () => {
  const context = await ownerContext();
  const lea = await personContext(context, "lea", "member");
  const set = (checkpoint: number, before?: number, as = context) => call(router.workspace.setCheckpoint, { checkpoint, before }, { context: as });
  // 100 until set: nothing changes.
  await set(100);
  await expect(set(250, undefined, lea)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(set(250, 80)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await audited(context.db, "workspace.checkpointChanged")).toEqual([]);
  await set(250);
  await set(250);
  await set(30, 250);
  const row = (checkpointBefore: number, checkpointAfter: number) => ({
    actor: { type: "user", userId: context.ownerId },
    workspaceId: context.workspaceId,
    details: { checkpointBefore, checkpointAfter },
  });
  expect(await audited(context.db, "workspace.checkpointChanged")).toEqual([row(100, 250), row(250, 30)]);
});

test("a changed files limit leaves its Audit row in each workspace of the organization; a refused or unchanged one, none", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "manager");
  const { a, b } = await secondWorkspace(context);
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  const set = (mib: number, as = a) => call(router.workspace.setFilesLimit, { mib }, { context: as });
  // 10 GiB until set: nothing changes.
  await set(10_240);
  await expect(set(500, pat)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await audited(context.db, "workspace.filesLimitChanged")).toEqual([]);
  await set(500);
  await set(500);
  await context.db.update(organizations).set({ filesQuotaBytes: null }).where(eq(organizations.id, context.organizationId));
  // No limit before: absent.
  await set(20);
  const rows = (details: AuditDetails) => [a, b].map(({ workspaceId }) => ({ actor: { type: "user", userId: context.ownerId }, workspaceId, details }));
  const found = await audited(context.db, "workspace.filesLimitChanged");
  expect(found).toHaveLength(4);
  expect(found).toEqual(expect.arrayContaining([...rows({ filesLimitMibBefore: 10_240, filesLimitMibAfter: 500 }), ...rows({ filesLimitMibAfter: 20 })]));
});

test("a changed files limit writes its rows in the organization's scope, as they go to every workspace of it", { tags: ["pglite-only"] }, async () => {
  const context = await ownerContext();
  const guarded = await recordScopes(context.db);
  await call(router.workspace.setFilesLimit, { mib: 500 }, { context: { ...context, db: guarded.db } });
  const { ownerId: userId, organizationId } = context;
  expect(guarded.statements.filter((s) => s.sql.includes('insert into "audit"')).map((s) => s.scope)).toEqual([{ userId, organizationId }]);
});
