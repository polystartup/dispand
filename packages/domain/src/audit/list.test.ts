import { call, ORPCError } from "@orpc/server";
import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { runners, runs, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, emptyContext, jobIdentity, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { AUDIT_PAGE, listAudit } from "./list.ts";
import { recordAudit } from "./record.ts";

test("audit.list pages newest first, and filters by Job and by action family", async () => {
  const context = await ownerContext();
  const { ownerId } = context;
  const write = (jobId: string, action: "job.created" | "job.started" | "job.finished", n = 1) =>
    Promise.all(
      Array.from({ length: n }, () =>
        recordAudit(context.db, {
          workspaceId: context.workspaceId,
          ownerId,
          actor: { type: "job", runId: jobId },
          agentId: "agent_1",
          jobId,
          action,
          resource: { type: "job", id: jobId },
        }),
      ),
    );
  await write("run_1", "job.created", 60);
  await write("run_2", "job.started", 3);
  await write("run_2", "job.finished");

  const first = await call(router.audit.list, {}, { context });
  expect(first.rows).toHaveLength(AUDIT_PAGE);
  expect(first.next).toBeTruthy();
  const second = await call(router.audit.list, { cursor: first.next! }, { context });
  expect(second.rows).toHaveLength(64 - AUDIT_PAGE);
  expect(second.next).toBeNull();
  const all = [...first.rows, ...second.rows];
  // Every row once, newest first.
  expect(new Set(all.map((r) => r.id)).size).toBe(64);
  const keys = all.map((r) => `${r.at}|${r.id}`);
  expect(keys).toEqual([...keys].sort().reverse());
  expect(all[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

  expect((await call(router.audit.list, { jobId: "run_2" }, { context })).rows.map((r) => r.action).sort()).toEqual([
    "job.finished",
    "job.started",
    "job.started",
    "job.started",
  ]);
  expect((await call(router.audit.list, { jobId: "run_2", action: "job.started" }, { context })).rows).toHaveLength(3);
  expect((await call(router.audit.list, { action: "job" }, { context })).rows).toHaveLength(AUDIT_PAGE);
  expect((await call(router.audit.list, { action: "question" }, { context })).rows).toEqual([]);
  expect((await call(router.audit.list, { actorType: "user" }, { context })).rows).toEqual([]);
  expect(
    (await call(router.audit.list, { actorType: "job", agentId: "agent_1", resourceType: "job", resourceId: "run_2", result: "ok" }, { context })).rows,
  ).toHaveLength(4);
  expect((await call(router.audit.list, { to: new Date(0).toISOString() }, { context })).rows).toEqual([]);
});

test("another workspace's rows never appear, a member's do, and a forged cursor is a bad request", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  await db.insert(user).values({ id: "user_other", name: "Bob", email: "bob@example.com" });
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await recordAudit(db, {
    workspaceId: "ws_b",
    ownerId: context.ownerId,
    actor: { type: "scheduler" },
    action: "job.skipped",
    resource: { type: "trigger", id: "trg_b" },
  });
  await recordAudit(db, {
    workspaceId,
    ownerId: "user_other",
    actor: { type: "user", userId: "user_other" },
    action: "profile.updated",
    resource: { type: "user", id: "user_other" },
  });
  // The procedure serves a one-workspace install for now: B's rows are read the way a pass of A would.
  const listed = await listAudit(db, context.ownerId, workspaceId, {});
  expect(listed.rows.map((r) => [r.resourceId, r.actorName, r.byYou])).toEqual([["user_other", "Bob", false]]);
  expect((await listAudit(db, context.ownerId, "ws_b", {})).rows.map((r) => r.resourceId)).toEqual(["trg_b"]);
  await db.delete(workspaces).where(eq(workspaces.id, "ws_b"));
  expect((await call(router.audit.list, {}, { context })).rows.map((r) => r.resourceId)).toEqual(["user_other"]);
  const forged = Buffer.from(JSON.stringify({ at: "now()); drop table audit; --", id: "x" })).toString("base64url");
  await expect(call(router.audit.list, { cursor: forged }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.audit.list, { action: "job.deleted" }, { context })).rejects.toBeInstanceOf(ORPCError);
});

test("deleting a person keeps their rows, with no name", async () => {
  const context = await ownerContext();
  await context.db.insert(user).values({ id: "user_other", name: "Bob", email: "bob@example.com" });
  await recordAudit(context.db, {
    workspaceId: context.workspaceId,
    ownerId: "user_other",
    actor: { type: "user", userId: "user_other" },
    action: "profile.updated",
    resource: { type: "user", id: "user_other" },
  });
  await context.db.delete(user).where(eq(user.id, "user_other"));
  const [row] = (await call(router.audit.list, {}, { context })).rows;
  expect(row).toMatchObject({ ownerId: null, actor: { type: "user", userId: "user_other" }, actorName: null, byYou: false });
});

test("audit.list and audit.traceUrl need the owner's session; the trace URL is the server's setting", async () => {
  const anonymous = await emptyContext();
  await expect(call(router.audit.list, {}, { context: anonymous })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const context = await ownerContext();
  expect(await call(router.audit.traceUrl, undefined, { context })).toEqual({ traceUrl: null });
  expect(await call(router.audit.traceUrl, undefined, { context: { ...context, traceUrl: "https://traces.example.com/{traceId}" } })).toEqual({
    traceUrl: "https://traces.example.com/{traceId}",
  });
});

test("rows that share their time list in the order they were written", async () => {
  const context = await ownerContext();
  const { ownerId } = context;
  const write = (db: Parameters<typeof recordAudit>[0], item: number) =>
    recordAudit(db, {
      workspaceId: context.workspaceId,
      ownerId,
      actor: { type: "job", runId: "run_1" },
      agentId: "agent_1",
      jobId: "run_1",
      action: "platform.call",
      resource: { type: "row" },
      details: { item },
    });
  // In one transaction, as one change records several rows: every row has the same `at`. Started
  // together, so each row's id is made within the same millisecond as the next, as on a fast machine.
  await context.db.transaction((tx) => Promise.all(Array.from({ length: 50 }, (_, item) => write(tx, item))));
  // Then each in its own transaction, one after the other. Written together on a pool, they would
  // list in the order the server ran them, not the order they were started.
  for (let item = 50; item < 100; item++) await write(context.db, item);
  const first = await call(router.audit.list, { jobId: "run_1" }, { context });
  const second = await call(router.audit.list, { jobId: "run_1", cursor: first.next! }, { context });
  expect([...first.rows, ...second.rows].map((r) => r.details.item)).toEqual(Array.from({ length: 100 }, (_, i) => 99 - i));
});

test("a row of the built-in agent shows its name", async () => {
  const context = await ownerContext();
  const { ownerId } = context;
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const { agentId } = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  await recordAudit(context.db, {
    workspaceId: context.workspaceId,
    ownerId,
    actor: { type: "job", runId: "run_1" },
    agentId,
    jobId: "run_1",
    action: "job.started",
    resource: { type: "job", id: "run_1" },
  });
  const [row] = (await call(router.audit.list, {}, { context })).rows;
  expect(row).toMatchObject({ agentName: "Stem" });
});

test("the Budgets family lists budget rows only", async () => {
  const context = await ownerContext();
  const base = { workspaceId: context.workspaceId, ownerId: null, agentId: null } as const;
  await recordAudit(context.db, {
    ...base,
    actor: { type: "scheduler" },
    action: "budget.reached",
    resource: { type: "budget" },
    details: { scope: "workspace", limit: 5000, spent: 5000 },
  });
  await recordAudit(context.db, {
    ...base,
    actor: { type: "scheduler" },
    action: "job.paused",
    resource: { type: "job" },
    details: { reason: "budget", scope: "workspace" },
  });
  await recordAudit(context.db, { ...base, actor: { type: "scheduler" }, action: "job.skipped", resource: { type: "trigger", id: "trg_1" } });
  expect((await call(router.audit.list, { action: "budget" }, { context })).rows.map((r) => r.action)).toEqual(["budget.reached"]);
  expect((await call(router.audit.list, { resourceType: "budget" }, { context })).rows.map((r) => r.action)).toEqual(["budget.reached"]);
});

test("a price's row names its model to every manager and to a Job, whoever set it and whatever agent uses it", async () => {
  const owner = await ownerContext();
  const max = await personContext(owner, "max", "manager");
  const cloud = { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud as never, { context: owner });
  const $1 = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
  for (const model of ["no-agents", "m"]) await call(router.spending.setPrice, { harnessId: harness.id, model, price: $1 }, { context: owner });
  const prices = async (context: typeof owner | (typeof owner & { job: Awaited<ReturnType<typeof jobIdentity>> })) =>
    (await call(router.audit.list, { action: "budget.set" }, { context })).rows.map((r) => [r.details?.model, r.details?.inputPrice]);
  await call(router.spending.setPrice, { harnessId: harness.id, model: "no-agents", price: null }, { context: owner });
  for (const reader of [owner, max, { ...owner, job: await jobIdentity(owner) }])
    expect(await prices(reader)).toEqual([
      ["no-agents", undefined],
      ["m", 1e6],
      ["no-agents", 1e6],
    ]);
});

test("a Job's list leaves out the rows of runs it can't read, a private conversation's and what it consulted; their manager sees them", async () => {
  const owner = await ownerContext();
  const { db, workspaceId, ownerId } = owner;
  // A manager's button Job, in no conversation: it reads neither the manager's chat nor what the chat consulted.
  const identity = await jobIdentity(owner);
  const job = { ...owner, job: identity };
  const run = (id: string, conversationId: string | null) =>
    db.insert(runs).values({ id, workspaceId, ownerId, agentId: identity.agentId, source: "agent", version: 0, status: "running", conversationId });
  await run("the_chat", "the_chat");
  await run("the_consulted", "the_chat");
  await run("the_job", null);
  const row = (id: string, values: Partial<Parameters<typeof recordAudit>[1]>) =>
    recordAudit(db, { workspaceId, ownerId, actor: { type: "user", userId: ownerId }, action: "job.created", resource: { type: "agent", id }, ...values });
  await row("by_job_id", { action: "job.finished", jobId: "the_chat" });
  await row("by_actor", { actor: { type: "job", runId: "the_consulted" } });
  await row("the_chat", { resource: { type: "job", id: "the_chat" } });
  await row("by_details", { action: "consult.ended", resource: { type: "consult", id: "by_details" }, details: { consultedJobId: "the_consulted" } });
  await row("gone", { jobId: "run_gone" });
  // Fired by a trigger whose agent was deleted since: its Job is still the workspace's.
  await row("workspace_job", { jobId: "the_job", actor: { type: "agent", agentId: "agent_gone" } });
  await row("plain", {});
  const ids = async (context: typeof owner) => (await call(router.audit.list, {}, { context })).rows.map((r) => r.resourceId);
  const seen = await ids(job);
  expect(seen).toContain("workspace_job");
  expect(seen).toContain("plain");
  // "gone": a deleted person's conversation, erased while its rows stay.
  for (const hidden of ["by_job_id", "by_actor", "the_chat", "by_details", "gone"]) expect(seen).not.toContain(hidden);
  // A manager reading the Audit as a person sees each, by its ids.
  for (const id of ["by_job_id", "by_actor", "the_chat", "by_details", "gone", "workspace_job", "plain"]) expect(await ids(owner)).toContain(id);
  // The daily counts a Job reads count what its list gives.
  const day = new Date().toISOString().slice(0, 10);
  const finished = async (context: typeof owner) =>
    (await call(router.audit.daily, { from: day, to: day, timeZone: "UTC" }, { context })).days.reduce((n, d) => n + d.counts.jobsFinished, 0);
  expect([await finished(owner), await finished(job)]).toEqual([1, 0]);
});

test("a Job's list has every agent's budgets, its triggers' and what it did unattended, Stem's too, as the people who manage the workspace read it", async () => {
  const owner = await ownerContext();
  const max = await personContext(owner, "max", "manager");
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const stem = await stemOf(max, harness.id);
  const shared = await jobIdentity(owner);
  const own = await jobIdentity(max, stem.agentId);
  const budget = { period: "day", cents: 4242 } as const;
  await call(router.spending.setBudget, { scope: "agent", agentId: stem.agentId, budget }, { context: max });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: stem.reviewId, cents: 4242 }, { context: max });
  await call(router.spending.setBudget, { scope: "agent", agentId: shared.agentId, budget: { period: "day", cents: 100 } }, { context: owner });
  const row = { workspaceId: owner.workspaceId, ownerId: null, agentId: null, actor: { type: "scheduler" }, resource: { type: "budget" } } as const;
  // A trigger's reached budget names no agent.
  await recordAudit(owner.db, { ...row, action: "budget.reached", details: { scope: "trigger", triggerId: stem.reviewId, limit: 4242 } });
  await recordAudit(owner.db, { ...row, action: "budget.reached", details: { scope: "workspace", limit: 5000 } });
  // A review that didn't start, as the scheduler records it.
  const skipped = (agentId: string, triggerId: string) =>
    recordAudit(owner.db, {
      ...{ workspaceId: owner.workspaceId, ownerId: null, actor: { type: "agent", agentId }, action: "job.skipped" },
      ...{ resource: { type: "trigger", id: triggerId }, details: { triggerId, triggerName: "Review", agentId, firing: "schedule" } },
    });
  await skipped(stem.agentId, stem.reviewId);
  await skipped(shared.agentId, "trg_gone");
  const read = async (context: typeof owner & { job?: typeof shared }) => {
    const { rows } = await call(router.audit.list, { action: "budget" }, { context });
    return rows.map((r) => r.details?.after ?? r.details?.limit);
  };
  const skips = async (context: typeof owner & { job?: typeof shared }) =>
    (await call(router.audit.list, { action: "job.skipped" }, { context })).rows.map((r) => r.resourceId);
  for (const context of [owner, max, { ...owner, job: shared }, { ...max, job: own }]) {
    expect((await read(context)).filter((cents) => cents === 4242)).toHaveLength(3);
    expect(await skips(context)).toEqual(["trg_gone", stem.reviewId]);
  }
});

test("rows about another person's Private runner or harness stay with them and who oversees, deleted or not", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "member");
  await personContext(context, "sam", "member");
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, runnerId));
  const fields = { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default", access: "private" } as const;
  const harness = await call(router.harnesses.create, fields, { context: pat });
  const about = async (viewer: string) =>
    (await listAudit(context.db, viewer, context.workspaceId, {})).rows.filter(
      (r) => r.resourceId === harness.id || (r.details as { runnerId?: string }).runnerId === runnerId,
    ).length;
  expect(await about("sam")).toBe(0);
  // Not who registered the runner here: its row's actor reads it.
  expect(await about("pat")).toBe(1);
  expect(await about(context.ownerId)).toBe(2);
  // A manager deletes it: still its owner's to read, and never sam's.
  await call(router.harnesses.delete, { id: harness.id }, { context });
  expect(await about("sam")).toBe(0);
  expect(await about("pat")).toBe(2);
  // Who registered a Workspace runner shows to them alone, as its dialog names them; one deleted before deletions said their access, to no one.
  const shared = await runnerWithClis(context, "Shared");
  const registered = async (viewer: string) =>
    (await listAudit(context.db, viewer, context.workspaceId, { action: "workspace.runnerRegistered" })).rows.filter(
      (r) => (r.details as { runnerId?: string }).runnerId === shared.runnerId,
    ).length;
  expect([await registered("sam"), await registered(context.ownerId)]).toEqual([0, 1]);
  // Nor who made one the workspace's: only its registrant does while it is Private.
  await recordAudit(context.db, {
    workspaceId: context.workspaceId,
    ownerId: "pat",
    actor: { type: "user", userId: "pat" },
    action: "workspace.runnerAccessChanged",
    resource: { type: "workspace", id: context.workspaceId },
    details: { runnerId: shared.runnerId, access: "workspace" },
  });
  const changed = async (viewer: string) => (await listAudit(context.db, viewer, context.workspaceId, { action: "workspace.runnerAccessChanged" })).rows.length;
  expect([await changed("sam"), await changed("pat"), await changed(context.ownerId)]).toEqual([0, 1, 1]);
  await recordAudit(context.db, {
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    actor: { type: "user", userId: context.ownerId },
    action: "harness.updated",
    resource: { type: "harness", id: "harness_gone" },
    details: { harnessKind: "anthropic" },
  });
  const gone = async (viewer: string) =>
    (await listAudit(context.db, viewer, context.workspaceId, {})).rows.filter((r) => r.resourceId === "harness_gone").length;
  expect(await gone("sam")).toBe(0);
});

test("a Private runner's rename names its owner to them and who oversees alone, even once it is shared", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "member");
  await personContext(context, "sam", "member");
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, runnerId));
  await call(router.runners.update, { runnerId, name: "Pat's box" }, { context: pat });
  await context.db.update(runners).set({ access: "workspace" }).where(eq(runners.id, runnerId));
  const renamed = async (viewer: string) => (await listAudit(context.db, viewer, context.workspaceId, { action: "workspace.runnerRenamed" })).rows.length;
  expect([await renamed("sam"), await renamed("pat"), await renamed(context.ownerId)]).toEqual([0, 1, 1]);
});
