import { call } from "@orpc/server";
import { expect, test } from "vitest";
import type { Db } from "../db/client.ts";
import { questions, runs } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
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
