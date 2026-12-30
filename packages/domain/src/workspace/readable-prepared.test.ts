import { and, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Tx } from "../db/client.ts";
import { runs, workspaceMembers } from "../db/schema.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { readableIds } from "./access.ts";

/** How many times this connection ran its named statement `name` with its generic plan. */
const genericPlans = async (tx: Tx, name: string) => {
  const { rows } = (await tx.execute(sql`select generic_plans from pg_prepared_statements where name = ${name}`)) as unknown as {
    rows: { generic_plans: string | number }[];
  };
  return Number(rows[0]?.generic_plans ?? 0);
};

test.skipIf(!onPostgres)("a named access check keeps its plan on a connection, never its answer: a change between two runs counts at once", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const mel = await personContext(owner, "mel", "member");
  const job = await jobIdentity(owner);
  // Button Jobs: in no conversation, every member and every Job of the workspace reads them.
  const { runId } = await jobIdentity(owner, job.agentId);
  const { runId: other } = await jobIdentity(owner, job.agentId);
  const member = (role: "member" | "reader") => (tx: Tx) =>
    tx
      .update(workspaceMembers)
      .set({ role })
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, mel.ownerId)));
  const managersOnly = (on: boolean) => (tx: Tx) => tx.update(runs).set({ managersOnly: on }).where(eq(runs.id, runId));
  // One transaction: one connection, which keeps its named statements and their plans.
  await db.transaction(async (tx) => {
    const person = { db: tx, ownerId: mel.ownerId, job: undefined };
    const asJob = { db: tx, ownerId: job.ownerId, job };
    const read = async (ids: string[]) => [await readableIds(person, ids), await readableIds(asJob, ids)];
    // After five custom plans, PostgreSQL runs one id's statements with their generic plan.
    for (let i = 0; i < 6; i++) expect(await read([runId])).toEqual([new Set([runId]), new Set([runId])]);
    expect(await genericPlans(tx, "runs.readable_id")).toBeGreaterThan(0);
    expect(await genericPlans(tx, "runs.readable_id.job")).toBeGreaterThan(0);
    // Several ids' statements, with theirs.
    await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
    expect(await read([runId, other])).toEqual([new Set([runId, other]), new Set([runId, other])]);
    // Read-only now, and the run only managers read: the same statements, on the same connection, say no at once.
    await member("reader")(tx);
    await managersOnly(true)(tx);
    expect(await read([runId])).toEqual([new Set(), new Set()]);
    expect(await read([runId, other])).toEqual([new Set(), new Set([other])]);
    // And yes again once undone.
    await member("member")(tx);
    await managersOnly(false)(tx);
    expect(await read([runId])).toEqual([new Set([runId]), new Set([runId])]);
    expect(await read([runId, other])).toEqual([new Set([runId, other]), new Set([runId, other])]);
    expect(await genericPlans(tx, "runs.readable_ids")).toBe(3);
    expect(await genericPlans(tx, "runs.readable_ids.job")).toBe(3);
  });
});
