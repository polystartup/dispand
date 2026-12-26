import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, events, questions, runs, tools } from "../db/schema.ts";
import { EngineError } from "../engine/errors.ts";
import { runnerServerName } from "../engine/tooling.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { message } from "../messages/index.ts";
import { INTERACTION } from "../triggers/model.ts";
import { answerItem } from "./answer.ts";

// Several Approvals of one agent and action answered in one go (`questions.answerTogether`): each is its own answer
// through the one path, with its own Audit row; what isn't one agent's same action is refused whole.

/** Ada's agents Clerk and Scribe, each with the tool Mail (`send` and `draft`), whose Jobs ask her. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  await context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "runner",
    runnerId,
    runnerTool: "mail",
    actions: ["send", "draft"].map((name) => ({ name, description: "", inputSchema: {} })),
  });
  const agentNamed = async (name: string) => {
    const agent = await call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", toolIds: ["tool_mail"] }, { context });
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Work", config: { kind: "manual", placement: "button" } },
      { context },
    );
    return trigger.id;
  };
  const clerk = await agentNamed("Clerk");
  const scribe = await agentNamed("Scribe");
  const server = runnerServerName({ id: "tool_mail", runnerId, tool: "mail" });
  let asked = 0;
  /** A new Job of that trigger's agent asks for `toolName`: the Approval's id. */
  const ask = async (triggerId: string, toolName: string, input: unknown = { to: "sentinel_recipient" }) => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context });
    const step = await launchedStep(context.db, runId);
    const payload = { kind: "permission" as const, toolName, input, canAlwaysAllow: false };
    await context.engine.onHarnessEvent(step.sessionId, { type: "question", questionId: `rq_${++asked}`, payload }, { runnerId, seq: 1 });
    const [q] = await context.db.select({ id: questions.id }).from(questions).where(eq(questions.runId, runId));
    return q!.id;
  };
  const send = `mcp__${server}__send`;
  const together = (questionIds: string[], decision: "allow" | "deny" = "allow", as = context) =>
    call(router.questions.answerTogether, { questionIds, decision }, { context: as });
  const status = async (id: string) => (await context.db.select({ s: questions.status }).from(questions).where(eq(questions.id, id)))[0]!.s;
  const auditOf = (id: string) =>
    context.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "question.answered"), eq(audit.resourceId, id)));
  return { context, clerk, scribe, ask, send, draft: `mcp__${server}__draft`, together, status, auditOf };
}

test("answered together › several Approvals are several answers, each through the one path with its own Audit row and one batch id", async () => {
  const s = await setup();
  const ids = [await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send)];
  expect(await s.together(ids)).toEqual(ids.map((questionId) => ({ questionId, result: "answered" })));
  const batches = new Set<unknown>();
  for (const id of ids) {
    const [q] = await s.context.db.select().from(questions).where(eq(questions.id, id));
    // As one answered alone: nothing remembered, and nothing of the batch on the answer.
    expect(q).toMatchObject({ status: "answered", answer: { kind: "permission", decision: "allow" }, answeredBy: { type: "user", userId: s.context.ownerId } });
    expect(q!.answeredBy).toEqual({ type: "user", userId: s.context.ownerId });
    const rows = await s.auditOf(id);
    expect(rows).toEqual([
      {
        actor: { type: "user", userId: s.context.ownerId },
        details: { questionKind: "approval", decision: "allow", answeredBy: "person", batch: expect.stringMatching(/^batch_/) },
      },
    ]);
    batches.add(rows[0]!.details.batch);
    expect(
      await s.context.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.tableId, INTERACTION), eq(events.rowId, id), eq(events.operation, "answered"))),
    ).toHaveLength(1);
  }
  expect(batches.size).toBe(1);
  // One answered alone has no batch.
  const alone = await s.ask(s.clerk, s.send);
  await call(router.questions.answer, { questionId: alone, answer: { kind: "permission", decision: "deny" } }, { context: s.context });
  expect((await s.auditOf(alone))[0]!.details).not.toHaveProperty("batch");
});

test("answered together › one already answered and one expired are told, unchanged, and the others stand", async () => {
  const s = await setup();
  const ids = [await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send)];
  const owner = { userId: s.context.ownerId, workspaceId: s.context.workspaceId };
  await answerItem(s.context, owner, ids[0]!, { kind: "permission", decision: "deny" });
  await s.context.db.update(questions).set({ status: "expired" }).where(eq(questions.id, ids[1]!));
  expect(await s.together(ids)).toEqual([
    { questionId: ids[0], result: "alreadyAnswered" },
    { questionId: ids[1], result: "expired" },
    { questionId: ids[2], result: "answered" },
  ]);
  const [first] = await s.context.db.select({ answer: questions.answer }).from(questions).where(eq(questions.id, ids[0]!));
  expect(first!.answer).toEqual({ kind: "permission", decision: "deny" });
  expect(await s.auditOf(ids[0]!)).toHaveLength(1);
  expect(await s.auditOf(ids[1]!)).toHaveLength(0);
});

test("answered together › an error on one item stops none after it, and one that came once its answer was recorded is told as answered", async () => {
  const s = await setup();
  const ids = [await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send)];
  const { engine, db } = s.context;
  const answer = engine.answer.bind(engine);
  const spy = vi.spyOn(engine, "answer");
  onTestFinished(() => void vi.restoreAllMocks());
  spy.mockImplementationOnce(async (...args) => {
    await answer(...args);
    throw new Error("after its commit");
  });
  spy.mockRejectedValueOnce(new Error("before its commit"));
  // Answered elsewhere, and reading how fails.
  spy.mockImplementationOnce(async () => {
    vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("unread");
    });
    throw new EngineError("NOT_PENDING", message("questions.answer.notPending"));
  });
  expect(await s.together(ids)).toEqual([
    { questionId: ids[0], result: "answered" },
    { questionId: ids[1], result: "failed" },
    { questionId: ids[2], result: "alreadyAnswered" },
    { questionId: ids[3], result: "answered" },
  ]);
  expect(await s.status(ids[0]!)).toBe("answered");
  expect(await s.status(ids[1]!)).toBe("pending");
});

test("answered together › two actions or two agents are refused whole", async () => {
  const s = await setup();
  const send = await s.ask(s.clerk, s.send);
  const draft = await s.ask(s.clerk, s.draft);
  const other = await s.ask(s.scribe, s.send);
  await expect(s.together([send, draft])).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "questions.answer.notTogether" } });
  await expect(s.together([send, other], "deny")).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "questions.answer.notTogether" } });
  for (const id of [send, draft, other]) expect(await s.status(id)).toBe("pending");
});

test("answered together › an agent's own request, a proposal, a CLI's own tool, a trial's Approval and a first use of a private account are refused, and so are more than 10", async () => {
  const s = await setup();
  const words = await s.ask(s.clerk, "request_approval", { message: "Go on?" });
  const bash = await s.ask(s.clerk, "Bash", { command: "ls" });
  const proposal = await s.ask(s.clerk, s.send);
  await s.context.db.update(questions).set({ proposalId: "prop_1" }).where(eq(questions.id, proposal));
  for (const id of [words, bash, proposal]) {
    await expect(s.together([id])).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "questions.answer.notTogether" } });
    expect(await s.status(id)).toBe("pending");
  }
  // A trial's Approval says that what it approves happens for real: it is answered alone, whatever the caller sends.
  const trial = await s.ask(s.clerk, s.send);
  const [run] = await s.context.db.select({ runId: questions.runId }).from(questions).where(eq(questions.id, trial));
  await s.context.db
    .update(runs)
    .set({ trigger: sql`${runs.trigger} || '{"trial": true}'::jsonb` })
    .where(eq(runs.id, run!.runId!));
  const ordinary = await s.ask(s.clerk, s.send);
  await expect(s.together([trial, ordinary])).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "questions.answer.notTogether" } });
  for (const id of [trial, ordinary]) expect(await s.status(id)).toBe("pending");
  // An agent's first use of a private account: its yes allows more than the call.
  const first = await s.ask(s.clerk, s.send);
  await s.context.db
    .update(questions)
    .set({ about: sql`${questions.about} || '{"note": {"key": "questions.ownAccount", "values": {"name": "Mail"}}}'::jsonb` })
    .where(eq(questions.id, first));
  await expect(s.together([first, ordinary])).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "questions.answer.notTogether" } });
  for (const id of [first, ordinary]) expect(await s.status(id)).toBe("pending");
  const send = await s.ask(s.clerk, s.send);
  await expect(s.together([send, ...Array.from({ length: 10 }, (_, i) => `q_${i}`)])).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await s.status(send)).toBe("pending");
});

test("answered together › one not addressed to the caller is refused by itself, and says nothing of what it is", async () => {
  const s = await setup();
  const mia = await personContext(s.context, "mia", "manager");
  const hers = await s.ask(s.clerk, s.send);
  await s.context.db.update(questions).set({ addresseeId: "mia", ownerId: "mia" }).where(eq(questions.id, hers));
  // Of another action too: a mix the caller can't see isn't told as one.
  const not = await s.ask(s.clerk, s.draft);
  expect(await s.together([hers, not, "q_none"], "allow", mia)).toEqual([
    { questionId: hers, result: "answered" },
    { questionId: not, result: "notFound" },
    { questionId: "q_none", result: "notFound" },
  ]);
  // None of them hers: refused as one that doesn't exist.
  await expect(s.together([not], "allow", mia)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.status(not)).toBe("pending");
});

test("answered together › its telemetry holds ids, counts and kinds only", async () => {
  const s = await setup();
  const ids = [await s.ask(s.clerk, s.send), await s.ask(s.clerk, s.send)];
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  await s.together([...ids, "q_none"], "deny");
  expect(telemetry.spans().find((span) => span.name === "questions.together")?.attributes).toEqual({
    "dispand.batch.id": expect.stringMatching(/^batch_/),
    "dispand.count": 3,
    "dispand.answer.decision": "deny",
  });
  const points = (await telemetry.metrics()).filter((p) => p.name === "dispand.questions.together").map((p) => p.attributes);
  expect(points).toEqual([
    { "dispand.answer.decision": "deny", "dispand.result": "answered" },
    { "dispand.answer.decision": "deny", "dispand.result": "notFound" },
  ]);
  expect(await telemetry.all()).not.toContain("sentinel_recipient");
});
