import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { recordAudit } from "../audit/record.ts";
import { recordToolCall } from "../audit/tool-call.ts";
import { organizations, runs, stepRuns } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { newId } from "../ids.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { jobDid } from "./did.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, recordingHub } from "../runners/test-support.ts";

/** Ana's chat with Quill, a data agent that may keep memory, and the people who may read it once she shares it. */
async function setup() {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const quill = await call(
    router.agents.create,
    { name: "Quill", harnessId, systemPrompt: "", bundles: ["configure", "data"], dataTables: "all", selfLearning: ["agent", "data", "workspace"] },
    { context: owner },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: quill.id, name: "Chat", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context: owner },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: ana });
  const chat: JobIdentity = { runId, ownerId: ana.ownerId, workspaceId, agentId: quill.id };
  const tool = (name: string, input: object) => callPlatformTool(owner, chat, name, input);
  const did = (as: typeof ana) => call(router.jobs.did, { runId }, { context: as });
  return { owner, ana, bo, mia, db, workspaceId, chat, tool, did };
}

test("a Job's page counts what it did per table and per tool action, from its Audit rows", async () => {
  const s = await setup();
  const leads = await call(router.tables.create, { name: "Leads" }, { context: s.owner });
  const make = async () => ((await s.tool("rows_create", { tableId: leads.id, values: {} })) as { output: { id: string } }).output.id;
  const [first, second] = [await make(), await make()];
  expect(await s.tool("rows_update", { id: first, values: {} })).toMatchObject({ ok: true });
  // One delete of two rows counts two.
  expect(await s.tool("rows_delete", { ids: [first, second] })).toMatchObject({ ok: true });
  expect(await s.tool("rows_list", { tableId: leads.id })).toMatchObject({ ok: true });
  const mail = { id: newId("tool"), name: "Mail", workspaceId: s.workspaceId };
  await recordToolCall(s.db, s.chat, mail, "send", { ok: true, result: { isError: false }, asked: false });
  await recordToolCall(s.db, s.chat, mail, "send", { ok: false, asked: false });
  await recordToolCall(s.db, s.chat, mail, "send", "not-approved");

  const did = await s.did(s.ana);
  expect(did.tables).toEqual([{ tableId: leads.id, name: "Leads", created: 2, changed: 1, deleted: 2, refused: 0, failed: 0 }]);
  expect(did.actions).toEqual([{ name: "Mail", action: "send", ok: 1, failed: 1, refused: 1 }]);
  expect(did).toMatchObject({ kept: true, ranOn: "cli", changed: true, refused: 1, memoryWrites: 0, consults: 0 });
});

test("a Job's page counts its questions and approvals by how they were answered, and the row writes refused or failed, never a change asked first", async () => {
  const s = await setup();
  const row = {
    workspaceId: s.workspaceId,
    ownerId: s.ana.ownerId,
    actor: { type: "job" as const, runId: s.chat.runId },
    agentId: s.chat.agentId,
    jobId: s.chat.runId,
  };
  const ask = (action: "question.asked" | "question.answered", questionKind: string, decision?: string) =>
    recordAudit(s.db, { ...row, action, resource: { type: "question", id: newId("question") }, details: { questionKind, ...(decision ? { decision } : {}) } });
  await ask("question.asked", "question");
  await ask("question.asked", "question");
  await ask("question.answered", "question");
  for (const decision of ["allow", "allow-always", "deny"]) {
    await ask("question.asked", "approval");
    await ask("question.answered", "approval", decision);
  }
  const write = (result: "refused" | "failed", tableId: string) =>
    recordAudit(s.db, { ...row, action: "platform.call", result, resource: { type: "table", id: tableId }, details: { tool: "rows_create", tableId } });
  await write("refused", "table_gone");
  await write("failed", "table_gone");
  // A steered Job's change, or one its agent may only propose, sent to its person first waits for its approval: never counted as refused.
  for (const reason of ["steered-asked", "steered-propose", "asked"])
    await recordAudit(s.db, {
      ...row,
      action: "platform.call",
      result: "refused",
      resource: { type: "table", id: "table_gone" },
      details: { tool: "rows_create", tableId: "table_gone", reason },
    });

  const did = await s.did(s.ana);
  expect(did.questions).toEqual({ asked: 2, answered: 1 });
  expect(did.approvals).toEqual({ asked: 3, allowed: 2, denied: 1 });
  expect(did.tables).toEqual([{ tableId: "table_gone", name: null, created: 0, changed: 0, deleted: 0, refused: 1, failed: 1 }]);
  expect(did).toMatchObject({ refused: 1, changed: false });
});

test("a Job that changed nothing says so, and one older than the Audit's period says it isn't all kept", async () => {
  const s = await setup();
  expect(await s.did(s.ana)).toMatchObject({ changed: false, tables: [], actions: [], kept: true });
  await s.db
    .update(runs)
    .set({ createdAt: new Date(Date.now() - 3 * 86_400_000) })
    .where(eq(runs.id, s.chat.runId));
  await s.db.update(organizations).set({ auditRetentionDays: 1 });
  expect(await s.did(s.ana)).toMatchObject({ kept: false });
});

test("a dry run of a field's retype changed nothing; a Stem Job's decision and an answer another Job goes on with did", async () => {
  const s = await setup();
  const call = (tool: string, extra: object = {}) =>
    recordAudit(s.db, {
      workspaceId: s.workspaceId,
      ownerId: s.ana.ownerId,
      actor: { type: "job" as const, runId: s.chat.runId },
      agentId: s.chat.agentId,
      jobId: s.chat.runId,
      action: "platform.call",
      result: "ok",
      resource: { type: "workspace", id: null },
      details: { tool, ...extra },
    });
  await call("fields_retype");
  expect(await s.did(s.ana)).toMatchObject({ actions: [], changed: false });
  await call("fields_retype", { proposalId: "proposal_1", item: 0 });
  await call("plugin_decide");
  await call("questions_answer");
  const did = await s.did(s.ana);
  expect(did.actions.map((a) => [a.name, a.ok])).toEqual(
    expect.arrayContaining([
      ["fields_retype", 1],
      ["plugin_decide", 1],
      ["questions_answer", 1],
    ]),
  );
  expect(did).toMatchObject({ changed: true });
});

test("a write to a person's private memory shows to that person alone, never to another reader of the run", async () => {
  const s = await setup();
  const entry = { path: "nightingale.md", name: "Name", description: "About", type: "fact", body: "Body" };
  expect(await s.tool("memory_add", { scope: "person", ...entry })).toMatchObject({ ok: true });
  // Before it is shared, no one else may read the run at all.
  await expect(s.did(s.bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, s.chat.runId));
  // Shared, its writes go to memory others read too.
  expect(await s.tool("memory_add", { scope: "agent", ...entry, path: "shared.md" })).toMatchObject({ ok: true });

  expect((await s.did(s.ana)).memoryWrites).toBe(2);
  expect(await s.did(s.bo)).toMatchObject({ memoryWrites: 1, actions: [] });
  expect((await s.did(s.mia)).memoryWrites).toBe(1);
  expect((await s.did(s.owner)).memoryWrites).toBe(1);
  // An agent reads it as a tool, and no Job sees a private memory write, its person's own Job included.
  expect(await s.tool("jobs_did", { runId: s.chat.runId })).toMatchObject({ ok: true, output: { memoryWrites: 1, actions: [] } });
});

test("a reader limited to some tables isn't told a Job changed nothing, when it may have changed another table", async () => {
  const s = await setup();
  const leads = await call(router.tables.create, { name: "Leads" }, { context: s.owner });
  expect(await s.tool("rows_create", { tableId: leads.id, values: {} })).toMatchObject({ ok: true });
  const [run] = await s.db.select().from(runs).where(eq(runs.id, s.chat.runId));
  const changed = async (scope: string[] | "all") => (await jobDid(s.db, { id: s.owner.ownerId }, run!, scope)).changed;
  expect([await changed([]), await changed([leads.id]), await changed("all")]).toEqual([null, true, true]);
});

test("the Jobs list marks a finished Job on a model API that changed nothing, as its page says it", async () => {
  const s = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "anthropic", apiKey: "sk-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: s.owner },
  );
  const button = await call(
    router.triggers.create,
    { agentId: s.chat.agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.owner },
  );
  const start = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: s.owner });
    await s.db.update(stepRuns).set({ harnessId: api.id }).where(eq(stepRuns.runId, runId));
    return runId;
  };
  const [quiet, busy, noHarness] = [await start(), await start(), await start()];
  const leads = await call(router.tables.create, { name: "Leads" }, { context: s.owner });
  const job = { runId: busy, ownerId: s.owner.ownerId, workspaceId: s.workspaceId, agentId: s.chat.agentId };
  expect(await callPlatformTool(s.owner, job, "rows_create", { tableId: leads.id, values: {} })).toMatchObject({ ok: true });
  await s.db.update(stepRuns).set({ harnessId: null }).where(eq(stepRuns.runId, noHarness));
  // A dry run only counts: the Job that made one still changed nothing.
  await recordAudit(s.db, {
    workspaceId: s.workspaceId,
    ownerId: s.owner.ownerId,
    actor: { type: "job", runId: quiet },
    agentId: s.chat.agentId,
    jobId: quiet,
    action: "platform.call",
    result: "ok",
    resource: { type: "workspace", id: null },
    details: { tool: "fields_retype" },
  });
  for (const id of [quiet, busy, noHarness]) await s.db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, id));

  const listed = await call(router.runs.list, {}, { context: s.owner });
  const mark = (id: string) => listed.find((r) => r.id === id)?.unchanged;
  expect([mark(quiet), mark(busy), mark(noHarness), mark(s.chat.runId)]).toEqual([true, false, false, undefined]);
  expect((await call(router.jobs.did, { runId: quiet }, { context: s.owner })).changed).toBe(false);
});

test("a Job with a tool call whose answer was lost is never said to have changed nothing, settled since or not", async () => {
  const s = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "anthropic", apiKey: "sk-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: s.owner },
  );
  const button = await call(
    router.triggers.create,
    { agentId: s.chat.agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.owner },
  );
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: s.owner });
  await s.db.update(stepRuns).set({ harnessId: api.id }).where(eq(stepRuns.runId, runId));
  // Its call failed as far as its own row says, and its answer was lost: a person later said it happened.
  const row = { workspaceId: s.workspaceId, ownerId: s.owner.ownerId, actor: { type: "job" as const, runId }, agentId: s.chat.agentId, jobId: runId };
  const resource = { type: "tool" as const, id: "tool_mail" };
  await recordAudit(s.db, { ...row, action: "tool.call", result: "failed", resource, details: { toolId: "tool_mail", toolName: "Mail", action: "send" } });
  await recordAudit(s.db, { ...row, action: "tool.uncertain", resource, details: { toolId: "tool_mail", toolName: "Mail", action: "send" } });
  await s.db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, runId));
  expect((await call(router.jobs.did, { runId }, { context: s.owner })).changed).toBe(true);
  const listed = await call(router.runs.list, {}, { context: s.owner });
  expect(listed.find((r) => r.id === runId)?.unchanged).toBe(false);
});
