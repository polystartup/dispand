import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { agents, messages, questions, runs, spendingCalls, stepRuns } from "../db/schema.ts";
import { recordScopes } from "../db/test-support.ts";
import { ownerContext } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { router } from "./router.ts";

/**
 * The owner's Stem's two chat Jobs, each with two steps, a spend and a question, and an ordinary agent's Job, then the
 * procedures a Stem load and a chat open call, as the web app calls them (its workspace named in the
 * headers), on a database that records each statement with its scope.
 */
async function fixture() {
  const owner = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const { workspaceId, ownerId } = owner;
  await owner.db.insert(agents).values({ id: "agent_w", workspaceId, harnessId: harness.id, ownerId, name: "W", systemPrompt: "" });
  const stem = await ensureAssistant(owner.db, ownerId, harness.id, workspaceId);
  const def = { trigger: { type: "manual", field: { type: "chat", id: "chat", key: "brief", label: "Brief", agentId: stem.agentId } }, steps: [] };
  for (const id of ["run_1", "run_2"]) {
    await owner.db.insert(runs).values({
      id,
      workspaceId,
      ownerId,
      source: "agent",
      agentId: stem.agentId,
      triggerId: stem.triggerId,
      version: 1,
      status: "running",
      def,
      conversationId: id,
    } as never);
    await owner.db
      .insert(stepRuns)
      .values(
        [1, 2].map((n) => ({
          id: `${id}_${n}`,
          runId: id,
          nodeId: `n${n}`,
          status: "running" as const,
          harnessId: harness.id,
          start: { interactive: true } as never,
        })),
      );
    await owner.db.insert(messages).values({ id: `${id}_m`, runId: id, stepRunId: `${id}_1`, role: "user", text: "Hello" });
    await owner.db.insert(spendingCalls).values(
      [1, 2].map((n) => ({
        id: `${id}_c${n}`,
        workspaceId,
        at: new Date(),
        agentId: stem.agentId,
        model: "m",
        runId: id,
        stepRunId: `${id}_${n}`,
        costMicros: 5,
        inputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 1,
      })),
    );
    await owner.db.insert(questions).values({
      id: `${id}_q`,
      runId: id,
      stepRunId: `${id}_1`,
      addresseeId: ownerId,
      kind: "question",
      placement: "notifications",
      status: "pending",
      payload: { kind: "free", question: "Which?" },
    } as never);
  }
  // And a Job of an ordinary agent, whose running step a limit per Job holds as it spends.
  await owner.db.insert(runs).values({ id: "run_w", workspaceId, ownerId, source: "agent", agentId: "agent_w", version: 1, status: "running" });
  await owner.db.insert(stepRuns).values({ id: "run_w_1", runId: "run_w", nodeId: "n1", status: "running", harnessId: harness.id });
  await owner.db.insert(spendingCalls).values({
    id: "run_w_c",
    workspaceId,
    at: new Date(),
    agentId: "agent_w",
    model: "m",
    runId: "run_w",
    stepRunId: "run_w_1",
    costMicros: 5,
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 1,
  });
  const recorder = await recordScopes(owner.db);
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: workspaceId });
  const context = { ...owner, headers, db: recorder.db };
  const scope = { userId: ownerId, organizationId: owner.organizationId, workspaceId };
  /**
   * The statements `work` sent that read or write (node-postgres also logs `begin`, `commit` and savepoints): the
   * `member` gate's under the person alone, then each in the caller's workspace.
   */
  const statements = async (work: () => Promise<unknown>) => {
    recorder.statements.length = 0;
    await work();
    const sent = recorder.statements.filter((s) => !/^(begin|commit|rollback|savepoint|release)\b/i.test(s.sql));
    expect(sent[0]!.scope).toEqual({ userId: scope.userId });
    for (const s of sent.slice(1)) expect(s.scope).toEqual(scope);
    return sent.length;
  };
  return { context, stem, statements };
}

// How many statements each procedure sends: each is a round trip to the database, waited on in turn.
test("a Stem load and a chat open send a set number of statements", { tags: ["pglite-only"] }, async () => {
  const { context, stem, statements } = await fixture();
  expect({
    assistant: await statements(() => call(router.agents.assistant, undefined, { context })),
    runs: await statements(() => call(router.runs.list, { triggerId: stem.triggerId!, kind: "chat" }, { context })),
    job: await statements(() => call(router.spending.job, { runId: "run_1" }, { context })),
    count: await statements(() => call(router.questions.count, undefined, { context })),
    inbox: await statements(() => call(router.questions.list, { status: "pending" }, { context })),
  }).toEqual({ assistant: 2, runs: 5, job: 6, count: 10, inbox: 10 });
});
