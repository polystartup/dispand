import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, runs, workspaceMembers } from "../db/schema.ts";
import { callPlatformTool } from "../platform/call.ts";
import { type Ids, readBy, telling } from "../rpc/test-support.ts";
import { router } from "../rpc/router.ts";
import { privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// Tables only managers open, with what is private to someone: a private agent opens one as any agent does, for a manager, and what
// names or used one is told to nobody but its owner.

const uses = async (s: PrivateMail, context: PrivateMail["pat"]) => {
  const { agents, triggers } = await call(router.tables.uses, { id: s.table.id }, { context });
  return { agents: agents.map((a) => a.id), triggers: triggers.map((t) => t.id) };
};

test("managers only › what names a table is told to a manager without anyone else's private trigger", async () => {
  const s = await privateMail();
  const [theirs, open] = [await s.make(s.pat, s.CONFIGS.table), await s.make(s.pat, s.CONFIGS.table, { access: "workspace" })];
  expect([theirs.access, open.access]).toEqual(["private", "workspace"]);
  expect((await uses(s, s.mia)).triggers).toEqual([open.id]);
  const { uses: answered } = await call(router.tables.setManagersOnly, { id: s.table.id, managersOnly: true }, { context: s.mia });
  expect(answered.triggers.map((t) => t.id)).toEqual([open.id]);
  await s.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "pat"));
  expect((await uses(s, s.pat)).triggers.sort()).toEqual([open.id, theirs.id].sort());
});

/** Mia's private agent, given Clients, which only managers open, by name; and a Job of it. */
async function privateOnTable() {
  const s = await privateMail(["shared"]);
  await call(router.tables.setManagersOnly, { id: s.table.id, managersOnly: true }, { context: s.owner });
  const fields = { harnessId: s.harnessId, systemPrompt: "", bundles: ["data" as const], dataTables: [s.table.id], access: "private" as const };
  const { id: agentId } = await call(router.agents.create, { ...fields, name: "Payroll" }, { context: s.mia });
  const { id } = await call(router.triggers.create, { agentId, name: "Go", instructions: "Go.", config: s.CONFIGS.button }, { context: s.mia });
  const { runId } = await call(router.jobs.start, { triggerId: id }, { context: s.mia });
  const job = { runId, ownerId: "mia", workspaceId: s.owner.workspaceId, agentId };
  const read = () => callPlatformTool(s.owner, job, "rows_list", { tableId: s.table.id });
  const become = (role: "manager" | "member") =>
    s.db
      .update(workspaceMembers)
      .set({ role })
      .where(and(eq(workspaceMembers.userId, "mia"), eq(workspaceMembers.workspaceId, s.owner.workspaceId)));
  const marked = async () => (await s.db.select().from(runs).where(eq(runs.id, runId)))[0]!.managersOnly;
  return { ...s, fields, agentId, triggerId: id, runId, read, become, marked };
}

test("managers only › a private agent opens such a table only while its owner manages the workspace, and a member's is never given one", async () => {
  const s = await privateOnTable();
  await s.become("member");
  expect(await s.read()).toEqual({ ok: false, error: "Not found" });
  expect(await s.marked()).toBe(false);
  await s.become("manager");
  expect(await s.read()).toMatchObject({ ok: true });
  expect(await s.marked()).toBe(true);
  const theirs = call(router.agents.create, { ...s.fields, name: "Mine" }, { context: s.pat });
  await expect(theirs).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "data.table.managersOnlyAgent" } });
});

test("managers only › a marked run of a private agent tells another manager nothing: no Job, no Audit row, and the agent isn't among what names the table", async () => {
  const s = await privateOnTable();
  expect(await s.read()).toMatchObject({ ok: true });
  expect(
    await s.db
      .select()
      .from(audit)
      .where(and(eq(audit.action, "job.managersOnly"), eq(audit.jobId, s.runId))),
  ).toHaveLength(1);
  const given: Ids = {
    ...{ agents: [s.agentId], runs: [s.runId], questions: [], artifacts: [], harnessId: s.harnessId, runnerId: `runner_${s.harnessId}` },
    ...{ triggers: [s.triggerId], words: ["Payroll"] },
  };
  const ids = [s.agentId, s.runId, s.triggerId, "Payroll"];
  const told = async (context: PrivateMail["pat"]) => telling(await readBy({ owner: s.owner, given, files: [] }, context), ids);
  expect((await told(s.mia)).some((name) => name.startsWith("audit.list "))).toBe(true);
  // That it is there, and what it costs (`private.test.ts`).
  const known = /^(agents\.closed|spending\.(month|agent|waits|periodTotals|trigger)) /;
  expect((await told(s.owner)).filter((name) => !known.test(name))).toEqual([]);
  expect(await uses(s, s.owner)).toEqual({ agents: [], triggers: [] });
  expect(await uses(s, s.mia)).toEqual({ agents: [s.agentId], triggers: [] });
});
