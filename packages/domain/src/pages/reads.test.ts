import { call } from "@orpc/server";
import { expect, test } from "vitest";
import type { Db } from "../db/client.ts";
import { eq } from "drizzle-orm";
import { agents, questions, runs, spending, spendingCalls, teamMembers, teamPermissions, teams } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { recordAudit } from "../audit/record.ts";
import { buildPage } from "./build.ts";
import type { Powers } from "./powers.ts";

// What a page reads of Dispand itself: only what its schema says, and never anything private, the opener's own included.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Order drafter", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Panel", code: "<p>Panel</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const [pat, mia, rae] = [
    await personContext(owner, "pat", "member"),
    await personContext(owner, "mia", "manager"),
    await personContext(owner, "rae", "reader"),
  ];
  const jobs = (id: string, context: typeof owner, input: Record<string, unknown> = {}) =>
    call(router.pages.use, { id, version: 1, call: "jobs_list", input }, { context }) as Promise<{ id: string }[]>;
  return { owner, agent, page, pat, mia, rae, jobs };
}

/** A Job of `agentId` started by `ownerId`, with words a page must never get: what it was told and why it failed. */
async function jobOf(db: Db, workspaceId: string, ownerId: string, id: string, more: Partial<typeof runs.$inferInsert> = {}) {
  const createdAt = new Date(`2026-03-01T10:0${(await db.$count(runs)) % 10}:00Z`);
  await db
    .insert(runs)
    .values({ id, workspaceId, ownerId, source: "agent", version: 1, status: "failed", createdAt, error: "the secret row says no", ...more });
}

test("a member's page lists the workspace's Jobs, whoever started them: ids, names, status, cause, times and what waits, and no words", async () => {
  const s = await setup();
  const here = s.owner.workspaceId;
  await jobOf(s.owner.db, here, "mia", "run_scheduled", {
    agentId: s.agent.id,
    status: "waiting",
    cause: { kind: "schedule", scheduledFor: "2026-03-01T10:00:00Z", depth: 0 },
    def: { secret: "the instructions" } as never,
  });
  await s.owner.db.insert(questions).values(
    ["q_1", "q_2", "q_apart"].map((id) => ({
      id,
      runId: "run_scheduled",
      ownerId: "mia",
      placement: "notifications" as const,
      kind: "approval" as const,
      payload: { text: "the question's words" } as never,
      status: "pending" as const,
      apart: id === "q_apart",
    })),
  );
  const id = await s.page({ seeJobs: true });
  const listed = await s.jobs(id, s.pat, { madeUp: 1 });
  expect(listed).toEqual([
    {
      id: "run_scheduled",
      agentId: s.agent.id,
      agentName: "Order drafter",
      triggerId: null,
      status: "waiting",
      cause: "schedule",
      createdAt: expect.any(Date),
      finishedAt: null,
      waiting: 2,
      mine: false,
    },
  ]);
  expect(JSON.stringify(listed)).not.toMatch(/secret|words|instructions/);
  expect(await s.jobs(id, s.pat, { status: "failed" })).toEqual([]);
  expect(await s.jobs(id, s.pat, { agentId: "agent_other" })).toEqual([]);
});

test("a page lists no Job of a conversation, the opener's own or shared, nor one marked for managers, even to a manager or the owner", async () => {
  const s = await setup();
  const { a, b } = await secondWorkspace(s.owner);
  const here = s.owner.workspaceId;
  // A chat, shared or not, and what it consulted; a private agent's or private trigger's Job is in its owner's conversation too.
  for (const person of ["pat", "mia", s.owner.ownerId])
    for (const sharedAt of [null, new Date()]) {
      const chat = `chat_${person}_${sharedAt ? "shared" : "private"}`;
      await jobOf(s.owner.db, here, person, chat, { conversationId: chat, sharedAt });
      await jobOf(s.owner.db, here, person, `${chat}_consulted`, { conversationId: chat });
    }
  await jobOf(s.owner.db, here, "mia", "run_marked", { managersOnly: true });
  await jobOf(s.owner.db, here, "pat", "run_workflow", { source: "workflow" });
  await jobOf(s.owner.db, b.workspaceId, s.owner.ownerId, "run_elsewhere");
  await jobOf(s.owner.db, here, "pat", "run_workspace");
  const id = await s.page({ seeJobs: true });
  // The owner may open the other workspace too: `a` names this one.
  for (const context of [s.pat, s.mia, a]) expect((await s.jobs(id, context)).map((j) => j.id)).toEqual(["run_workspace"]);
});

test("a reader is refused the Jobs, and a page that doesn't declare them reads none", async () => {
  const s = await setup();
  await jobOf(s.owner.db, s.owner.workspaceId, "pat", "run_workspace");
  await expect(s.jobs(await s.page({ seeJobs: true }), s.rae)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
  await expect(s.jobs(await s.page({ read: "all" }), s.pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });
  await expect(s.jobs(await s.page({ seeJobs: true }), s.pat, { status: "lost" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a page reads the month's spend by agent as a member does: their own private agents' work in one unnamed line, another's in the total alone, even to a manager", async () => {
  const s = await setup();
  const here = s.owner.workspaceId;
  const digest = await call(
    router.agents.create,
    { name: "SECRET digest", harnessId: (await s.owner.db.select({ id: agents.harnessId }).from(agents))[0]!.id, systemPrompt: "" },
    { context: s.owner },
  );
  await s.owner.db.update(agents).set({ access: "private", ownerId: "pat" }).where(eq(agents.id, digest.id));
  const spent = (id: string, more: Partial<typeof spendingCalls.$inferInsert>) =>
    s.owner.db.insert(spendingCalls).values({
      ...{ id, runId: `run_${id}`, stepRunId: `step_${id}`, model: "m", workspaceId: here, at: new Date(), costMicros: 1_000 },
      ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
      ...more,
    });
  await spent("drafted", { agentId: s.agent.id, agentName: "Order drafter", costMicros: 7_000 });
  await spent("planned", { agentId: s.agent.id, agentName: "Order drafter", costMicros: 3_000, planLogin: true });
  await spent("digested", { agentId: digest.id, agentName: "Private agent", costMicros: 5_000 });
  // Deleted while private, whatever it was called before; one on a person's own subscription, which costs nothing.
  await spent("gone", { agentId: "agent_gone", agentName: "Private agent", costMicros: 1_000 });
  await spent("gone_before", { agentId: "agent_gone", agentName: "SECRET old name", costMicros: 2_000 });
  await spent("own", { agentId: s.agent.id, agentName: "Order drafter", costMicros: 90_000, personal: true });
  // A workspace agent since deleted, by the name its calls recorded; and calls of no agent.
  await spent("retired", { agentId: "agent_retired", agentName: "Old reporter", costMicros: 4_000 });
  await spent("loose", { costMicros: 500 });
  const { a, b } = await secondWorkspace(s.owner);
  await spent("elsewhere", { workspaceId: b.workspaceId, costMicros: 80_000 });
  // The month's ledger, as recording those calls settles it: what isn't on a person's own subscription, here.
  const hour = 3_600_000;
  await s.owner.db.insert(spending).values({
    ...{ id: "spending_month", workspaceId: here, scope: "workspace", period: "month", settledMicros: 22_500 },
    ...{ periodStart: new Date(Date.now() - hour), periodEnd: new Date(Date.now() + hour) },
  });
  const id = await s.page({ seeSpending: true });
  // The owner may open the other workspace too: `a` names this one.
  const drafter = { agentId: s.agent.id, name: "Order drafter", private: false, estimatedMicros: 7_000, subscriptionMicros: 3_000 };
  const retired = { agentId: null, name: "Old reporter", private: false, estimatedMicros: 4_000, subscriptionMicros: 0 };
  const loose = { agentId: null, name: null, private: false, estimatedMicros: 500, subscriptionMicros: 0 };
  const seen = new Map([
    // Pat's own private agent, unnamed.
    [s.pat, [drafter, { agentId: null, name: null, private: true, estimatedMicros: 5_000, subscriptionMicros: 0 }, retired, loose]],
    [s.mia, [drafter, retired, loose]],
    [a, [drafter, retired, loose]],
  ]);
  for (const [context, agentLines] of seen) {
    const read = (await call(router.pages.use, { id, version: 1, call: "spending_month", input: {} }, { context })) as { month: object; agents: object[] };
    expect(read.agents).toEqual(agentLines);
    expect(Object.keys(read.month).sort()).toEqual(["end", "estimatedMicros", "limitMicros", "reached", "start", "subscriptionMicros"]);
    // Whatever the lines leave out is in the total.
    expect(read.month).toMatchObject({ estimatedMicros: 19_500, subscriptionMicros: 3_000, limitMicros: 50_000_000, reached: false });
    expect(JSON.stringify(read)).not.toMatch(/SECRET|pat|agent_gone/);
  }
  await expect(call(router.pages.use, { id, version: 1, call: "spending_month", input: {} }, { context: s.rae })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workspace.readOnly" },
  });
  await expect(
    call(router.pages.use, { id: await s.page({ seeJobs: true }), version: 1, call: "spending_month", input: {} }, { context: s.pat }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.notAllowed" },
  });
});

test("a page with manager rights reads the Audit as its manager does, never people's sign-ins, and nothing for a member", async () => {
  const s = await setup();
  const at = { workspaceId: s.owner.workspaceId, ownerId: s.pat.ownerId, actor: { type: "user" as const, userId: s.pat.ownerId }, jobId: null };
  await recordAudit(s.owner.db, { ...at, action: "profile.signedIn", resource: { type: "user", id: s.pat.ownerId }, result: "ok", details: {} });
  await recordAudit(s.owner.db, { ...at, action: "page.used", resource: { type: "page", id: "page_x" }, result: "refused", details: { tool: "jobs_stop" } });
  const id = await s.page({ readAudit: true });
  const read = (context: typeof s.owner, input: Record<string, unknown> = {}) =>
    call(router.pages.use, { id, version: 1, call: "audit_list", input }, { context });
  const { rows } = (await read(s.mia, { actorType: "user" })) as { rows: { action: string; actorName: string | null; details: object }[] };
  expect(rows.map((r) => r.action)).toContain("page.used");
  expect(rows.map((r) => r.action)).not.toContain("profile.signedIn");
  expect(rows.find((r) => r.action === "page.used")).toMatchObject({ actorName: expect.any(String), details: { tool: "jobs_stop" } });
  await expect(read(s.pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  await expect(read(s.mia, { cursor: "invalid" })).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "audit.badCursor" } });
});

test("a page's Audit is read by a member who holds Read the Audit, and not by one who holds another permission", async () => {
  const s = await setup();
  const id = await s.page({ readAudit: true });
  const read = () => call(router.pages.use, { id, version: 1, call: "audit_list", input: {} }, { context: s.pat });
  await s.owner.db.insert(teams).values({ id: "team_fin", workspaceId: s.owner.workspaceId, name: "Finance" });
  await s.owner.db.insert(teamMembers).values({ teamId: "team_fin", userId: s.pat.ownerId });
  await s.owner.db.insert(teamPermissions).values({ teamId: "team_fin", permission: "budgets" });
  await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  await s.owner.db.insert(teamPermissions).values({ teamId: "team_fin", permission: "audit" });
  // A permission never opens a table only managers open: its Audit rows stay the managers'.
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: s.owner });
  const ids = async (context: typeof s.owner) =>
    ((await call(router.pages.use, { id, version: 1, call: "audit_list", input: {} }, { context })) as { rows: { resourceId: string | null }[] }).rows.map(
      (r) => r.resourceId,
    );
  const orders = await call(router.tables.create, { name: "Orders" }, { context: s.owner });
  for (const managersOnly of [true, false]) await call(router.tables.setManagersOnly, { id: orders.id, managersOnly }, { context: s.owner });
  expect(await ids(s.mia)).toContain(salaries.id);
  expect(await ids(s.pat)).not.toContain(salaries.id);
  // An open table's rows are theirs to read (who registered a runner or harness stays with who oversees).
  expect(await ids(s.pat)).toContain(orders.id);
});
