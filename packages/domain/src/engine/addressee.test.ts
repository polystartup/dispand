import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, organizationMembers, questions, roots, runs, user, workspaceMembers } from "../db/schema.ts";
import { jobIdentity, ownerContext } from "../runners/test-support.ts";
import { addresseeOf } from "./addressee.ts";
import { ensureAssistant } from "../agents/builtin.ts";
import { router } from "../rpc/router.ts";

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

test("an archived person's Assistant chat stays theirs: its questions go to no one else", async () => {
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
  await db.insert(runs).values({ id: "bos-chat", workspaceId, ownerId: "user_bo", agentId, source: "agent", version: 0, status: "running" });
  await db.insert(questions).values({
    id: "q_chat",
    ownerId: "user_bo",
    addresseeId: "user_bo",
    runId: "bos-chat",
    placement: "chat",
    kind: "question",
    payload: { kind: "choice", questions: [] } as never,
    status: "pending",
  });
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "user_bo"));
  expect(await addresseeOf(db, "bos-chat")).toBe("user_bo");
  expect(await context.engine.sweepEscalations(new Date())).toBe(0);
  expect(await db.select({ addresseeId: questions.addresseeId }).from(questions).where(eq(questions.id, "q_chat"))).toEqual([{ addresseeId: "user_bo" }]);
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
  // Its person deleted, it asks no one, the creator and the owner included.
  await db.update(runs).set({ ownerId: null }).where(eq(runs.id, "bos-chat"));
  await expect(addresseeOf(db, "bos-chat")).rejects.toThrow("asks no one");
  await expect(addresseeOf(db, "consulted")).rejects.toThrow("asks no one");
  expect(await addresseeOf(db, "bos-chat", { checkpoint: true })).toBe(context.ownerId);
});
