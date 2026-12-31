import { call } from "@orpc/server";
import type { HarnessEvent, ServerToRunner } from "@dispand/runner-protocol";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { HELPER_STOP_PROTOCOL } from "@dispand/runner-protocol";
import { audit, jobHelpers, runners, runs, triggers } from "../db/schema.ts";
import { PRIVATE_NAME } from "../triggers/access.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, recordingHub, refusing, runnerWithClis } from "../runners/test-support.ts";
import { CliHarnessAdapter } from "./cli-harness.ts";
import { Engine } from "./engine.ts";
import type { HarnessAdapter } from "./harness.ts";
import { MAX_HELPER_TEXT, stopHelper } from "./helpers.ts";
import { costOf, listPrice } from "../spending/prices.ts";

/** Ana's Job on a Claude Code (or Codex) runner, started and live, with what its session reports. */
async function setup(kind: "claude-code" | "codex" = "claude-code") {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base, "Runner");
  const sent: ServerToRunner[] = [];
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, recordingHub(sent), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const harness = await call(router.harnesses.create, { name: "CLI", kind, runnerId, permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Coder", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context: owner },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: ana });
  await vi.waitFor(() => expect(sent.some((m) => m.type === "session.start")).toBe(true));
  const { sessionId } = sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  let seq = 0;
  const report = (event: HarnessEvent) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const helpers = (as: typeof ana) => call(router.jobs.helpers, { runId }, { context: as });
  const words = (as: typeof ana, helperId: string) => call(router.jobs.helper, { runId, helperId }, { context: as });
  return { owner, ana, bo, runId, runnerId, sent, report, helpers, words };
}

const usage = { model: "claude-haiku-4-5", input: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 };

test("a Job's helpers are kept as their session reports them, nested, with their text's end and their cost, and audited without their words", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1", status: "running", description: "Read the tests", prompt: "Read every test file." });
  await s.report({ type: "helper", helperId: "t2", parentId: "t1", status: "running", description: "Read one" });
  await s.report({ type: "helper-text", helperId: "t1", text: "First." });
  await s.report({ type: "helper-text", helperId: "t1", text: "Second." });
  // Of no helper it knows: dropped.
  await s.report({ type: "helper-text", helperId: "nobody", text: "Lost." });
  await s.report({ type: "helper", helperId: "t1", status: "running", toolCalls: 3, durationMs: 2000, usage: [usage] });
  await s.report({ type: "helper", helperId: "t1", status: "completed", toolCalls: 4, durationMs: 3000, usage: [usage] });
  // Its end is taken once.
  await s.report({ type: "helper", helperId: "t1", status: "failed" });

  const [t1, t2] = await s.helpers(s.ana);
  // The list says nothing of what a helper was asked or wrote: opening one reads it.
  expect(t1).not.toHaveProperty("prompt");
  expect(t1).not.toHaveProperty("text");
  expect(await s.words(s.ana, t1!.id)).toEqual({ prompt: "Read every test file.", text: "First.\n\nSecond." });
  expect(t1).toMatchObject({
    parentId: null,
    status: "completed",
    description: "Read the tests",
    toolCalls: 4,
    durationMs: 3000,
    model: "claude-haiku-4-5",
  });
  // A million uncached input tokens at Haiku's list price.
  expect(t1!.costMicros).toBeGreaterThan(0);
  expect(t2).toMatchObject({ parentId: t1!.id, status: "running", costMicros: 0 });

  const rows = await s.owner.db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId)));
  const helperRows = rows.filter((r) => r.action.startsWith("helper."));
  expect(helperRows.map((r) => r.action).sort()).toEqual(["helper.ended", "helper.started", "helper.started"]);
  expect(helperRows.find((r) => r.action === "helper.ended")!.details).toEqual({ helperId: t1!.id, status: "completed", triggerId: expect.any(String) });
  expect(JSON.stringify(helperRows)).not.toMatch(/Read|First|Second/);
});

test("a helper's cost takes its CLI's provider's prices: a Codex one's unlisted model, OpenAI's dearest rates", async () => {
  const model = "unlisted-model";
  const counts = { ...usage, model };
  for (const kind of ["claude-code", "codex"] as const) {
    const s = await setup(kind);
    await s.report({ type: "helper", helperId: "t1", status: "completed", usage: [counts] });
    const [t1] = await s.helpers(s.ana);
    expect(t1!.costMicros).toBe(costOf(listPrice(kind === "codex" ? "openai" : "anthropic", model), counts));
  }
});

test("a helper's prompt told after its start is kept once", async () => {
  const s = await setup("codex");
  await s.report({ type: "helper", helperId: "t1", status: "running", description: "/root/a" });
  await s.report({ type: "helper", helperId: "t1", status: "running", prompt: "Read the tests." });
  await s.report({ type: "helper", helperId: "t1", status: "running", prompt: "Something else." });
  const [t1] = await s.helpers(s.ana);
  expect(t1).toMatchObject({ description: "/root/a" });
  expect(await s.words(s.ana, t1!.id)).toMatchObject({ prompt: "Read the tests." });
});

test("a helper keeps only the end of what it wrote", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1", status: "running" });
  await s.report({ type: "helper-text", helperId: "t1", text: "a".repeat(MAX_HELPER_TEXT) });
  await s.report({ type: "helper-text", helperId: "t1", text: "the end" });
  const [row] = await s.owner.db.select({ text: jobHelpers.text }).from(jobHelpers).where(eq(jobHelpers.runId, s.runId));
  expect(row!.text).toHaveLength(MAX_HELPER_TEXT);
  expect(row!.text.endsWith("\n\nthe end")).toBe(true);
});

test("a chat's helpers are read by whoever may read the chat, and nobody else", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1", status: "running", description: "Private work" });
  const [t1] = await s.helpers(s.ana);
  // Ana's chat is hers until she shares it.
  await expect(s.helpers(s.bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.helpers(s.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.words(s.bo, t1!.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.words(s.owner, t1!.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a repeated report changes nothing; a session's end stops its helpers still running, each audited once", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1", status: "running", description: "One" });
  await s.report({ type: "helper", helperId: "t1", status: "running" });
  await s.report({ type: "helper", helperId: "t2", status: "completed", description: "Two" });
  await s.report({ type: "session-ended" });
  expect((await s.helpers(s.ana)).map((h) => [h.description, h.status])).toEqual([
    ["One", "stopped"],
    ["Two", "completed"],
  ]);
  const ends = await s.owner.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "helper.ended")));
  expect(ends.map((r) => (r.details as { status: string }).status).sort()).toEqual(["completed", "stopped"]);
});

test("a report after its Job's content was erased brings none of it back", async () => {
  const s = await setup();
  await s.owner.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, s.runId));
  await s.report({ type: "helper", helperId: "t1", status: "running", prompt: "Secret" });
  await s.report({ type: "helper-text", helperId: "t1", text: "Secret" });
  expect(await s.owner.db.select().from(jobHelpers).where(eq(jobHelpers.runId, s.runId))).toEqual([]);
});

test("a Job keeps every helper, each one listed and audited", async () => {
  const s = await setup();
  const many = 150;
  for (let i = 0; i < many; i++) await s.report({ type: "helper", helperId: `t${i}`, status: "running" });
  expect(await s.helpers(s.ana)).toHaveLength(many);
  const started = await s.owner.db
    .select({ id: audit.id })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "helper.started")));
  expect(started).toHaveLength(many);
});

test("a helper's Audit rows name its Job's trigger: one deleted since, as a private one's, which only its owner reads", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1", status: "running" });
  const [run] = await s.owner.db.select({ triggerId: runs.triggerId }).from(runs).where(eq(runs.id, s.runId));
  await s.owner.db.delete(triggers).where(eq(triggers.id, run!.triggerId!));
  await s.report({ type: "helper", helperId: "t1", status: "completed" });
  const rows = await s.owner.db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), sql`${audit.action} like 'helper.%'`));
  expect(rows.find((r) => r.action === "helper.started")!.details).toEqual({ helperId: expect.any(String), triggerId: run!.triggerId });
  expect(rows.find((r) => r.action === "helper.ended")!.details).toMatchObject({ triggerId: run!.triggerId, triggerName: PRIVATE_NAME });
});

test("whoever may stop the Job stops one helper still running: its runner is told, the stop audited; anyone else may not", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1/r1", status: "running", description: "Long work" });
  const [helper] = await s.helpers(s.ana);
  const stop = (as: typeof s.ana) => call(router.runs.stopHelper, { runId: s.runId, helperId: helper!.id }, { context: as });
  // A runner too old to stop one helper alone: the Job is to be stopped instead.
  await expect(stop(s.ana)).rejects.toThrow(/too old/);
  await s.owner.db.update(runners).set({ protocolVersion: HELPER_STOP_PROTOCOL }).where(eq(runners.id, s.runnerId));
  await expect(stop(s.bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The install refuses the Job's organization: nothing goes to its runner.
  const lift = refusing(s.owner.db, s.owner.organizationId, { key: "organization.refused", link: "https://example.com/refused" });
  await expect(stop(s.ana)).rejects.toMatchObject({ code: "FORBIDDEN" });
  lift();
  expect(s.sent.filter((m) => m.type === "session.stopHelper")).toEqual([]);
  expect(await stop(s.ana)).toEqual({ outcome: "requested" });
  // Asked again at once: the first stands, with nothing more sent or audited.
  expect(await stop(s.ana)).toEqual({ outcome: "requested" });
  expect(s.sent.filter((m) => m.type === "session.stopHelper")).toEqual([expect.objectContaining({ helperId: "t1/r1" })]);
  const [row, ...more] = await s.owner.db
    .select({ details: audit.details, actor: audit.actor, agentId: audit.actorAgentId })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "helper.stop")));
  // With what hides the Job's rows from who may not see it: its agent and its trigger.
  expect(row).toMatchObject({
    details: { helperId: helper!.id, status: "requested", triggerId: expect.any(String) },
    actor: { type: "user" },
    agentId: expect.any(String),
  });
  expect(more).toEqual([]);
  // Ended: nothing more to stop.
  await s.report({ type: "helper", helperId: "t1/r1", status: "stopped" });
  expect(await stop(s.ana)).toEqual({ outcome: "stale" });
});

test("a stop its runner couldn't get is audited failed once: asked again at once, it is the same, with nothing more written", async () => {
  const s = await setup();
  await s.report({ type: "helper", helperId: "t1/r1", status: "running" });
  const [helper] = await s.helpers(s.ana);
  await s.owner.db.update(runners).set({ protocolVersion: HELPER_STOP_PROTOCOL }).where(eq(runners.id, s.runnerId));
  const away = { stopHelper: async () => false } as unknown as HarnessAdapter;
  const stop = () => stopHelper(s.owner.db, away, { runId: s.runId, helperId: helper!.id, userId: s.ana.ownerId }, async () => false);
  expect(await stop()).toEqual({ outcome: "failed" });
  expect(await stop()).toEqual({ outcome: "failed" });
  const rows = await s.owner.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "helper.stop")));
  expect(rows.map((r) => (r.details as { status: string }).status).sort()).toEqual(["failed", "requested"]);
});
