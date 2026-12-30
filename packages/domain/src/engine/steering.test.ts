import { givePermissions } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ModelTurn, TurnInput } from "../cloud/model-client.ts";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { agents, agentSkills, audit, modelPrices, proposals, questions, runners, runs, skillPackages, stepRuns, tools } from "../db/schema.ts";
import { offerForQuestion } from "../agents/remember.ts";
import { exposedName } from "../platform/exposed.ts";
import { sessionTooling, toolingOf } from "./tooling.ts";
import { callPlatformTool } from "../platform/call.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { STEERED_NEEDS_PROPOSAL, STEERED_REFUSED, steeredAsks } from "../platform/steered.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import {
  approveAs,
  jobIdentity,
  jobStepOf,
  ownerContext,
  personContext,
  runEnded,
  runnerWithClis,
  stopsBeforeEmptied,
  whenRun,
  stemOf,
} from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { createEngine } from "./cli-harness.ts";
import { CONSULTED_FAILED, consultProblem, deliveryProblem, NOT_LISTED, STEERED } from "./consults.ts";
import { markSteered, owesSteeredStart, steersSession, toolsAskAlways } from "./steering.ts";
import { NOT_TOOLS, PLATFORM_TOOLS } from "../platform/tools.ts";

// Steered Jobs (SECURITY.md): an agent with `configure`, Stem or another, consults agents on both sides of it; an
// answer from an agent without it steers the conversation, which then asks before every change, consults
// nobody, and reads freely. A CLI session reaches both sides on a runner that takes steered starts (protocol 46), the same side
// on an older one, and an agent without `configure` never consults one that has it.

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
  const stem = await stemOf(context, harness.id);
  return { context, engine, harness, table, expert, builder, stem };
}

const ask =
  (to: () => string, question = "Which plan?"): Turn =>
  () => ({ toolCalls: [{ id: `c_${question}`, name: "ask", args: { to: to(), questions: [{ question }] } }] });

type Setup = Awaited<ReturnType<typeof setup>>;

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
    (await toolingOf(s.context.db, { id: "run_none", workspaceId: s.context.workspaceId, snapshot: null, steeredAt }, s.stem.agentId)).skills.map(
      (k) => k.packageId,
    );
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
      const step = await jobStepOf(context.db, runId);
      return step.status === "failed" || step.start?.steered ? step : undefined;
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
  await givePermissions(s.context.db, s.stem.agentId, "tool_mail", { unasked: ["read"] });
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, "Ask Expert which plan.");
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
  expect(refused.map((r) => r.details)).toContainEqual({ tool: "rows_create", tableId: s.table.id, reason: "steered-propose" });
  // It consults nobody, and reads stay free.
  expect(await consultProblem(s.context.db, runId, s.expert.id)).toBe(STEERED);
  expect(await consultProblem(s.context.db, runId, s.builder.id)).toBe(STEERED);
  expect(await callPlatformTool(s.context, job, "rows_list", { tableId: s.table.id })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "memory_read", { scope: "workspace" })).toMatchObject({ ok: true });
  const field = { id: name.id, type: "number" };
  expect(await callPlatformTool(s.context, job, "fields_retype", { ...field, dryRun: true })).toMatchObject({ ok: true });
  expect(await callPlatformTool(s.context, job, "fields_retype", { ...field, dryRun: false })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  // So does an import's dry run, which adds nothing: only the import itself waits for a proposal.
  const file = { tableId: s.table.id, attachmentId: "att_none" };
  expect(await callPlatformTool(s.context, job, "rows_import_file", { ...file, dryRun: true })).not.toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  expect(await callPlatformTool(s.context, job, "rows_import_file", { ...file, dryRun: false })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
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
  const stem = await stemOf(context, harness.id);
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
  const stem = await stemOf(context, harness.id);
  const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context });
  const step = await whenRun(context.engine, runId, async () => {
    const found = await sessionStep(context.db, runId);
    return found?.start ? found : undefined;
  });
  expect(step.start!.askTargets?.map((t) => t.id).sort()).toEqual([builder.id, expert.id].sort());
  expect(step.start!.steered).toBeUndefined();
});

test("steered › an agent without configure consults its own side only, and the answer steers nothing", async () => {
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
  // Builder, which has `configure`, isn't offered to it.
  expect(run.snapshot!.consults!.map((c) => c.agentId)).toEqual([s.expert.id]);
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "job.steered"))).toEqual([]);
  // Nobody was asked first.
  expect(await s.context.db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
});

test("steered › any agent with configure consults both sides at once, with nobody asked first, and only the other side's answer steers it", async () => {
  const ids = { expert: "", builder: "" };
  // Operator's and Builder's turns come from the first script, in call order.
  const s = await setup({
    stem: [ask(() => ids.builder, "First?"), () => ({ text: "Plan A." }), ask(() => ids.expert, "Second?"), () => ({ text: "Done." })],
    expert: [() => ({ text: "Plan B." })],
  });
  Object.assign(ids, { expert: s.expert.id, builder: s.builder.id });
  const operator = await call(
    router.agents.create,
    { name: "Operator", harnessId: s.harness.id, systemPrompt: "You are Operator.", bundles: ["configure"], consultMode: "auto" },
    { context: s.context },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: operator.id, name: "Go", instructions: "Find out the plan.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  const run = await runEnded(s.engine, runId);
  expect(run.status).toBe("succeeded");
  expect(run.snapshot!.consults!.map((c) => c.agentId).sort()).toEqual([s.builder.id, s.expert.id, s.stem.agentId].sort());
  const [first, second] = await consultRows(s, runId);
  expect([first!.answer, second!.answer]).toMatchObject([
    { outcome: "answered", text: "Plan A." },
    { outcome: "answered", text: "Plan B." },
  ]);
  expect(await s.context.db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
  const steered = await s.context.db.select({ jobId: audit.jobId, details: audit.details }).from(audit).where(eq(audit.action, "job.steered"));
  expect(steered).toEqual([{ jobId: runId, details: { reason: "consult-answer", questionId: second!.id, consultedJobId: second!.consultRunId } }]);
  expect(await consultProblem(s.context.db, runId, s.builder.id)).toBe(STEERED);
});

test("consults › from a private chat with any agent that has configure, what it consults is its person's alone: nobody else reads or answers it, and it reads only itself and saves nothing", async () => {
  const ids = { expert: "", builder: "" };
  // Operator's and Builder's turns come from the first script, in call order: Builder asks a question of its own before it answers.
  const which = { questions: [{ question: "Which client?", header: "Client", options: [{ label: "Acme" }] }] };
  const s = await setup({
    stem: [
      ask(() => ids.builder, "First?"),
      () => ({ toolCalls: [{ id: "c_which", name: "ask_user", args: which }] }),
      () => ({ text: "Plan A." }),
      ask(() => ids.expert, "Second?"),
      () => ({ text: "Done." }),
    ],
    expert: [() => ({ text: "Plan B." })],
  });
  Object.assign(ids, { expert: s.expert.id, builder: s.builder.id });
  const { db, workspaceId } = s.context;
  // Builder may ask people (in a conversation, that names nobody else), reads Jobs and learns.
  const rights = { escalateMode: "auto" as const, selfLearning: ["workspace" as const], bundles: ["data" as const, "configure" as const], allTables: true };
  await db.update(agents).set(rights).where(eq(agents.id, s.builder.id));
  const operator = await call(
    router.agents.create,
    { name: "Operator", harnessId: s.harness.id, systemPrompt: "You are Operator.", bundles: ["configure"], consultMode: "auto" },
    { context: s.context },
  );
  const chat = await call(
    router.triggers.create,
    { agentId: operator.id, name: "Talk", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: s.context },
  );
  const ana = await personContext(s.context, "ana", "member");
  const others = [await personContext(s.context, "bo", "member"), await personContext(s.context, "mia", "manager"), s.context];
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context: ana });
  await s.engine.sendChat(runId, "Ask them which plan.");
  const question = await vi.waitFor(async () => {
    const [row] = await db.select().from(questions).where(eq(questions.kind, "question"));
    expect(row).toBeDefined();
    return row!;
  });
  // Ana is asked, and nobody after her.
  expect(question).toMatchObject({ status: "pending", addresseeId: "ana", route: { hop: 0 } });
  const answer = { kind: "choice" as const, answers: { "Which client?": "Acme" } };
  for (const other of others) {
    expect(await call(router.questions.list, { status: "all" }, { context: other })).toEqual([]);
    await expect(call(router.questions.answer, { questionId: question.id, answer }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  // Builder finds its own run among the Jobs, not the chat that asked, and saves no memory.
  const job = { runId: question.runId!, ownerId: "ana", workspaceId, agentId: s.builder.id };
  expect(await callPlatformTool(s.context, job, "jobs_list", {})).toMatchObject({ ok: true, output: [{ id: job.runId }] });
  expect(await callPlatformTool(s.context, job, "jobs_get", { id: runId })).toMatchObject({ ok: false });
  const entry = { scope: "workspace", path: "plan.md", name: "Plan", description: "The plan", type: "fact", body: "Plan A." };
  expect(await callPlatformTool(s.context, job, "memory_add", entry)).toEqual({ ok: false, error: expect.stringContaining("writes to no memory") });
  await call(router.questions.answer, { questionId: question.id, answer }, { context: ana });
  // Expert, without configure, is consulted next, and its answer steers the chat.
  await whenRun(s.engine, runId, async () => {
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    return run?.steeredAt && (await sessionStep(db, runId))?.turnStatus === "idle" ? run : undefined;
  });
  const consulted = (await consultRows(s, runId)).map((q) => q.consultRunId!);
  expect(consulted).toHaveLength(2);
  for (const id of [runId, ...consulted]) {
    expect((await call(router.jobs.get, { id }, { context: ana })).id).toBe(id);
    for (const other of others) await expect(call(router.jobs.get, { id }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  for (const other of others) expect(await call(router.jobs.list, {}, { context: other })).toEqual([]);
  // No card came first, and the Audit never holds a question.
  expect(await db.select().from(questions).where(eq(questions.kind, "approval"))).toEqual([]);
  expect(JSON.stringify(await db.select().from(audit))).not.toMatch(/First\?|Second\?|Which client/);
});

// Keep its own settings (`agents.keepsOwnSettings`): after a consult steers its Job, an agent with `configure` may keep its tools'
// own settings. Only consults' answers: any other outside text makes them ask again. The rest of steering holds.

/** Gives Stem the Mail tool, whose `read` runs unasked, and has a person set what it does after a consult. */
async function mailOnStem(s: Setup, keepsOwnSettings: boolean) {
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
  await givePermissions(s.context.db, s.stem.agentId, "tool_mail", { unasked: ["read"] });
  await call(router.agents.setConsultSteering, { agentId: s.stem.agentId, keepsOwnSettings }, { context: s.context });
}

/** What Stem's session may run unasked of Mail now. */
const mailUnasked = async (s: Setup, runId: string) =>
  (await sessionTooling(s.context.db, (await sessionStep(s.context.db, runId))!.sessionId!)).httpTools.find((t) => t.id === "tool_mail")!.unasked;

/** Stem's conversation, once the answer of `to` steered it and its turn ended. */
async function consulted(s: Setup, ask: string) {
  const { runId } = await call(router.jobs.start, { triggerId: s.stem.triggerId }, { context: s.context });
  await s.engine.sendChat(runId, ask);
  return whenRun(s.engine, runId, async () => {
    const [row] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
    const step = await sessionStep(s.context.db, runId);
    return row?.steeredAt && step?.turnStatus === "idle" ? row : undefined;
  });
}

test("consult steering › by default a consult across the line makes every tool ask: the agent keeps asking", async () => {
  const ids = { expert: "" };
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Thanks." })], expert: [() => ({ text: "Plan B." })] });
  ids.expert = s.expert.id;
  await mailOnStem(s, false);
  const run = await consulted(s, "Ask Expert which plan.");
  expect(run.steeredByConsult).toBe(true);
  expect(await toolsAskAlways(s.context.db, run, s.stem.agentId)).toBe(true);
  expect(await mailUnasked(s, run.id)).toEqual([]);
});

test("consult steering › kept, its tools keep their own settings after the consult and it may consult; changes and remembering stay steered; read at each use", async () => {
  const ids = { expert: "" };
  const s = await setup({ stem: [ask(() => ids.expert), () => ({ text: "Thanks." })], expert: [() => ({ text: "Plan B." })] });
  ids.expert = s.expert.id;
  await mailOnStem(s, true);
  const run = await consulted(s, "Ask Expert which plan.");
  const runId = run.id;
  expect(run.steeredByConsult).toBe(true);
  expect(await mailUnasked(s, runId)).toEqual(["read"]);
  // A change through Dispand still needs a person's approval, and an approval offers nothing to remember. It may consult: the Job
  // made for its question starts steered (`consult-steered.test.ts`).
  const job = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.stem.agentId };
  expect(await callPlatformTool(s.context, job, "tables_create", { name: "Matters" })).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  const name = (await call(router.tables.get, { id: s.table.id }, { context: s.context })).fields[0]!;
  const row = { tableId: s.table.id, values: { [name.id]: "Acme" } };
  expect(await callPlatformTool(s.context, job, "rows_create", row)).toEqual({ ok: false, error: STEERED_NEEDS_PROPOSAL });
  expect(await consultProblem(s.context.db, runId, s.expert.id)).toBeNull();
  const session = (await sessionStep(s.context.db, runId))!.sessionId!;
  const permission = {
    kind: "permission" as const,
    toolName: `mcp__job_tools__${exposedName({ id: "tool_mail", name: "Mail" }, "read")}`,
    input: {},
    canAlwaysAllow: false,
  };
  expect((await offerForQuestion(s.context.db, { sessionId: session, questionId: "q_offer", payload: permission }))?.remember).toMatchObject({ scopes: [] });
  // Switched back, the running Job asks at its next call; on again, it doesn't.
  await call(router.agents.setConsultSteering, { agentId: s.stem.agentId, keepsOwnSettings: false }, { context: s.context });
  expect(await mailUnasked(s, runId)).toEqual([]);
  await call(router.agents.setConsultSteering, { agentId: s.stem.agentId, keepsOwnSettings: true }, { context: s.context });
  expect(await mailUnasked(s, runId)).toEqual(["read"]);
  // On a runner, its session starts and goes on as an ordinary one, its CLI's own permission mode included: nothing makes it
  // start steered, and a session started unsteered keeps receiving. Switched off, it owes a steered start at its next write.
  const step = (await sessionStep(s.context.db, runId))!;
  const { runnerId } = await runnerWithClis(s.context);
  const { steered: _steered, ...unsteered } = step.start!;
  await s.context.db.update(stepRuns).set({ runnerId, start: unsteered }).where(eq(stepRuns.id, step.id));
  expect(await steersSession(s.context.db, runId)).toBe(false);
  expect(await owesSteeredStart(s.context.db, step)).toBe(false);
  await call(router.agents.setConsultSteering, { agentId: s.stem.agentId, keepsOwnSettings: false }, { context: s.context });
  expect(await steersSession(s.context.db, runId)).toBe(true);
  expect(await owesSteeredStart(s.context.db, step)).toBe(true);
  await call(router.agents.setConsultSteering, { agentId: s.stem.agentId, keepsOwnSettings: true }, { context: s.context });
  expect(await owesSteeredStart(s.context.db, step)).toBe(false);
  // Text read from a skill directory or a marketplace steers as before: every tool asks again, with a row that says why.
  await s.context.db.transaction((tx) => markSteered(tx, runId, "plugins-discover"));
  expect(await steersSession(s.context.db, runId)).toBe(true);
  expect(await owesSteeredStart(s.context.db, step)).toBe(true);
  expect(await mailUnasked(s, runId)).toEqual([]);
  const [after] = await s.context.db.select({ byConsult: runs.steeredByConsult }).from(runs).where(eq(runs.id, runId));
  expect(after!.byConsult).toBe(false);
  const reasons = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.steered"), eq(audit.jobId, runId)));
  expect(reasons.map((r) => (r.details as { reason: string }).reason)).toEqual(["consult-answer", "plugins-discover"]);
  // A later consult's answer doesn't take that back.
  await s.context.db.transaction((tx) => markSteered(tx, runId, "consult-answer", {}, true));
  expect(await mailUnasked(s, runId)).toEqual([]);
});

test("consult steering › kept, an answer from a Job that read other outside text steers as that text does: every tool asks", async () => {
  const ids = { builder: "" };
  // Builder's prompt isn't Expert's: its turn comes from the same script as Stem's, in call order.
  const s = await setup({ stem: [ask(() => ids.builder), () => ({ text: "Plan A." }), () => ({ text: "Thanks." })], expert: [] });
  ids.builder = s.builder.id;
  // Builder carries a community skill: each of its Jobs is steered from its start.
  await s.context.db.insert(skillPackages).values({
    id: "skillpkg_review",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "review-code",
    description: "Reviews code.",
    community: true,
  });
  await s.context.db.insert(agentSkills).values({ agentId: s.builder.id, packageId: "skillpkg_review" });
  await mailOnStem(s, true);
  const run = await consulted(s, "Ask Builder.");
  expect(run.steeredByConsult).toBe(false);
  expect(await mailUnasked(s, run.id)).toEqual([]);
});

test("consult steering › only a person sets it, on the agent's page, for an agent that changes the workspace; nothing else carries it", async () => {
  const s = await setup({ stem: [], expert: [] });
  const set = (agentId: string, keepsOwnSettings: boolean, context: object = s.context) =>
    call(router.agents.setConsultSteering, { agentId, keepsOwnSettings }, { context: context as typeof s.context });
  const kept = async (agentId: string) => (await s.context.db.select({ keeps: agents.keepsOwnSettings }).from(agents).where(eq(agents.id, agentId)))[0]!.keeps;
  // Never a tool, a Job (even one applying an approved proposal) or a page.
  expect(NOT_TOOLS).toContain("agents.setConsultSteering");
  expect(PLATFORM_TOOLS.map((t) => t.path)).not.toContain("agents.setConsultSteering");
  await expect(set(s.builder.id, true, { ...s.context, job: await jobIdentity(s.context, s.builder.id) })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(set(s.builder.id, true, { ...s.context, pageAct: async () => {} })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // An agent without `configure` has no such setting.
  await expect(set(s.expert.id, true)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await kept(s.expert.id)).toBe(false);
  // A member of the workspace sets it, recorded as a change of the agent's permissions.
  const member = await personContext(s.context, "user_mia", "member");
  await set(s.builder.id, true, member);
  expect(await kept(s.builder.id)).toBe(true);
  const [changed] = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, s.builder.id)))
    .orderBy(desc(audit.at))
    .limit(1);
  expect(changed!.details).toMatchObject({ permissions: "changed" });
  // What an agent, a proposal, a page or a plugin's template makes or saves goes through create and update, which leave it as it is.
  const made = await call(
    router.agents.create,
    { name: "Maker", harnessId: s.harness.id, systemPrompt: "", bundles: ["configure"], keepsOwnSettings: true } as never,
    { context: s.context },
  );
  expect(await kept(made.id)).toBe(false);
  const read = await call(router.agents.get, { id: made.id }, { context: s.context });
  await call(router.agents.update, { id: made.id, name: "Maker", harnessId: s.harness.id, systemPrompt: "", keepsOwnSettings: true } as never, {
    context: s.context,
  });
  expect(read.keepsOwnSettings).toBe(false);
  expect(await kept(made.id)).toBe(false);
  // Losing `configure` starts it again from asking: granting it back doesn't bring it.
  await call(router.agents.update, { id: s.builder.id, name: "Builder", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  expect(await kept(s.builder.id)).toBe(false);
});
