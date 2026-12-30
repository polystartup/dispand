import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, runLimits, runs } from "../db/schema.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { listAudit, RESTRICTED_ITEM } from "./list.ts";
import { recordAudit } from "./record.ts";

test("a row of a run that used a restricted item the reader can't open stays, its names held back", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const { agentId } = await jobIdentity(owner);
  await personContext(owner, "bo", "member");
  // Bo's own agent, private: the owner's run used it, so it keeps it as a limit.
  const [mine] = await db.select({ harnessId: agents.harnessId }).from(agents).where(eq(agents.id, agentId));
  const [secret] = await db
    .insert(agents)
    .values({ id: "agent_secret", workspaceId, harnessId: mine!.harnessId, systemPrompt: "", name: "Payroll", access: "private", ownerId: "bo" })
    .returning();
  await db.insert(runs).values({ id: "run_1", workspaceId, ownerId: owner.ownerId, source: "agent", agentId, version: 1, status: "succeeded" });
  await db.insert(runLimits).values({ runId: "run_1", itemType: "agent", itemId: secret!.id });
  await recordAudit(db, {
    workspaceId,
    ownerId: owner.ownerId,
    actor: { type: "job", runId: "run_1" },
    agentId,
    jobId: "run_1",
    action: "platform.call",
    resource: { type: "job", id: "run_1" },
    details: { toolName: "Payroll export", action: "export_payroll", status: "ok" },
  });
  const details = async () => (await listAudit(db, owner.ownerId, workspaceId, { jobId: "run_1" })).rows.map((r) => r.details);

  expect(await details()).toEqual([{ toolName: RESTRICTED_ITEM, action: RESTRICTED_ITEM, status: "ok" }]);
  // Opened to the workspace, the name shows again.
  await db.update(agents).set({ access: "workspace" }).where(eq(agents.id, secret!.id));
  expect(await details()).toEqual([{ toolName: "Payroll export", action: "export_payroll", status: "ok" }]);
  // A run since deleted, its limits with it, still holds its rows' names.
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, secret!.id));
  await db.delete(runs).where(eq(runs.id, "run_1"));
  expect(await details()).toEqual([{ toolName: RESTRICTED_ITEM, action: RESTRICTED_ITEM, status: "ok" }]);
});
