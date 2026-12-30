import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, organizationMembers, runLimits, runs, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";

test("a Job nobody may open is shown to who oversees private items unnamed, with its status and cost, and they may stop it; nobody else may", async () => {
  const owner = await ownerContext();
  const { db, organizationId } = owner;
  const { runId, agentId } = await jobIdentity(owner);
  const bo = await personContext(owner, "user_bo", "member");
  await db.insert(user).values({ id: "user_cy", name: "Cy", email: "cy@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_cy", role: "member" });
  // Bo's Job used Cy's private agent, then Cy left the workspace: neither Bo nor the owner may open it.
  await db.update(runs).set({ ownerId: "user_bo", status: "waiting" }).where(eq(runs.id, runId));
  await db.update(agents).set({ ownerId: "user_cy", access: "private" }).where(eq(agents.id, agentId));
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: agentId });
  expect((await call(router.runs.list, {}, { context: owner })).map((r) => r.id)).not.toContain(runId);

  const closed = await call(router.runs.closed, undefined, { context: owner });
  expect(closed).toEqual([{ id: runId, status: "waiting", createdAt: expect.any(Date), spend: expect.any(Object), paused: null }]);
  expect(await call(router.runs.closed, undefined, { context: bo }).catch((e: { code: string }) => e.code)).toBe("FORBIDDEN");

  // Its own person, who may no longer open it, stops it no more than anyone else who doesn't oversee.
  await expect(call(router.runs.stop, { runId }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runs.stopHelper, { runId, helperId: "h" }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.runs.stop, { runId }, { context: owner });
  expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).not.toBe("waiting");
  expect(await call(router.runs.closed, undefined, { context: owner })).toEqual([]);

  // The owner's own Job, which used it too, is no less closed to them.
  await db
    .insert(runs)
    .values({ id: "owners-job", workspaceId: owner.workspaceId, ownerId: owner.ownerId, agentId, source: "agent", version: 0, status: "running" });
  await db.insert(runLimits).values({ runId: "owners-job", itemType: "agent", itemId: agentId });
  expect((await call(router.runs.closed, undefined, { context: owner })).map((r) => r.id)).toEqual(["owners-job"]);
});
