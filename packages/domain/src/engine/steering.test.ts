import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import type { ModelTurn, TurnInput } from "../cloud/model-client.ts";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { agentTools, audit, questions, runners, runs, stepRuns, tools } from "../db/schema.ts";
import { offerForQuestion } from "../agents/remember.ts";
import { exposedName } from "../platform/exposed.ts";
import { sessionTooling } from "./tooling.ts";
import { callPlatformTool } from "../platform/call.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { STEERED_NEEDS_PROPOSAL } from "../platform/steered.ts";
import { router } from "../rpc/router.ts";
import { approveAs, ownerContext, runEnded, runnerWithClis, stopsBeforeEmptied, whenRun } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { createEngine } from "./cli-harness.ts";
import { CONSULTED_FAILED, consultProblem, deliveryProblem, NOT_LISTED, STEERED } from "./consults.ts";

// Steered Jobs (SECURITY.md): Stem consults agents on both sides of `configure`; an answer from
// an agent without it steers the conversation, which then asks before every change, consults
// nobody, and reads freely. A CLI Stem reaches both sides on a runner that takes steered starts (protocol 46), the same side
// on an older one, and ordinary agents keep theirs.

type Turn = (input: TurnInput) => Partial<ModelTurn>;

/** The Job's step that holds its session (a chat's is its trigger's node), once it has one. */
async function sessionStep(db: Awaited<ReturnType<typeof ownerContext>>["db"], runId: string) {
  const [step] = await db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
  return step;
}

/** Stem on a cloud harness, Expert (data only) and Builder (configure), each Job with its own scripted model. */
async function setup(scripts: { stem: Turn[]; expert: Turn[] }) {
  const base = await ownerContext();
  const client = () => ({
    async turn(input: TurnInput): Promise<ModelTurn> {
      const next = (input.system.includes("You are Expert.") ? scripts.expert : scripts.stem).shift();
      if (!next) throw Object.assign(new Error("no turn left"), { status: 400 });
      const t = next(input);
      const toolCalls = t.toolCalls ?? [];
      return { text: t.text ?? "", toolCalls, raw: {}, stop: toolCalls.length ? "tool_use" : "end" };
    },
  });
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { client, tools: platformToolCaller(() => context) });
  stopsBeforeEmptied(() => engine.stop());
  const context = { ...base, engine };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  const expert = await call(
    router.agents.create,
    { name: "Expert", description: "Knows the plans", harnessId: harness.id, systemPrompt: "You are Expert.", bundles: ["data"], dataTables: [table.id] },
    { context },
  );
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  return { context, engine, harness, table, expert, builder, stem };
}

const ask =
  (to: () => string, question = "Which plan?"): Turn =>
  () => ({ toolCalls: [{ id: `c_${question}`, name: "ask", args: { to: to(), questions: [{ question }] } }] });

test("steered › Stem consults an agent without configure, and its conversation asks before every change from the answer on", async () => {
  const ids = { expert: "" };
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Thanks." })], expert: [() => ({ text: "Plan B, sentinel-steer-answer." })] });
  ids.expert = s.expert.id;
  const telemetry = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  // A tool a person gave Stem, whose action runs unasked.
  await s.context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "read", description: "", inputSchema: {} }],
  });
  await s.context.db.insert(agentTools).values({ agentId: s.stem.agentId, toolId: "tool_mail", unasked: ["read"] });
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Expert which plan.");
  const run = await whenRun(s.engine, runId, async () => {
    const [row] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
    const step = await sessionStep(s.context.db, runId);
    return row?.steeredAt && step?.turnStatus === "idle" ? row : undefined;
  });
  // Marked once, with an Audit row of ids and kinds, counted, and nothing of the answer anywhere.
  const [consulted] = await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, s.expert.id));
  const [consult] = await s.context.db.select({ id: questions.id }).from(questions).where(eq(questions.runId, runId));
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "job.steered"));
  expect(rows.map((r) => [r.jobId, r.details])).toEqual([[runId, { reason: "consult-answer", questionId: consult!.id, consultedJobId: consulted!.id }]]);
  expect(await telemetry.metrics()).toContainEqual({ name: "dispand.jobs.steered", attributes: { "dispand.steer.kind": "consult-answer" } });
  expect(await telemetry.all()).not.toContain("sentinel-steer-answer");

  const job = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.stem.agentId };
  const name = (await call(router.tables.get, { id: s.table.id }, { context: s.context })).fields[0]!;
  const row = { tableId: s.table.id, values: { [name.id]: "Acme" } };
  // Every change is refused unless it is an approved item: a row, a table, a memory entry.
  expect(await callPlatformTool(s.context, job, "rows_create", row)).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  expect(await callPlatformTool(s.context, job, "tables_create", { name: "Matters" })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  const entry = { scope: "workspace", path: "plan.md", name: "Plan", description: "The plan", type: "fact", body: "Plan B." };
  expect(await callPlatformTool(s.context, job, "memory_add", entry)).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  const refused = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.result, "refused")));
  expect(refused.map((r) => r.details)).toContainEqual({ tool: "rows_create", tableId: s.table.id, reason: "steered" });
  // It consults nobody, and reads stay free.
  expect(await consultProblem(s.context.db, runId, s.expert.id)).toBe(STEERED);
  expect(await consultProblem(s.context.db, runId, s.builder.id)).toBe(STEERED);
  expect(await callPlatformTool(s.context, job, "rows_list", { tableId: s.table.id })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "memory_read", { scope: "workspace" })).toMatchObject({ ok: true });
  const field = { id: name.id, type: "number" };
  expect(await callPlatformTool(s.context, job, "fields_retype", { ...field, dryRun: true })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "fields_retype", { ...field, dryRun: false })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  // Its tool's action asks, and an approval offers nothing to remember, for this Job or for good.
  const session = (await sessionStep(s.context.db, runId))!.sessionId!;
  expect((await sessionTooling(s.context.db, session)).httpTools.map((t) => [t.id, t.unasked, t.chosen])).toEqual([["tool_mail", [], false]]);
  const permission = {
    kind: "permission" as const,
    toolName: `mcp__job_tools__${exposedName({ id: "tool_mail", name: "Mail" }, "read")}`,
    input: {},
    canAlwaysAllow: false,
  };
  const offer = await offerForQuestion(s.context.db, { sessionId: session, questionId: "q_offer", payload: permission });
  expect(offer?.remember).toMatchObject({ scopes: [], subject: { kind: "tool", toolId: "tool_mail", action: "read" } });
  // Proposed and approved, the row and the memory entry are made.
  const proposed = await callPlatformTool(s.context, job, "propose", {
    items: [
      { tool: "rows_create", input: row },
      { tool: "memory_add", input: entry },
    ],
  });
  expect(proposed).toMatchObject({ ok: true });
  const { proposalId } = (proposed as { output: { proposalId: string } }).output;
  await approveAs(s.context.db, proposalId, s.context.ownerId);
  expect(await callPlatformTool(s.context, job, "proposal_apply", { proposalId })).toMatchObject({ ok: true, output: { next: "Every item is made." } });
  expect((await call(router.rows.list, { tableId: s.table.id }, { context: s.context })).rows).toHaveLength(1);
  // A later answer finds it marked: one row.
  expect(run.steeredAt).toBeInstanceOf(Date);

  // It can't move to a runner that hasn't said it takes steered starts; to one that does (protocol 46), steering no longer
  // stands in the way (this runner can't mount Stem's platform skill, which is refused for its own reason).
  const { runnerId } = await runnerWithClis(s.context);
  const cli = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: s.context });
  const move = () => s.engine.setChatSelection(runId, { harnessId: cli.id, model: null, effort: null }, s.context.ownerId).catch((err: unknown) => err);
  expect(await move()).toMatchObject({ code: "INVALID", data: { key: "engine.selectionSteered" } });
  await s.context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  expect(await move()).not.toMatchObject({ data: { key: "engine.selectionSteered" } });

  // A new conversation starts unsteered, and may consult again.
  const next = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  const [fresh] = await s.context.db.select({ steeredAt: runs.steeredAt }).from(runs).where(eq(runs.id, next.runId));
  expect(fresh!.steeredAt).toBeNull();
  expect(await callPlatformTool(s.context, { ...job, runId: next.runId }, "rows_create", row)).toMatchObject({ ok: true });
});

test("steered › a failed consult across the line tells Stem only that it failed, and steers nothing", async () => {
  const ids = { expert: "" };
  // Expert's model has no turn: its Job fails with the provider's error.
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Too bad." })], expert: [] });
  ids.expert = s.expert.id;
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Expert.");
  const answer = await whenRun(s.engine, runId, async () => {
    const [q] = await s.context.db.select({ status: questions.status, answer: questions.answer }).from(questions).where(eq(questions.runId, runId));
    return q?.status === "answered" ? q.answer : undefined;
  });
  expect(answer).toEqual({ kind: "consult", outcome: "failed", text: CONSULTED_FAILED });
  const [run] = await s.context.db.select({ steeredAt: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  expect(run!.steeredAt).toBeNull();
});

test("steered › Stem's answer from an agent with configure steers nothing", async () => {
  const ids = { builder: "" };
  // Builder's prompt isn't Expert's: its turn comes from the same script as Stem's, in call order.
  const s = await setup({ stem: [ask(() => ids.builder), () => ({ text: "Plan A." }), () => ({ text: "Thanks." })], expert: [] });
  ids.builder = s.builder.id;
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Builder.");
  await whenRun(s.engine, runId, async () => {
    const [q] = await s.context.db.select({ status: questions.status }).from(questions).where(eq(questions.runId, runId));
    return q?.status === "answered" || undefined;
  });
  const [run] = await s.context.db.select({ steeredAt: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  expect(run!.steeredAt).toBeNull();
  const job = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.stem.agentId };
  expect(await callPlatformTool(s.context, job, "tables_create", { name: "Matters" })).toMatchObject({ ok: true });
});

test("steered › a Stem on an older runner keeps the same-side reach: refused at the ask, at delivery and in its ask list; on one that takes steered starts it reaches both sides", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const expert = await call(router.agents.create, { name: "Expert", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context });
  const step = await whenRun(context.engine, runId, async () => {
    const found = await sessionStep(context.db, runId);
    return found?.start ? found : undefined;
  });
  // Its snapshot lists both sides (Every agent); its CLI session is offered its own side only.
  const [run] = await context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, runId));
  expect(run!.snapshot!.consults!.map((c) => c.agentId).sort()).toEqual([builder.id, expert.id].sort());
  expect(step.start!.askTargets?.map((t) => t.id)).toEqual([builder.id]);
  expect(await consultProblem(context.db, runId, expert.id)).toBe(NOT_LISTED);
  expect(await consultProblem(context.db, runId, builder.id)).toBeNull();
  // An answer from the other side, recorded for it, never reaches it.
  expect(await deliveryProblem(context.db, { runId, payload: { kind: "consult", agentId: expert.id, question: "?" } })).toBe(NOT_LISTED);
  // Its runner says it takes steered starts (protocol 46): both sides, read at use.
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  expect(await consultProblem(context.db, runId, expert.id)).toBeNull();
  expect(await deliveryProblem(context.db, { runId, payload: { kind: "consult", agentId: expert.id, question: "?" } })).toBeNull();
  // Back to an older protocol (a runner downgraded and refused): the other side's answer is refused again.
  await context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL - 1 })
    .where(eq(runners.id, runnerId));
  expect(await deliveryProblem(context.db, { runId, payload: { kind: "consult", agentId: expert.id, question: "?" } })).toBe(NOT_LISTED);
});

test("steered › a Stem session on a runner that takes steered starts lists the agents on both sides", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const expert = await call(router.agents.create, { name: "Expert", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context });
  const step = await whenRun(context.engine, runId, async () => {
    const found = await sessionStep(context.db, runId);
    return found?.start ? found : undefined;
  });
  expect(step.start!.askTargets?.map((t) => t.id).sort()).toEqual([builder.id, expert.id].sort());
  expect(step.start!.steered).toBeUndefined();
});

test("steered › an ordinary agent's consult on its own side steers nothing", async () => {
  const ids = { expert: "" };
  // Asker's prompt isn't Expert's: its turns come from the first script.
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Going with it." })], expert: [() => ({ text: "Plan B." })] });
  ids.expert = s.expert.id;
  const asker = await call(
    router.agents.create,
    { name: "Asker", harnessId: s.harness.id, systemPrompt: "You are Asker.", bundles: ["data"], dataTables: [s.table.id], consultMode: "auto" },
    { context: s.context },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: asker.id, name: "Go", instructions: "Find out the plan.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  const run = await runEnded(s.engine, runId);
  expect(run.status).toBe("succeeded");
  expect(run.steeredAt).toBeNull();
  // Its own side only, as before: Builder (configure) isn't offered to it.
  expect(run.snapshot!.consults!.map((c) => c.agentId)).toEqual([s.expert.id]);
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "job.steered"))).toEqual([]);
});
