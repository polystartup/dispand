import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { inScope } from "../db/scope.ts";
import { events, harnesses, proposals, questions, workspaceMembers } from "../db/schema.ts";
import { INTERACTION } from "../triggers/model.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";

// The one answer path (`questions/answer.ts`): an Approval of a proposal holding a manager-only item is approved only by
// someone who manages the workspace when they answer, and the first answer settles it.

/** Mia manages the workspace; her Job of Builder (`configure`) proposes a manager-only item, and asks her for it. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const { runnerId } = await runnerWithClis(owner);
  const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const go = await call(
    router.triggers.create,
    { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: go.id }, { context: mia })).runId,
    ownerId: "mia",
    workspaceId: owner.workspaceId,
    agentId: builder.id,
  };
  const made = await callPlatformTool(owner, job, "propose", {
    outcome: "More at once",
    difference: "Two sessions work.",
    items: [{ tool: "harnesses_set_limit", input: { id: cli.id, maxWorking: 2 } }],
  });
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  const proposalId = (made as { output: { proposalId: string } }).output.proposalId;
  const step = await launchedStep(owner.db, job.runId);
  const payload = { kind: "permission" as const, toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false };
  await owner.engine.onHarnessEvent(step.sessionId, { type: "question", questionId: "rq_1", payload }, { runnerId, seq: 1 });
  const [q] = await owner.db.select({ id: questions.id }).from(questions).where(eq(questions.proposalId, proposalId));
  const answer = (decision: "allow" | "deny") =>
    call(router.questions.answer, { questionId: q!.id, answer: { kind: "permission", decision } }, { context: mia });
  const state = async () => ({
    question: (await owner.db.select({ status: questions.status }).from(questions).where(eq(questions.id, q!.id)))[0]!.status,
    proposal: (await owner.db.select({ status: proposals.status }).from(proposals).where(eq(proposals.id, proposalId)))[0]!.status,
    answered: (
      await owner.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.tableId, INTERACTION), eq(events.rowId, q!.id), eq(events.operation, "answered")))
    ).length,
    maxWorking: (await owner.db.select({ n: harnesses.maxWorking }).from(harnesses).where(eq(harnesses.id, cli.id)))[0]!.n,
  });
  /** In the organization's scope, as the product changes a role. */
  const setRole = (role: "member" | "manager") =>
    inScope({ userId: owner.ownerId, organizationId: owner.organizationId }, () =>
      owner.db.update(workspaceMembers).set({ role }).where(eq(workspaceMembers.userId, "mia")),
    );
  return { owner, job, proposalId, answer, state, setRole };
}

test("one answer path › an approver who stopped managing since it was asked is refused, naming who can, before anything is made", async () => {
  const s = await setup();
  const asked = await s.state();
  expect(asked).toMatchObject({ question: "pending", proposal: "asked", answered: 0 });
  await s.setRole("member");
  await expect(s.answer("allow")).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("(Ada)") });
  // Nothing recorded: the Approval still waits, its proposal still asked, no answered row, nothing made.
  expect(await s.state()).toEqual(asked);
  expect(await callPlatformTool(s.owner, s.job, "proposal_apply", { proposalId: s.proposalId })).not.toMatchObject({
    ok: true,
    output: { items: [{ outcome: "made" }] },
  });
  expect(await s.state()).toEqual(asked);
  // Read at use: managing again, the same answer goes through.
  await s.setRole("manager");
  await s.answer("allow");
  expect(await s.state()).toMatchObject({ question: "answered", proposal: "approved", answered: 1 });
});

test("one answer path › a decline makes nothing: its addressee gives it, managing or not", async () => {
  const s = await setup();
  await s.setRole("member");
  await s.answer("deny");
  expect(await s.state()).toMatchObject({ question: "answered", proposal: "declined", answered: 1 });
});

test("one answer path › the first answer settles: a second one is a conflict and changes nothing", async () => {
  const s = await setup();
  await s.answer("allow");
  const settled = await s.state();
  expect(settled).toMatchObject({ question: "answered", proposal: "approved", answered: 1 });
  await expect(s.answer("deny")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(s.answer("allow")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.state()).toEqual(settled);
});
