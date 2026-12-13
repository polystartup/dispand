import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ModelTurn, TurnInput } from "../cloud/model-client.ts";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import {
  agents,
  agentSkills,
  agentTools,
  audit,
  modelPrices,
  proposals,
  questions,
  runners,
  runs,
  skillPackages,
  stepRuns,
  tools,
  triggers,
} from "../db/schema.ts";
import { offerForQuestion } from "../agents/remember.ts";
import { exposedName } from "../platform/exposed.ts";
import { sessionTooling, toolingOf } from "./tooling.ts";
import { callPlatformTool } from "../platform/call.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { STEERED_NEEDS_PROPOSAL, STEERED_REFUSED, steeredAsks } from "../platform/steered.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { approveAs, ownerContext, runEnded, runnerWithClis, stopsBeforeEmptied, whenRun } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { createEngine } from "./cli-harness.ts";
import { Scheduler } from "./scheduler.ts";
import { CONSULT_CONFIRM, isConsultConfirm } from "./views.ts";
import { CONSULTED_FAILED, consultProblem, DECLINED, deliveryProblem, NOT_LISTED, STEERED } from "./consults.ts";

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
  // Priced, or Stem's $5 a day, at the dearest rates an unpriced model counts at, would hold its later calls.
  await base.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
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

type Setup = Awaited<ReturnType<typeof setup>>;

/** Stem's Approval that holds its consult, once asked (`engine/consult-gate.ts`). */
const confirmOf = (s: Setup, runId: string) =>
  whenRun(s.engine, runId, async () => {
    const [q] = await s.context.db
      .select()
      .from(questions)
      .where(and(eq(questions.runId, runId), eq(questions.kind, "approval"), eq(questions.status, "pending")));
    return q;
  });

/** Its person answers it: Continue (allow) or Don't consult (deny). */
async function answerConfirm(s: Setup, runId: string, decision: "allow" | "deny") {
  const q = await confirmOf(s, runId);
  await s.engine.answer(q.id, { kind: "permission", decision }, { type: "user", userId: s.context.ownerId });
  return q;
}

const consultRows = (s: Setup, runId: string) =>
  s.context.db
    .select()
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.kind, "consult")))
    .orderBy(questions.createdAt);

test("steered › a Job whose agent carries a community skill is steered from its start, on a cloud harness too", async () => {
  const s = await setup({ stem: [() => ({ text: "Hi." })], expert: [] });
  // A package installed through the skill directory (`plugins/community.ts`), given to Stem by its person.
  await s.context.db.insert(skillPackages).values({
    id: "skillpkg_review",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "review-code",
    description: "Reviews code.",
    community: true,
  });
  await s.context.db.insert(agentSkills).values({ agentId: s.stem.agentId, packageId: "skillpkg_review" });
  // Whatever way it reaches a session, only a steered Job's tooling holds it: checked at each read.
  const skillsOf = async (steeredAt: Date | null) =>
    (await toolingOf(s.context.db, { workspaceId: s.context.workspaceId, snapshot: null, steeredAt }, s.stem.agentId)).skills.map((k) => k.packageId);
  expect(await skillsOf(null)).not.toContain("skillpkg_review");
  expect(await skillsOf(new Date())).toContain("skillpkg_review");
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Hello.");
  await whenRun(s.engine, runId, async () => (await sessionStep(s.context.db, runId))?.turnStatus === "idle" || undefined);
  const [run] = await s.context.db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  expect(run!.at).not.toBeNull();
  const rows = await s.context.db.select({ jobId: audit.jobId, details: audit.details }).from(audit).where(eq(audit.action, "job.steered"));
  expect(rows).toEqual([{ jobId: runId, details: { reason: "community-skill" } }]);
});

test("steered › an agent carrying a community skill starts steered on a runner that takes steered starts, and never on an older one", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const reviewer = await call(router.agents.create, { name: "Reviewer", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  await context.db.insert(skillPackages).values({
    id: "skillpkg_review",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "review-code",
    description: "Reviews code.",
    community: true,
  });
  await context.db.insert(agentSkills).values({ agentId: reviewer.id, packageId: "skillpkg_review" });
  const trigger = await call(
    router.triggers.create,
    { agentId: reviewer.id, name: "Go", instructions: "Review.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const settled = (runId: string) =>
    whenRun(context.engine, runId, async () => {
      const [step] = await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
      return step?.status === "failed" || step?.start?.steered ? step : undefined;
    });
  // An older runner would run it as an ordinary session: it fails instead, and its skill never reaches it.
  const old = await settled((await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId);
  expect(old).toMatchObject({ status: "failed" });
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const steered = await settled((await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId);
  expect(steered.start).toMatchObject({ steered: true });
});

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
  await answerConfirm(s, runId, "allow");
  const run = await whenRun(s.engine, runId, async () => {
    const [row] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
    const step = await sessionStep(s.context.db, runId);
    return row?.steeredAt && step?.turnStatus === "idle" ? row : undefined;
  });
  // Marked once, with an Audit row of ids and kinds, counted, and nothing of the answer anywhere.
  const [consulted] = await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, s.expert.id));
  const [consult] = await consultRows(s, runId);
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
    outcome: "Set it up",
    difference: "It works once approved.",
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

/** Expert carries a community skill: each of its Jobs is steered from its start, and it can't propose. */
async function steeredExpert(s: Setup) {
  await s.context.db.insert(skillPackages).values({
    id: "skillpkg_review",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "review-code",
    description: "Reviews code.",
    community: true,
  });
  await s.context.db.insert(agentSkills).values({ agentId: s.expert.id, packageId: "skillpkg_review" });
  await s.context.db
    .update(agents)
    .set({ selfLearning: ["agent"] })
    .where(eq(agents.id, s.expert.id));
  return call(
    router.triggers.create,
    { agentId: s.expert.id, name: "Go", instructions: "Add the client.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
}

/** The proposal the session was last told to ask for. */
const proposalIn = (input: TurnInput) => [...JSON.stringify(input.items).matchAll(/prop_[A-Za-z0-9_-]+/g)].at(-1)?.[0];

test("steered › a Job that can't propose asks its person for each write, the exact call, and makes it once approved", async () => {
  let field = "";
  const ids = { table: "" };
  const values = (value = "sentinel-steered-row") => ({ tableId: ids.table, values: { [field]: value } });
  const asks =
    (id: string): Turn =>
    (input) => ({ toolCalls: [{ id, name: "request_approval", args: { message: "Add the client.", proposal: proposalIn(input) } }] });
  const s = await setup({
    stem: [],
    expert: [
      () => ({ toolCalls: [{ id: "c1", name: "rows_create", args: values("sentinel-declined-row") }] }),
      asks("c2"),
      () => ({ toolCalls: [{ id: "c3", name: "rows_create", args: values() }] }),
      asks("c4"),
      () => ({ toolCalls: [{ id: "c5", name: "rows_create", args: values() }] }),
      () => ({ text: "Done." }),
    ],
  });
  ids.table = s.table.id;
  field = (await call(router.tables.get, { id: s.table.id }, { context: s.context })).fields[0]!.id;
  const trigger = await steeredExpert(s);
  const telemetry = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  const pending = (not?: string) =>
    whenRun(s.engine, runId, async () => {
      const found = await s.context.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending"), isNotNull(questions.proposalId)));
      return found.find((q) => q.id !== not);
    });
  const asPerson = { type: "user" as const, userId: s.context.ownerId };
  // Declined, nothing is written.
  const first = await pending();
  await s.engine.answer(first.id, { kind: "permission", decision: "deny" }, asPerson);
  // Its call is stored as one item, exactly as called, and the Approval that asks for it shows that item alone.
  const q = await pending(first.id);
  const view = await proposalView(s.context.db, s.context.ownerId, q.proposalId!);
  expect(view).toMatchObject({ status: "asked", outcome: null, difference: null, items: [{ tool: "rows_create", input: values() }] });
  expect(await proposalView(s.context.db, s.context.ownerId, first.proposalId!)).toMatchObject({ status: "declined" });
  expect((await call(router.rows.list, { tableId: s.table.id }, { context: s.context })).rows).toHaveLength(0);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" }, asPerson);
  await runEnded(s.engine, runId);
  const made = (await call(router.rows.list, { tableId: s.table.id }, { context: s.context })).rows;
  expect(made).toHaveLength(1);
  expect(JSON.stringify(made)).not.toContain("sentinel-declined-row");
  // The ask, the decision and the write each leave their Audit row: ids and kinds, never the row's value.
  const rows = await s.context.db.select({ action: audit.action, result: audit.result, details: audit.details }).from(audit).where(eq(audit.jobId, runId));
  expect(rows).toContainEqual({
    action: "platform.call",
    result: "refused",
    details: { tool: "rows_create", tableId: s.table.id, proposalId: q.proposalId, reason: "steered-asked" },
  });
  expect(rows).toContainEqual({
    action: "question.answered",
    result: "ok",
    details: { questionKind: "approval", decision: "allow", answeredBy: "person", proposalId: q.proposalId },
  });
  expect(rows).toContainEqual({
    action: "platform.call",
    result: "ok",
    details: { tool: "rows_create", tableId: s.table.id, proposalId: q.proposalId, item: 0 },
  });
  expect(JSON.stringify(rows)).not.toContain("sentinel-steered-row");
  expect(await telemetry.all()).not.toContain("sentinel-steered-row");

  // Made once: the same call asks again, and so does any other input.
  const job = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.expert.id };
  await s.context.db.update(runs).set({ status: "running" }).where(eq(runs.id, runId));
  const again = await callPlatformTool(s.context, job, "rows_create", values());
  const askedOf = (result: unknown) => /prop_[A-Za-z0-9_-]+/.exec((result as { error: string }).error)![0];
  expect(again).toEqual({ ok: false, error: steeredAsks(askedOf(again)) });
  expect(askedOf(again)).not.toBe(q.proposalId);
  // The same call before its Approval gives the same proposal, not one more; the exact declined call asks anew.
  expect(await callPlatformTool(s.context, job, "rows_create", values())).toEqual(again);
  const retried = await callPlatformTool(s.context, job, "rows_create", values("sentinel-declined-row"));
  expect(retried).toEqual({ ok: false, error: steeredAsks(askedOf(retried)) });
  expect(askedOf(retried)).not.toBe(first.proposalId);
  // Every row and memory write asks the same way, and changes nothing until approved; reads stay free, and an answer to
  // another Job is refused.
  const entry = { scope: "agent", path: "plan.md", name: "Plan", description: "The plan", type: "fact", body: "sentinel-steered-memory" };
  const rowId = made[0]!.id;
  const writes: [string, unknown][] = [
    ["rows_update", { id: rowId, values: { [field]: "Changed" } }],
    ["rows_delete", { ids: [rowId] }],
    ["memory_add", entry],
    ["memory_update", entry],
    ["memory_remove", { scope: "agent", path: "plan.md" }],
  ];
  for (const [name, input] of writes) {
    const asked = await callPlatformTool(s.context, job, name, input);
    expect(asked, name).toEqual({ ok: false, error: steeredAsks(askedOf(asked)) });
    const [stored] = await s.context.db
      .select({ items: proposals.items })
      .from(proposals)
      .where(eq(proposals.id, askedOf(asked)));
    expect(
      stored!.items.map((i) => i.tool),
      name,
    ).toEqual([name]);
  }
  expect((await call(router.rows.list, { tableId: s.table.id }, { context: s.context })).rows).toMatchObject([
    { id: rowId, values: { [field]: "sentinel-steered-row" } },
  ]);
  expect(await callPlatformTool(s.context, job, "memory_read", { scope: "agent", path: "plan.md" })).toMatchObject({ ok: false });
  expect(await callPlatformTool(s.context, job, "rows_list", { tableId: s.table.id })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "memory_read", { scope: "agent" })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "questions_answer", { questionId: "q_none", text: "Yes." })).toEqual({ ok: false, error: STEERED_REFUSED });
  const memory = await callPlatformTool(s.context, job, "memory_add", entry);
  // Approved, that exact entry is written once; a changed one asks again.
  await approveAs(s.context.db, askedOf(memory), s.context.ownerId);
  expect(await callPlatformTool(s.context, job, "memory_add", { ...entry, body: "Plan C." })).toMatchObject({
    ok: false,
    error: expect.stringContaining("request_approval"),
  });
  expect(await callPlatformTool(s.context, job, "memory_add", entry)).toEqual({ ok: true, output: { path: "plan.md" } });
  expect(await callPlatformTool(s.context, job, "memory_remove", { scope: "agent", path: "plan.md" })).toMatchObject({
    ok: false,
    error: expect.stringContaining("request_approval"),
  });
});

test("steered › a failed consult across the line tells Stem only that it failed, and steers nothing", async () => {
  const ids = { expert: "" };
  // Expert's model has no turn: its Job fails with the provider's error.
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Too bad." })], expert: [] });
  ids.expert = s.expert.id;
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Expert.");
  await answerConfirm(s, runId, "allow");
  const answer = await whenRun(s.engine, runId, async () => {
    const [q] = await consultRows(s, runId);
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
  await answerConfirm(s, runId, "allow");
  await whenRun(s.engine, runId, async () => {
    const [q] = await consultRows(s, runId);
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
  // Nobody was asked first: only Stem's consults wait for its person.
  expect(await s.context.db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
});

test("consult confirm › Stem's first consult waits for its person; Continue lets the next go, and a consult that would steer asks again", async () => {
  const ids = { expert: "", builder: "" };
  const secret = "sentinel-confirm-question";
  // Builder's turns come from Stem's script, in call order.
  const s = await setup({
    stem: [
      ask(() => ids.builder, `First ${secret}?`),
      () => ({ text: "Answer one." }),
      ask(() => ids.builder, "Second?"),
      () => ({ text: "Answer two." }),
      ask(() => ids.expert, "Third?"),
      () => ({ text: "Done." }),
    ],
    expert: [() => ({ text: "Plan B." })],
  });
  Object.assign(ids, { expert: s.expert.id, builder: s.builder.id });
  const telemetry = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask around.");

  // Nothing is sent before Continue: no Job of Builder, and the question is in no agent's inbox.
  const first = await confirmOf(s, runId);
  const [consult] = await consultRows(s, runId);
  expect(first).toMatchObject({ placement: "chat", addresseeId: s.context.ownerId, sessionId: null });
  expect(first.payload).toMatchObject({
    toolName: "consult_confirm",
    input: { consultId: consult!.id, agentId: s.builder.id, agent: "Builder", question: `First ${secret}?`, steers: false },
  });
  expect(consult).toMatchObject({ status: "pending", consultRunId: null, addresseeAgentId: null });
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.builder.id))).toEqual([]);

  // Continue: the first goes, the second goes without asking, the third would steer and asks.
  await s.engine.answer(first.id, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  const third = await confirmOf(s, runId);
  expect(third.payload).toMatchObject({ input: { agentId: s.expert.id, agent: "Expert", question: "Third?", steers: true } });
  expect((await consultRows(s, runId)).map((q) => q.status)).toEqual(["answered", "answered", "pending"]);
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.builder.id))).toHaveLength(2);
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.expert.id))).toEqual([]);

  await s.engine.answer(third.id, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  const run = await whenRun(s.engine, runId, async () => {
    const [row] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
    const step = await sessionStep(s.context.db, runId);
    return row?.steeredAt && step?.turnStatus === "idle" ? row : undefined;
  });
  expect(run.consultDecision).toBe("continue-steering");

  // Audited with ids and kinds, counted, and the question in neither.
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(sql`${audit.action} like 'consult.%'`)
    .orderBy(audit.id);
  expect(rows.filter((r) => r.action.startsWith("consult.c") || r.action === "consult.declined").map((r) => [r.action, r.details])).toEqual([
    ["consult.confirmAsked", { questionId: first.id, agentId: s.builder.id }],
    ["consult.continued", { questionId: first.id, agentId: s.builder.id }],
    ["consult.confirmAsked", { questionId: third.id, agentId: s.expert.id, reason: "steers" }],
    ["consult.continued", { questionId: third.id, agentId: s.expert.id, reason: "steers" }],
  ]);
  expect(JSON.stringify(await s.context.db.select({ details: audit.details }).from(audit))).not.toContain(secret);
  expect(await telemetry.metrics()).toContainEqual({ name: "dispand.consults.confirmed", attributes: { "dispand.consult.confirm": "continued" } });
  expect(await telemetry.all()).not.toContain(secret);
});

test("consult confirm › only the server's own Approval is one: a session's permission of that name is an ordinary one", () => {
  const payload = { kind: "permission" as const, toolName: CONSULT_CONFIRM, input: { steers: true }, canAlwaysAllow: false };
  expect(isConsultConfirm({ payload, sessionId: null })).toBe(true);
  expect(isConsultConfirm({ payload, sessionId: "session_1" })).toBe(false);
});

test("consult confirm › Don't consult refuses this consult and every later one in the conversation; a new conversation asks again", async () => {
  const ids = { builder: "" };
  const s = await setup({
    stem: [ask(() => ids.builder, "First?"), ask(() => ids.builder, "Second?"), () => ({ text: "Carrying on." }), ask(() => ids.builder, "Again?")],
    expert: [],
  });
  ids.builder = s.builder.id;
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Builder.");
  await answerConfirm(s, runId, "deny");
  await whenRun(s.engine, runId, async () => {
    const step = await sessionStep(s.context.db, runId);
    return step?.turnStatus === "idle" || undefined;
  });
  const refused = { kind: "consult", outcome: "failed", text: DECLINED };
  expect((await consultRows(s, runId)).map((q) => q.answer)).toEqual([refused, refused]);
  expect(await s.context.db.select().from(questions).where(eq(questions.kind, "approval"))).toHaveLength(1);
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.builder.id))).toEqual([]);
  const [run] = await s.context.db.select({ decision: runs.consultDecision }).from(runs).where(eq(runs.id, runId));
  expect(run!.decision).toBe("decline");
  expect((await s.context.db.select({ action: audit.action }).from(audit).where(eq(audit.action, "consult.declined"))).length).toBe(1);

  const next = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(next.runId, "Ask Builder again.");
  expect((await confirmOf(s, next.runId)).payload).toMatchObject({ input: { question: "Again?" } });
});

test("consult confirm › a consult waiting behind another's Approval is asked once that one ends without an answer", async () => {
  const ids = { expert: "", builder: "" };
  const s = await setup({
    stem: [ask(() => ids.builder, "First?"), () => ({ text: "Carrying on." }), () => ({ text: "Done." })],
    expert: [() => ({ text: "Plan B." })],
  });
  Object.assign(ids, { expert: s.expert.id, builder: s.builder.id });
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask around.");
  // One Approval at a time: the first consult's, the second waits behind it.
  expect((await confirmOf(s, runId)).payload).toMatchObject({ input: { agentId: s.builder.id } });
  // A second consult asked meanwhile, as a CLI session's concurrent asks do: pending, with no Job and no Approval of its own.
  const [first] = await consultRows(s, runId);
  await s.context.db.insert(questions).values({
    ...first!,
    id: "q_second",
    runnerQuestionId: "cq_second",
    payload: { ...first!.payload, agentId: s.expert.id, question: "Second?" } as never,
    createdAt: new Date(first!.createdAt.getTime() + 1),
  });
  // Builder deleted: its consult ends and its Approval goes, unanswered. The second is asked now.
  await call(router.agents.delete, { id: s.builder.id }, { context: s.context });
  expect((await confirmOf(s, runId)).payload).toMatchObject({ input: { agentId: s.expert.id, question: "Second?" } });
});

test("consult confirm › a consult whose opening failed after its person's Continue opens on the next tick, with no restart", async () => {
  const ids = { builder: "" };
  // Builder's turn comes from Stem's script, in call order.
  const s = await setup({ stem: [ask(() => ids.builder, "First?"), () => ({ text: "Builder's answer." }), () => ({ text: "Done." })], expert: [] });
  ids.builder = s.builder.id;
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask around.");
  const first = await confirmOf(s, runId);
  // Behind its person's Approval, the tick leaves it: no Job, no second Approval.
  await s.engine.redrain();
  expect(await consultRows(s, runId)).toMatchObject([{ status: "pending", consultRunId: null }]);
  expect(await confirmOf(s, runId)).toMatchObject({ id: first.id });

  const consults = (s.engine as unknown as { consults: { openWaitingConsults(runIds: string[]): Promise<void> } }).consults;
  const open = vi.spyOn(consults, "openWaitingConsults").mockRejectedValueOnce(new Error("connection lost"));
  onTestFinished(() => open.mockRestore());
  // Recorded, and the person isn't told of a failure that isn't theirs; the consult still waits.
  await answerConfirm(s, runId, "allow");
  expect(open).toHaveBeenCalledTimes(1);
  expect(await consultRows(s, runId)).toMatchObject([{ status: "pending", consultRunId: null }]);

  // The scheduler's tick, on this engine and with no organization gate, opens it.
  await s.engine.redrain();
  const [opened] = await consultRows(s, runId);
  expect(opened!.consultRunId).toEqual(expect.any(String));
  expect(await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, s.builder.id))).toEqual([{ id: opened!.consultRunId }]);
});

test("consult confirm › an unattended Stem Job's consult waits on a question in its person's Inbox", async () => {
  const ids = { builder: "" };
  const s = await setup({ stem: [ask(() => ids.builder, "Which plan?")], expert: [] });
  ids.builder = s.builder.id;
  await call(
    router.triggers.update,
    { id: s.stem.reviewTriggerId!, enabled: true, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    { context: s.context },
  );
  const [review] = await s.context.db.select({ at: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, s.stem.reviewTriggerId!));
  const [runId] = await new Scheduler(s.context.db, s.engine, { now: () => new Date(review!.at!.getTime() + 30_000) }).tick();
  if (!runId) throw new Error("the review didn't fire");
  const q = await confirmOf(s, runId);
  expect(q).toMatchObject({ placement: "notifications", addresseeId: s.context.ownerId });
  const [run] = await s.context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  expect(run!.status).toBe("waiting");
  expect(await s.context.db.select().from(runs).where(eq(runs.agentId, s.builder.id))).toEqual([]);
});
