import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, organizationMembers, questions, roots, runLimits, runs, user, workspaceMembers } from "../db/schema.ts";
import { jobIdentity, ownerContext } from "../runners/test-support.ts";
import { addresseeOf } from "./addressee.ts";
import { escalationScopes } from "./discovery.ts";
import { LIMITS_SWEEP_MS, Scheduler } from "./scheduler.ts";
import { inScope, setTenancy, shared } from "../db/scope.ts";
import { ensureAssistant } from "../agents/builtin.ts";
import { router } from "../rpc/router.ts";
import { waitingOf } from "../questions/waiting.ts";

test("a run's question goes to its person; with none, to its agent's creator, then the organization's owner once the creator lost the workspace", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runId, agentId } = await jobIdentity(context);
  expect(await addresseeOf(db, runId)).toBe(context.ownerId);
  // An unattended Job: no person. Its agent was made by Bo, a member of the workspace.
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  await db.update(agents).set({ ownerId: "user_bo" }).where(eq(agents.id, agentId));
  await db.update(runs).set({ ownerId: null }).where(eq(runs.id, runId));
  expect(await addresseeOf(db, runId)).toBe("user_bo");
  // Removed from the workspace, kept in the organization: the organization's owner.
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bo"));
  expect(await addresseeOf(db, runId)).toBe(context.ownerId);
});

test("an archived person is gone for routing: their run's questions and those waiting on them go to whom comes next", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runId, agentId } = await jobIdentity(context);
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  await db.update(agents).set({ ownerId: "user_bo" }).where(eq(agents.id, agentId));
  await db.update(runs).set({ ownerId: "user_bo" }).where(eq(runs.id, runId));
  await db.insert(questions).values({
    id: "q_bo",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId,
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  expect(await addresseeOf(db, runId)).toBe("user_bo");
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_bo"));
  expect(await addresseeOf(db, runId)).toBe(context.ownerId);
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect(await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_bo"))).toEqual([{ addresseeId: context.ownerId }]);
});

test("what a Job of Stem's asks outside a conversation moves on as any agent's once its person is archived", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context },
  );
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  const { agentId } = await ensureAssistant(db, "user_bo", harness.id, workspaceId);
  await db.insert(runs).values({ id: "bos-job", workspaceId, ownerId: "user_bo", agentId, source: "agent", version: 0, status: "running" });
  await db.insert(questions).values({
    id: "q_job",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId: "bos-job",
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_bo"));
  expect(await addresseeOf(db, "bos-job")).toBe(context.ownerId);
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect(await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_job"))).toEqual([{ addresseeId: context.ownerId }]);
});

test("an archived person's conversation with any agent stays theirs; its checkpoint's Approval moves on", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { agentId } = await jobIdentity(context);
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  // Bo's chat with an ordinary agent made by the owner, and a run it consulted, which records no person.
  await db
    .insert(runs)
    .values({ id: "bos-chat", workspaceId, ownerId: "user_bo", agentId, source: "agent", conversationId: "bos-chat", version: 0, status: "running" });
  await db
    .insert(runs)
    .values({ id: "consulted", workspaceId, ownerId: null, agentId, source: "agent", conversationId: "bos-chat", version: 0, status: "running" });
  await db.insert(roots).values({ id: "root_bo", workspaceId, ownerId: "user_bo", kind: "chat", runId: "bos-chat", state: "paused" });
  const pending = (id: string, runId: string, rootId: string | null = null) =>
    db.insert(questions).values({
      id,
      ownerId: "user_bo",
      addresseeId: "user_bo",
      runId,
      rootId,
      placement: "notifications",
      kind: "approval",
      payload: { kind: "choice", questions: [] } as never,
      status: "pending",
    });
  await pending("q_chat", "bos-chat");
  await pending("q_consulted", "consulted");
  await pending("q_checkpoint", "bos-chat", "root_bo");
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_bo"));
  expect(await addresseeOf(db, "bos-chat")).toBe("user_bo");
  expect(await addresseeOf(db, "consulted")).toBe("user_bo");
  expect(await addresseeOf(db, "bos-chat", { checkpoint: true })).toBe(context.ownerId);
  // Only the Approval moves, once.
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect(await context.engine.sweepEscalations(new Date())).toBe(0);
  const addressees = await db.select({ id: questions.id, addresseeId: questions.addresseeId }).from(questions);
  expect(Object.fromEntries(addressees.map((q) => [q.id, q.addresseeId]))).toEqual({
    q_chat: "user_bo",
    q_consulted: "user_bo",
    q_checkpoint: context.ownerId,
  });
});

test("a run's question goes only to whom may open every restricted item it used, and stays with the organization's owner when nobody nearer may", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runId, agentId } = await jobIdentity(context);
  for (const id of ["user_bo", "user_cy"]) {
    await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
    await db.insert(organizationMembers).values({ organizationId, userId: id, role: "member" });
    await db.insert(workspaceMembers).values({ workspaceId, userId: id, role: "member" });
  }
  // Bo's Job used Cy's private agent: Bo may not open it, Cy, who made it, may.
  await db.update(runs).set({ ownerId: "user_bo" }).where(eq(runs.id, runId));
  await db.update(agents).set({ ownerId: "user_cy", access: "private" }).where(eq(agents.id, agentId));
  expect(await addresseeOf(db, runId)).toBe("user_bo");
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: agentId });
  expect(await addresseeOf(db, runId)).toBe("user_cy");
  // What waits on Bo moves on to Cy.
  await db.insert(questions).values({
    id: "q_bo",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId,
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  // Discovery names the workspace from ids alone (the run used restricted items), on the ticks that look at them; who may open it is checked there.
  const scopes = (limits: boolean) => inScope({ organizationId, workspaceId }, () => escalationScopes(db, new Date(), limits));
  expect((await scopes(true)).map((s) => s.workspaceId)).toEqual([workspaceId]);
  expect(await scopes(false)).toEqual([]);
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  const addressee = async () => (await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_bo")))[0]!.addresseeId;
  expect(await addressee()).toBe("user_cy");
  // Cy may open it: still named, and the sweep there leaves it with them.
  expect((await scopes(true)).map((s) => s.workspaceId)).toEqual([workspaceId]);
  expect(await context.engine.sweepEscalations(new Date())).toBe(0);
  expect(await addressee()).toBe("user_cy");
  // Cy gone from the workspace, nobody nearer may open it: the organization's owner, once, and there it stays.
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_cy"));
  expect(await addresseeOf(db, runId)).toBe(context.ownerId);
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect(await addressee()).toBe(context.ownerId);
  expect(await context.engine.sweepEscalations(new Date())).toBe(0);
  expect(await db.select().from(audit).where(eq(audit.action, "question.rerouted"))).toHaveLength(2);
});

test("a question of a run that used restricted items, waiting with whom may open them, is looked at again every few minutes, not every tick", async () => {
  const context = await ownerContext();
  const { db } = context;
  const { runId, agentId } = await jobIdentity(context);
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, agentId));
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: agentId });
  await db.insert(questions).values({
    id: "q_owner",
    ownerId: context.ownerId,
    addresseeId: context.ownerId,
    runId,
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  // Each pass in the workspaces its listing names, as an adapter that splits work runs it.
  setTenancy(db, {
    async each(d, scopes, work) {
      for (const scope of await scopes(d)) await inScope(scope, work);
    },
    forRun: (_d, _id, work) => work(),
  });
  onTestFinished(() => setTenancy(db, shared));
  const sweeps = vi.spyOn(context.engine, "sweepEscalations");
  let now = new Date("2026-11-05T10:00:00Z");
  const scheduler = new Scheduler(db, context.engine, { now: () => now });
  const tickAt = async (ms: number) => {
    now = new Date(Date.parse("2026-11-05T10:00:00Z") + ms);
    await scheduler.tick();
    return sweeps.mock.calls.length;
  };
  expect(await tickAt(0)).toBe(1);
  expect(await tickAt(15_000)).toBe(1);
  expect(await tickAt(LIMITS_SWEEP_MS - 1)).toBe(1);
  expect(await tickAt(LIMITS_SWEEP_MS)).toBe(2);
  expect((await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_owner")))[0]!.addresseeId).toBe(context.ownerId);
});

test("discovery names the workspace of a routed question asked apart by a run that used restricted items, which the sweep there moves on", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runId, agentId } = await jobIdentity(context);
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, agentId));
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: agentId });
  // Asked apart along the Job's chain (a call whose answer was lost), of Bo, who may not open the agent.
  await db.insert(questions).values({
    id: "q_apart",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId,
    placement: "notifications",
    kind: "question",
    apart: true,
    answerBy: new Date(Date.now() + 3_600_000),
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  const scopes = (limits: boolean) => inScope({ organizationId, workspaceId }, () => escalationScopes(db, new Date(), limits));
  expect((await scopes(true)).map((s) => s.workspaceId)).toEqual([workspaceId]);
  expect(await scopes(false)).toEqual([]);
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect((await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_apart")))[0]!.addresseeId).not.toBe("user_bo");
});

test("a question whose run's person lost access to what it used goes to the organization's owner, who sees nothing of it if they may not open it either", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runId, agentId } = await jobIdentity(context);
  for (const id of ["user_bo", "user_cy"]) {
    await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
    await db.insert(organizationMembers).values({ organizationId, userId: id, role: "member" });
    await db.insert(workspaceMembers).values({ workspaceId, userId: id, role: "member" });
  }
  // Bo's Job used Bo's own private agent; it was handed to Cy since, who then left the workspace.
  await db.update(runs).set({ ownerId: "user_bo" }).where(eq(runs.id, runId));
  await db.update(agents).set({ ownerId: "user_bo", access: "private" }).where(eq(agents.id, agentId));
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: agentId });
  await db.insert(questions).values({
    id: "q_bo",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId,
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [{ question: "Pay 9?", header: "Pay", multiSelect: false, options: [{ label: "Yes", description: "" }] }] } as never,
    status: "pending",
  });
  expect(await waitingOf(db, "user_bo", workspaceId)).toMatchObject({ count: 1 });
  await db.update(agents).set({ ownerId: "user_cy" }).where(eq(agents.id, agentId));
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_cy"));
  expect(await waitingOf(db, "user_bo", workspaceId)).toMatchObject({ count: 0 });
  expect(await context.engine.sweepEscalations(new Date())).toBe(1);
  expect((await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_bo")))[0]!.addresseeId).toBe(context.ownerId);
  expect(await context.engine.sweepEscalations(new Date())).toBe(0);
  // Theirs, it is neither listed, counted nor answered.
  expect(await waitingOf(db, context.ownerId, workspaceId)).toMatchObject({ count: 0 });
  expect((await call(router.questions.list, { status: "all" }, { context })).map((q: { id: string }) => q.id)).not.toContain("q_bo");
  await expect(
    call(router.questions.answer, { questionId: "q_bo", answer: { kind: "choice", answers: { "Pay 9?": "Yes" } } }, { context }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a conversation's own question stays with its person whatever its run used; its checkpoint's Approval goes to who may open it all", async () => {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { agentId } = await jobIdentity(context);
  for (const id of ["user_bo", "user_cy"]) {
    await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
    await db.insert(organizationMembers).values({ organizationId, userId: id, role: "member" });
    await db.insert(workspaceMembers).values({ workspaceId, userId: id, role: "member" });
  }
  await db
    .insert(runs)
    .values({ id: "bos-chat", workspaceId, ownerId: "user_bo", agentId, source: "agent", conversationId: "bos-chat", version: 0, status: "running" });
  await db.insert(roots).values({ id: "root_bo", workspaceId, ownerId: "user_bo", kind: "chat", runId: "bos-chat", state: "paused" });
  for (const [id, rootId] of [
    ["q_chat", null],
    ["q_checkpoint", "root_bo"],
  ] as const)
    await db.insert(questions).values({
      id,
      ownerId: "user_bo",
      addresseeId: "user_bo",
      runId: "bos-chat",
      rootId,
      placement: "notifications",
      kind: "approval",
      payload: { kind: "choice", questions: [] } as never,
      status: "pending",
    });
  // The chat used Cy's private agent, which Bo may not open.
  await db.update(agents).set({ ownerId: "user_cy", access: "private" }).where(eq(agents.id, agentId));
  await db.insert(runLimits).values({ runId: "bos-chat", itemType: "agent", itemId: agentId });
  expect(await waitingOf(db, "user_bo", workspaceId)).toMatchObject({ count: 1 });
  expect(await context.engine.checkEscalation("q_chat", { type: "scheduler" })).toBe("user_bo");
  expect(await context.engine.checkEscalation("q_checkpoint", { type: "scheduler" })).toBe("user_cy");
});
