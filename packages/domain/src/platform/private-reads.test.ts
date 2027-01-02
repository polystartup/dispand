import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { conversationReads, messages, questions, runLimits, runners, runs } from "../db/schema.ts";
import { closedLimit } from "../access/limit-writes.ts";
import { TRIGGERS } from "../workspace/private-reads.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { router } from "../rpc/router.ts";
import { ERROR_NOT_HELD } from "../runners/serves.ts";
import { harnessIn, ownerContext, personContext, recordingHub } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "./call.ts";
import { agentStep } from "../engine/test-support.ts";

// What a private conversation read of its person's others with the same agent is recorded as it reads it
// (`workspace/private-reads.ts`). Every tool is listed: one that tells what a run says records it, and the others give
// ids, names and counts at most. A new tool fails until it is listed, and one listed as recording has its case below.

type Other = { runId: string; questionId: string };
/** The tools that tell of other runs, each with the input by which it reads `other`. */
const RECORDS: Record<string, (other: Other) => object> = {
  jobs_list: () => ({}),
  jobs_get: ({ runId }) => ({ id: runId }),
  jobs_def: ({ runId }) => ({ runId }),
  questions_list: () => ({}),
  questions_get: ({ questionId }) => ({ questionId }),
  workspace_review: () => ({}),
};

/** Records what it reads of a person's private memory, which other conversations wrote: its cases are in `memory/private.test.ts`. */
const RECORDS_MEMORY = ["memory_read"];

/** Records that it read its person's private triggers: its cases are in `triggers/private-writes.test.ts`. */
const RECORDS_TRIGGERS = ["triggers_list", "triggers_get", "triggers_update"];

/** The tools that tell nothing of what another run says, by why. */
const NO_RUN_CONTENT: Record<string, string[]> = {
  "the setups Dispand ships, the same for everyone": ["starters_get"],
  "the workspace's own rows and settings": [
    "tables_list",
    "tables_get",
    "rows_list",
    "rows_get",
    "rows_summary",
    "agents_list",
    "agents_get",
    "agents_tool_ask",
    "harnesses_limits",
    "workflows_list",
    "workflows_get",
    "pages_list",
    "pages_get",
    "tools_list",
    "tools_get",
    "tools_catalog",
    "plugins_list",
    "skills_read",
  ],
  "ids, names, amounts and counts": [
    "agents_record",
    "audit_list",
    "jobs_did",
    "spending_month",
    "spending_agent",
    "spending_trigger",
    "spending_job",
    "workspace_checkpoint",
    "workspace_teams",
  ],
  "a Job's id alone: each reader of the card reads that Job with their own rights": ["jobs_show"],
  "how Jobs it may read ended (done, failed, stopped), read again with its rights when its wait is over: none of their words": ["jobs_wait"],
  "a file of the Job's own, or of a table it works on": ["files_read", "files_search", "files_save", "rows_import_file"],
  "the conversation's own": ["propose", "setup_propose", "proposal_apply", "setup_readiness", "setup_steps", "artifact_show", "plugin_decide", "notes_propose"],
  "text from outside the workspace": ["plugins_discover", "plugins_preview", "skills_search"],
  "a write: what it answers is what it made": [
    "notes_leave",
    "settle_call",
    "report_proof",
    "check_now",
    "decide_check",
    "rows_create",
    "rows_update",
    "rows_delete",
    "tables_create",
    "tables_rename",
    "tables_set_primitive",
    "tables_delete",
    "fields_create",
    "fields_update",
    "fields_reorder",
    "fields_delete",
    "fields_retype",
    "agents_create",
    "agents_update",
    "agents_draft",
    "agents_delete",
    "agents_create_from_template",
    "agents_duplicate",
    "agents_unlink",
    "agents_set_tool_permission",
    "harnesses_set_limit",
    "workspace_set_checkpoint",
    "workspace_create_team",
    "workspace_update_team",
    "workspace_delete_team",
    "spending_set_budget",
    "spending_set_job_limit",
    "spending_set_price",
    "spending_set_time_zone",
    "spending_set_runner_plan_limit",
    "spending_set_plan_limit",
    "workflows_save",
    "triggers_create",
    "triggers_hold",
    "triggers_release",
    "triggers_delete",
    "tools_add",
    "tools_add_from_catalog",
    "tools_delete",
    "marketplaces_add",
    "plugins_install",
    "questions_answer",
    "memory_add",
    "memory_update",
    "memory_remove",
    "pages_build",
    "skills_write",
  ],
};

test("private reads › every tool records what it reads of another run, or tells nothing of one", () => {
  const listed = [...Object.keys(RECORDS), ...RECORDS_MEMORY, ...RECORDS_TRIGGERS, ...Object.values(NO_RUN_CONTENT).flat()];
  expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual(listed.sort());
});

const SECRET = "Should the merger with the other firm go ahead?";

/** Ana, a member, with Quill, an agent that reads every Job, and Clerk, another; `other`, her chat with Quill, where Clerk was consulted and asked Quill something. */
async function setup() {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const ana = await personContext(owner, "ana", "member");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const agentOf = async (name: string) => {
    const { id } = await call(
      router.agents.create,
      { name, harnessId, systemPrompt: "", bundles: ["configure", "data"], dataTables: "all" },
      { context: owner },
    );
    const trigger = async (placement: "chat" | "button") =>
      (await call(router.triggers.create, { agentId: id, name: placement, instructions: SECRET, config: { kind: "manual", placement } }, { context: owner }))
        .id;
    return { id, chat: await trigger("chat"), button: await trigger("button") };
  };
  const [quill, clerk] = [await agentOf("Quill"), await agentOf("Clerk")];
  /** Ana's Job from `triggerId`, in `conversationId` when an agent there consulted it. */
  const start = async (agent: typeof quill, placement: "chat" | "button", conversationId?: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: agent[placement] }, { context: ana });
    if (conversationId) await db.update(runs).set({ conversationId }).where(eq(runs.id, runId));
    return { runId, ownerId: "ana", workspaceId, agentId: agent.id };
  };
  const chat = await start(quill, "chat");
  const consulted = await start(clerk, "button", chat.runId);
  const ask = async (id: string, runId: string, more: object) => {
    await db
      .insert(questions)
      .values({ id, ownerId: "ana", runId, placement: "chat", status: "pending", createdAt: new Date(Date.now() - 4 * 86_400_000), ...more } as never);
    return id;
  };
  const step = await agentStep(db, chat.runId);
  await db.insert(messages).values({ id: "msg_secret", ownerId: "ana", runId: chat.runId, stepRunId: step.id, role: "user", text: SECRET });
  const questionId = await ask("q_consult", consulted.runId, {
    kind: "consult",
    payload: { kind: "consult", agentId: quill.id, question: SECRET },
    addresseeAgentId: quill.id,
  });
  await ask("q_open", chat.runId, { kind: "question", payload: { kind: "free", question: SECRET }, addresseeId: "ana" });
  const other = { runId: chat.runId, questionId };
  const tool = (job: JobIdentity, name: string, input: object = {}) => callPlatformTool(owner, job, name, input);
  const recorded = () => db.select().from(conversationReads);
  return { owner, ana, db, quill, clerk, start, ask, other, consulted, tool, recorded };
}

test("private reads › each tool that reads another private conversation with the same agent records it once, and nothing once it is shared", async () => {
  const s = await setup();
  const reader = await s.start(s.quill, "chat");
  for (const [name, input] of Object.entries(RECORDS)) {
    for (let i = 0; i < 2; i++) {
      const read = await s.tool(reader, name, input(s.other));
      expect(read, name).toMatchObject({ ok: true });
      // It did read the other one: an empty answer would record nothing for that reason.
      expect(
        [s.other.runId, SECRET].some((text) => JSON.stringify(read).includes(text)),
        name,
      ).toBe(true);
    }
    expect(await s.recorded(), name).toEqual([{ conversationId: reader.runId, source: s.other.runId }]);
    await s.db.delete(conversationReads);
  }
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, s.other.runId));
  for (const [name, input] of Object.entries(RECORDS)) expect(await s.tool(reader, name, input(s.other)), name).toMatchObject({ ok: true });
  expect(await s.recorded()).toEqual([]);
});

test("private reads › a Job read by a tool brings the limits of its conversation: whatever reads it is held back from sharing as it is", async () => {
  const s = await setup();
  // On Ana's runner: what the read brings, a deleted trigger's limit, holds the answer for her alone (`holdsRun`).
  await s.db.update(runners).set({ ownerId: "ana" });
  for (const [name, input] of Object.entries(RECORDS)) {
    const reader = await s.start(s.quill, "chat");
    // The conversation read holds a restricted item, and read its person's private triggers.
    await s.db.insert(runLimits).values({ runId: s.other.runId, itemType: "trigger", itemId: "trg_gone" }).onConflictDoNothing();
    await s.db.insert(conversationReads).values({ conversationId: s.other.runId, source: TRIGGERS }).onConflictDoNothing();
    expect(await closedLimit(s.db, reader.runId, "ana"), name).toBeUndefined();
    expect(await s.tool(reader, name, input(s.other)), name).toMatchObject({ ok: true });
    expect(await closedLimit(s.db, reader.runId, "ana"), name).toEqual({});
    expect(
      await s.db.select({ source: conversationReads.source }).from(conversationReads).where(eq(conversationReads.conversationId, reader.runId)),
      name,
    ).toContainEqual({ source: TRIGGERS });
    expect(await s.db.select({ itemId: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, reader.runId)), name).toContainEqual({
      itemId: "trg_gone",
    });
  }
});

test("private reads › a consulted Job, a Job in no conversation, a shared conversation and one that reads itself record nothing", async () => {
  const s = await setup();
  const [own, shared] = [await s.start(s.quill, "chat"), await s.start(s.quill, "chat")];
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, shared.runId));
  for (const job of [await s.start(s.quill, "button", s.other.runId), await s.start(s.quill, "button"), shared])
    for (const [name, input] of Object.entries(RECORDS)) {
      await s.tool(job, name, input(s.other));
      await s.tool(job, name, input({ ...s.other, runId: job.runId }));
    }
  for (const name of ["jobs_get", "jobs_def"]) {
    expect(await s.tool(own, name, RECORDS[name]!({ ...s.other, runId: own.runId }))).toMatchObject({ ok: true });
    // Ana's chat with another agent isn't read, so isn't recorded.
    expect(await s.tool(own, name, RECORDS[name]!({ ...s.other, runId: (await s.start(s.clerk, "chat")).runId }))).toMatchObject({ ok: false });
  }
  expect(await s.recorded()).toEqual([]);
});

test("private reads › what a conversation consulted counts as that conversation, once, and still does when it is erased", async () => {
  const s = await setup();
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const reader = await s.start(s.quill, "chat");
  for (const id of [s.consulted.runId, s.other.runId]) expect(await s.tool(reader, "jobs_get", { id })).toMatchObject({ ok: true });
  expect(await s.recorded()).toEqual([{ conversationId: reader.runId, source: s.other.runId }]);
  expect((await telemetry.metrics()).filter((m) => m.name === "dispand.conversation.reads").map((m) => m.attributes)).toEqual([
    { "dispand.read.kind": "conversation" },
  ]);
  await s.db.delete(runs).where(eq(runs.id, s.other.runId));
  expect(await s.recorded()).toHaveLength(1);
  await s.db.delete(runs).where(eq(runs.id, reader.runId));
  expect(await s.recorded()).toEqual([]);
});

test("private reads › a review records the conversation whose refusal leaves a signal out, not one that changes nothing", async () => {
  const s = await setup();
  const { id } = await call(router.agents.create, { name: "Idle", harnessId: `harness_${s.owner.workspaceId}`, systemPrompt: "" }, { context: s.owner });
  await s.db.delete(questions).where(eq(questions.id, "q_open"));
  const reader = await s.start(s.quill, "chat");
  const refuse = (question: string, key: string) =>
    s.ask(question, s.other.runId, {
      kind: "approval",
      status: "answered",
      payload: { kind: "permission", toolName: "request_approval", input: { message: key }, canAlwaysAllow: false },
      answer: { kind: "permission", decision: "deny" },
      answeredAt: new Date(),
      addresseeId: "ana",
    });
  await refuse("q_gone", "agent-without-trigger:agent_gone");
  expect(JSON.stringify(await s.tool(reader, "workspace_review"))).toContain(id);
  expect(await s.recorded()).toEqual([]);
  await refuse("q_idle", `agent-without-trigger:${id}`);
  expect(JSON.stringify(await s.tool(reader, "workspace_review"))).not.toContain(id);
  expect(await s.recorded()).toEqual([{ conversationId: reader.runId, source: s.other.runId }]);
});

test("private reads › a failed call's error goes to no runner that can't hold the run either: its reason may name what it read", async () => {
  const s = await setup();
  const reader = await s.start(s.quill, "chat");
  const missing = await s.tool(reader, "jobs_get", { id: "run_none" });
  expect(missing).toMatchObject({ ok: false });
  expect(missing).not.toEqual({ ok: false, error: ERROR_NOT_HELD });
  // It read a table only managers open, and the runner's registrant is gone.
  await s.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, reader.runId));
  await s.db.update(runners).set({ ownerId: null });
  expect(await s.tool(reader, "jobs_get", { id: "run_none" })).toEqual({ ok: false, error: ERROR_NOT_HELD });
});

test("private reads › a read that can't be recorded fails, and gives nothing", async () => {
  const s = await setup();
  const reader = await s.start(s.quill, "chat");
  await s.db.execute(sql`alter table conversation_reads add constraint refused check (false)`);
  onTestFinished(async () => void (await s.db.execute(sql`alter table conversation_reads drop constraint refused`)));
  for (const [name, input] of Object.entries(RECORDS))
    expect(await s.tool(reader, name, input(s.other)), name).toEqual({ ok: false, error: "The tool failed" });
  // What isn't private needs no record.
  expect(await s.tool(reader, "jobs_get", { id: reader.runId })).toMatchObject({ ok: true });
});

test("private reads › runs.get tells a conversation's reads to its person alone, once shared too: never to a colleague, a manager, the owner or a Job", async () => {
  const s = await setup();
  const mia = await personContext(s.owner, "mia", "manager");
  const bo = await personContext(s.owner, "bo", "member");
  const reader = await s.start(s.quill, "chat");
  const get = (context: typeof s.ana, runId = reader.runId) => call(router.runs.get, { runId }, { context });
  expect(await get(s.ana)).toMatchObject({ privateReads: { conversations: 0, memory: false, before: false }, runners: { ranOn: [{ name: "Elsewhere" }] } });
  await s.tool(reader, "jobs_get", { id: s.other.runId });
  await s.db.insert(conversationReads).values([
    { conversationId: reader.runId, source: "before" },
    { conversationId: reader.runId, source: "memory" },
  ]);
  const told = { conversations: 1, memory: true, before: true };
  expect(await get(s.ana)).toMatchObject({ privateReads: told });
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, reader.runId));
  expect(await get(s.ana)).toMatchObject({ privateReads: told });
  for (const context of [mia, bo, s.owner, { ...s.ana, job: reader }, { ...s.ana, job: await s.start(s.quill, "chat") }]) {
    const read = await get(context);
    expect(read.run.id).toBe(reader.runId);
    expect(read).not.toHaveProperty("privateReads");
    expect(read).not.toHaveProperty("runners");
  }
  // What it consulted, and a run in no conversation, have none of their own.
  expect(await get(s.ana, s.consulted.runId)).not.toHaveProperty("privateReads");
  expect(await get(s.ana, (await s.start(s.quill, "button")).runId)).not.toHaveProperty("privateReads");
});
