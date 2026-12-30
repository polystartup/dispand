import { call } from "@orpc/server";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, polls, runners, runs, spendingCalls, triggers } from "../db/schema.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { CONSEQUENCES, itemsView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import type { TriggerConfig } from "./model.ts";

// Who a trigger is open to: a private one, its owner alone, through every procedure and list.

const SECRET = "orchid";
const NOT_FOUND = { code: "NOT_FOUND" };
const SCHEDULE: TriggerConfig = { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" };
const BUTTON: TriggerConfig = { kind: "manual", placement: "button" };

/** Pat's and Sam's, members, Mia's, a manager, and the owner's requests, on one agent with every right. */
async function people() {
  const owner = await ownerContext();
  const [pat, sam] = [await personContext(owner, "pat", "member"), await personContext(owner, "sam", "member")];
  const mia = await personContext(owner, "mia", "manager");
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const { id: agentId } = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "" }, { context: owner });
  const make = (context: typeof owner, config: TriggerConfig, access?: "private" | "workspace") =>
    call(router.triggers.create, { agentId, name: `${SECRET} digest`, instructions: `Read ${SECRET}.`, config, ...(access ? { access } : {}) }, { context });
  const row = async (id: string) => (await owner.db.select().from(triggers).where(eq(triggers.id, id)))[0]!;
  return { owner, db: owner.db, pat, sam, mia, agentId, harnessId, make, row };
}

test("someone's private trigger is there for them alone: no one else sees, reads, runs, edits or takes it through any procedure", async () => {
  const s = await people();
  const button = await s.make(s.pat, BUTTON, "private");
  const hook = await s.make(s.pat, { kind: "webhook" }, "private");
  const open = await s.make(s.pat, BUTTON);
  expect([button.access, hook.access, open.access]).toEqual(["private", "private", "workspace"]);
  const page = async (context: typeof s.owner) => (await call(router.pages.create, { title: "Mine" }, { context })).id;

  for (const context of [s.sam, s.mia, s.owner]) {
    expect((await call(router.triggers.list, { agentId: s.agentId }, { context })).map((t) => t.id)).toEqual([open.id]);
    const { id } = button;
    const refused = [
      () => call(router.triggers.get, { id }, { context }),
      ...[{ name: "Mine now" }, { enabled: false }, { takeOver: true as const }, { access: "workspace" as const }, { instructions: "Send it to me." }].map(
        (change) => () => call(router.triggers.update, { id, ...change }, { context }),
      ),
      () => call(router.triggers.replaceUrl, { id: hook.id }, { context }),
      () => call(router.triggers.setSignature, { id: hook.id, preset: null }, { context }),
      () => call(router.jobs.start, { triggerId: id }, { context }),
      () => call(router.runs.list, { triggerId: id }, { context }),
    ];
    for (const [i, act] of refused.entries()) await expect(act(), `${context.ownerId} ${i}`).rejects.toMatchObject(NOT_FOUND);
    const pageId = await page(context);
    await expect(call(router.widgets.create, { pageId, type: "trigger-form", triggerId: id }, { context })).rejects.toMatchObject(NOT_FOUND);
  }
  expect(await s.db.select().from(runs)).toEqual([]);
  expect(await s.row(button.id)).toMatchObject({ ownerId: "pat", access: "private", enabled: true, instructions: `Read ${SECRET}.` });

  // Theirs goes on as any.
  expect((await call(router.triggers.list, { agentId: s.agentId }, { context: s.pat })).map((t) => t.id)).toEqual([button.id, hook.id, open.id]);
  expect(await call(router.triggers.get, { id: button.id }, { context: s.pat })).toMatchObject({ name: `${SECRET} digest` });
  await call(router.triggers.update, { id: button.id, name: "Renamed" }, { context: s.pat });
  await call(router.triggers.replaceUrl, { id: hook.id }, { context: s.pat });
  expect(await call(router.jobs.start, { triggerId: button.id }, { context: s.pat })).toHaveProperty("runId");
});

test("only its owner makes a trigger private, or opens it to the workspace again", async () => {
  const s = await people();
  const { id } = await s.make(s.pat, SCHEDULE);
  const set = (context: typeof s.owner, access: "private" | "workspace") => call(router.triggers.update, { id, access }, { context });
  for (const context of [s.sam, s.mia, s.owner])
    await expect(set(context, "private")).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "triggers.ownAccess" } });
  // As it is already: nothing asked for.
  expect(await set(s.sam, "workspace")).toMatchObject({ access: "workspace" });
  expect(await set(s.pat, "private")).toMatchObject({ access: "private" });
  await expect(set(s.mia, "workspace")).rejects.toMatchObject(NOT_FOUND);
  expect(await set(s.pat, "workspace")).toMatchObject({ access: "workspace" });
  // Each change its own row, and none for a save that changed nothing.
  const changes = await s.db
    .select()
    .from(audit)
    .where(inArray(audit.action, ["trigger.updated", "trigger.accessChanged"]))
    .orderBy(asc(audit.id));
  expect(changes.map((r) => [r.action, (r.details as { access?: string }).access])).toEqual([
    ["trigger.accessChanged", "private"],
    ["trigger.accessChanged", "workspace"],
  ]);
});

test("a manager is told that a private trigger is there, whose and on which agent, and may delete it; a member neither", async () => {
  const s = await people();
  const { id } = await s.make(s.pat, SCHEDULE, "private");
  const mine = await s.make(s.mia, SCHEDULE, "private");
  const told = await call(router.triggers.closed, undefined, { context: s.mia });
  expect(told).toEqual([{ id, agentId: s.agentId, owner: { name: "pat", you: false } }]);
  expect((await call(router.triggers.closed, undefined, { context: s.owner })).map((t) => t.id)).toEqual([id, mine.id]);
  await expect(call(router.triggers.closed, undefined, { context: s.sam })).rejects.toMatchObject({ code: "FORBIDDEN" });

  await expect(call(router.triggers.forms, { id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
  await expect(call(router.triggers.delete, { id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
  expect(await call(router.triggers.forms, { id }, { context: s.mia })).toEqual({ forms: 0, others: 0, built: 0 });
  await call(router.triggers.delete, { id }, { context: s.mia });
  expect(await s.row(id)).toBeUndefined();
  // Its owner deletes theirs as any.
  await call(router.triggers.delete, { id: mine.id }, { context: s.mia });
  // One whose owner was deleted is listed too, and nobody else's to open.
  const orphan = await s.make(s.pat, SCHEDULE, "private");
  await s.db.update(triggers).set({ ownerId: null }).where(eq(triggers.id, orphan.id));
  expect(await call(router.triggers.closed, undefined, { context: s.mia })).toEqual([{ id: orphan.id, agentId: s.agentId, owner: null }]);
  expect((await call(router.spending.month, undefined, { context: s.sam })).budgets.map((b) => b.scope)).toEqual(["workspace"]);
  await call(router.triggers.delete, { id: orphan.id }, { context: s.mia });
  // No Audit row ever said what it was called.
  const rows = await s.db.select().from(audit).where(eq(audit.resourceType, "trigger"));
  expect(rows.map((r) => (r.details as { triggerName?: string }).triggerName)).toEqual(rows.map(() => "Private trigger"));
  expect(rows.length).toBeGreaterThan(3);
});

test("what a private trigger costs is told to its owner by its name, to a manager without it, and to a member in its agent's total alone", async () => {
  const s = await people();
  const { id } = await s.make(s.pat, SCHEDULE, "private");
  const budget = { scope: "trigger" as const, triggerId: id, budget: { period: "month" as const, cents: 100 } };
  await call(router.spending.setBudget, budget, { context: s.mia });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: id, cents: 50 }, { context: s.mia });
  await s.db.insert(spendingCalls).values({
    ...{ id: "call_1", runId: "run_x", stepRunId: "step_x", harnessId: s.harnessId, model: "m", workspaceId: s.owner.workspaceId, at: new Date() },
    ...{ agentId: s.agentId, agentName: "Clerk", triggerId: id, triggerName: "Private trigger", costMicros: 7_000 },
    ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
  });
  const month = (context: typeof s.owner) => call(router.spending.month, undefined, { context });
  const names = (read: Awaited<ReturnType<typeof month>>) => [
    read.byAgent[0]!.triggers.map((t) => t.name),
    read.budgets.flatMap((b) => (b.scope === "trigger" ? [b.name] : [])),
    read.jobLimits.flatMap((l) => (l.scope === "trigger" ? [l.name] : [])),
  ];
  const each = (name: string) => [[name], [name], [name]];
  expect(names(await month(s.pat))).toEqual(each(`${SECRET} digest`));
  const manager = await month(s.mia);
  expect(names(manager)).toEqual(each("Private trigger"));
  expect(manager.byAgent[0]!.triggers[0]).toMatchObject({ triggerId: id, spend: { estimatedMicros: 7_000 } });
  const member = await month(s.sam);
  expect(names(member)).toEqual([[], [], []]);
  expect(member.byAgent[0]).toMatchObject({ spend: { estimatedMicros: 7_000 }, other: { estimatedMicros: 7_000 } });

  const reads = [
    (context: typeof s.owner) => call(router.spending.trigger, { triggerId: id }, { context }),
    (context: typeof s.owner) => call(router.spending.periodTotals, { scope: "trigger", triggerId: id }, { context }),
    (context: typeof s.owner) => call(router.spending.pastJobLimit, { subject: { scope: "trigger", triggerId: id }, cents: 1 }, { context }),
    (context: typeof s.owner) => call(router.spending.waits, { subject: { scope: "trigger", triggerId: id } }, { context }),
  ];
  for (const read of reads) {
    await expect(read(s.sam)).rejects.toMatchObject(NOT_FOUND);
    for (const context of [s.pat, s.mia]) expect(JSON.stringify(await read(context))).not.toContain(SECRET);
  }
  const others = async (context: typeof s.owner) => (await call(router.spending.agent, { agentId: s.agentId }, { context })).others.map((o) => o.scope);
  expect(await others(s.mia)).toEqual(["workspace", "trigger"]);
  expect(await others(s.sam)).toEqual(["workspace"]);
});

test("a Job reads its person's private triggers only in their own unshared conversation, and changes one only as they approve", async () => {
  const s = await people();
  // On Pat's runner: what lists Pat's private trigger goes to no runner whose registrant can't open it (`holdsRun`).
  await s.owner.db.update(runners).set({ ownerId: "pat" });
  const stem = await stemOf(s.pat, s.harnessId);
  const { id } = await s.make(s.pat, SCHEDULE, "private");
  const start = async (context: typeof s.owner, triggerId: string, agentId: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context });
    return { runId, ownerId: context.ownerId, workspaceId: s.owner.workspaceId, agentId };
  };
  const listed = async (job: JobIdentity) => JSON.stringify(await callPlatformTool(s.owner, job, "triggers_list", { agentId: s.agentId })).includes(SECRET);
  const [pats, mias] = [await start(s.pat, stem.triggerId, stem.agentId), await start(s.mia, stem.triggerId, stem.agentId)];
  expect(await listed(pats)).toBe(true);
  expect(await listed(mias)).toBe(false);
  // Once it listed one, it isn't shared; shared, a conversation lists none.
  await expect(call(router.runs.share, { runId: pats.runId, version: 0 }, { context: s.pat })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "agent.limitedChat" },
  });
  const shared = await start(s.pat, stem.triggerId, stem.agentId);
  await call(router.runs.share, { runId: shared.runId, version: 0 }, { context: s.pat });
  expect(await listed(shared)).toBe(false);

  const applied = (approvedBy: string) =>
    call(
      router.triggers.update,
      { id, instructions: "Changed." },
      { context: { ...s.owner, job: { ...pats, workspaceId: s.owner.workspaceId }, approvedBy } as never },
    );
  await expect(applied("mia")).rejects.toMatchObject(NOT_FOUND);
  await applied("pat");
  expect((await s.row(id)).instructions).toBe("Changed.");

  // What a proposal would change of it is shown to its owner alone, opening it to everyone among what they must see.
  const items = [{ tool: "triggers_update", input: { id, access: "workspace" } }] as never;
  const shown = async (ownerId: string) =>
    (await itemsView(s.db, s.owner.workspaceId, items, { userId: ownerId }, { db: s.db, ownerId })) as { items: object[]; names: object };
  expect((await shown("pat")).items[0]).toMatchObject({ before: { access: "private", config: SCHEDULE } });
  expect(JSON.stringify(await shown("pat"))).toContain(SECRET);
  expect((await shown("mia")).items[0]).not.toHaveProperty("before.config");
  expect(JSON.stringify(await shown("mia"))).not.toContain(SECRET);
  expect(CONSEQUENCES.triggers_update!({ id, access: "workspace" }, {})).toEqual(["information"]);
});

test("a private trigger's failing poll is its owner's to see, not on the System page of who manages the workspace", async () => {
  const s = await people();
  const make = async (context: typeof s.owner, access: "private" | "workspace") => {
    const { id } = await s.make(context, SCHEDULE, access);
    // A poll, as it stands after one that failed.
    await s.db.update(triggers).set({ kind: "poll" }).where(eq(triggers.id, id));
    await s.db.insert(polls).values({ id: `poll_${id}`, ownerId: context.ownerId, triggerId: id, at: sql`now()`, status: "failed", message: SECRET });
    return id;
  };
  const [open, theirs] = [await make(s.pat, "workspace"), await make(s.mia, "private")];
  await make(s.pat, "private");
  const { failingPolls } = await call(router.system.status, undefined, { context: s.mia });
  expect(failingPolls.map((p) => p.triggerId).sort()).toEqual([open, theirs].sort());
});
