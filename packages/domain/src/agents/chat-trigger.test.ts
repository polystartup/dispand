import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, triggers, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { ensureChat } from "./chat-trigger.ts";

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(router.agents.create, { name: "Spec Writer", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  return { owner, harness, agent };
}

const chatsOf = (owner: Awaited<ReturnType<typeof ownerContext>>, agentId: string) =>
  owner.db.select({ id: triggers.id, name: triggers.name, enabled: triggers.enabled }).from(triggers).where(eq(triggers.agentId, agentId));

test("a member chats with an agent that has no chat trigger: its chat is made once", async () => {
  const { owner, agent } = await setup();
  const member = await personContext(owner, "user_bo", "member");
  const [first, second] = await Promise.all([
    call(router.agents.chat, { agentId: agent.id }, { context: member }),
    call(router.agents.chat, { agentId: agent.id }, { context: member }),
  ]);
  expect(second).toEqual(first);
  expect(await chatsOf(owner, agent.id)).toEqual([{ id: first.triggerId, name: "Chat", enabled: true }]);
  // Made once, recorded once: by the person who opened it, with no config.
  expect(
    await owner.db.select({ actor: audit.actor, resourceId: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "trigger.created")),
  ).toEqual([
    { actor: { type: "user", userId: "user_bo" }, resourceId: first.triggerId, details: { agentId: agent.id, triggerName: "Chat", triggerKind: "manual" } },
  ]);
  const { runId } = await call(router.jobs.start, { triggerId: first.triggerId }, { context: member });
  expect(runId).toMatch(/^run_/);
});

test("an agent's chat trigger that is on is the chat; one that is off doesn't stop a chat", async () => {
  const { owner, agent } = await setup();
  const config = { kind: "manual", placement: "chat" } as const;
  const off = await call(router.triggers.create, { agentId: agent.id, name: "Old desk", config }, { context: owner });
  await call(router.triggers.update, { id: off.id, enabled: false }, { context: owner });
  const own = await call(router.triggers.create, { agentId: agent.id, name: "Ask the writer", config }, { context: owner });
  expect(await call(router.agents.chat, { agentId: agent.id }, { context: owner })).toEqual({ triggerId: own.id });
  await call(router.triggers.update, { id: own.id, enabled: false }, { context: owner });
  const { triggerId } = await call(router.agents.chat, { agentId: agent.id }, { context: owner });
  expect((await chatsOf(owner, agent.id)).map((t) => t.id)).toEqual(expect.arrayContaining([off.id, own.id, triggerId]));
  expect(await owner.db.select({ enabled: triggers.enabled }).from(triggers).where(eq(triggers.id, triggerId))).toEqual([{ enabled: true }]);
});

test("no chat without the right to start the agent's Jobs", async () => {
  const { owner, agent } = await setup();
  // Another workspace's agent is no one's to talk to from here.
  const { a, b } = await secondWorkspace(owner);
  await expect(call(router.agents.chat, { agentId: agent.id }, { context: b })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // A person of the organization who isn't a member of the workspace.
  const outsider = await personContext(owner, "user_cy", "member");
  await owner.db.delete(workspaceMembers).where(and(eq(workspaceMembers.userId, "user_cy"), eq(workspaceMembers.workspaceId, owner.workspaceId)));
  await expect(call(router.agents.chat, { agentId: agent.id }, { context: outsider })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Another person's Stem.
  const stem = await call(router.agents.ensureAssistant, { harnessId: agent.harnessId }, { context: a });
  const member = await personContext(owner, "user_di", "member");
  await expect(call(router.agents.chat, { agentId: stem.agentId }, { context: member })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await chatsOf(owner, agent.id)).toEqual([]);
});

test("an agent deleted while its chat opens gets none", async () => {
  const { owner, agent } = await setup();
  await call(router.agents.delete, { id: agent.id }, { context: owner });
  expect(await ensureChat(owner.db, agent.id, owner.ownerId)).toBeNull();
});

test("Stem's chat, deleted, is made again when its person opens it; the Audit keeps only its kind", async () => {
  const { owner, harness } = await setup();
  const stem = await stemOf(owner, harness.id);
  expect(await call(router.agents.chat, { agentId: stem.agentId }, { context: owner })).toEqual({ triggerId: stem.triggerId });
  await call(router.triggers.delete, { id: stem.triggerId }, { context: owner });
  const { triggerId } = await call(router.agents.chat, { agentId: stem.agentId }, { context: owner });
  expect(await owner.db.select({ enabled: triggers.enabled, name: triggers.name }).from(triggers).where(eq(triggers.id, triggerId))).toEqual([
    { enabled: true, name: "Chat" },
  ]);
  // A person's Stem is theirs alone, and managers read the Audit.
  expect(await owner.db.select({ resourceId: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "trigger.created"))).toEqual([
    { resourceId: null, details: { triggerKind: "manual" } },
  ]);
});
