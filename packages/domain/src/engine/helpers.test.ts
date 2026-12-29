import { call } from "@orpc/server";
import type { HarnessEvent, ServerToRunner } from "@dispand/runner-protocol";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, jobHelpers, runs, triggers } from "../db/schema.ts";
import { PRIVATE_NAME } from "../triggers/access.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, recordingHub, runnerWithClis } from "../runners/test-support.ts";
import { CliHarnessAdapter } from "./cli-harness.ts";
import { Engine } from "./engine.ts";
import { MAX_HELPER_TEXT, MAX_HELPERS } from "./helpers.ts";

/** Ana's Job on a Claude Code runner, started and live, with what its session reports. */
async function setup() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base, "Runner");
  const sent: ServerToRunner[] = [];
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, recordingHub(sent), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context: owner });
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
  return { owner, ana, bo, runId, report, helpers };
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
  expect(t1).toMatchObject({
    parentId: null,
    status: "completed",
    description: "Read the tests",
    prompt: "Read every test file.",
    text: "First.\n\nSecond.",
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
  expect(await s.helpers(s.ana)).toHaveLength(1);
  // Ana's chat is hers until she shares it.
  await expect(s.helpers(s.bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.helpers(s.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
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

test(`a Job keeps ${MAX_HELPERS} helpers at most`, async () => {
  const s = await setup();
  for (let i = 0; i <= MAX_HELPERS; i++) await s.report({ type: "helper", helperId: `t${i}`, status: "running" });
  expect(await s.helpers(s.ana)).toHaveLength(MAX_HELPERS);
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
