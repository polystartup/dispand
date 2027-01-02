import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, artifacts, events, eventFires, messages, pollItems, questions, runs, spendingCalls, stepRuns, triggers } from "../db/schema.ts";
import type { JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { type Ids, readBy, readByJob, READERS, telling } from "../rpc/test-support.ts";
import { launchedStep } from "../runners/test-support.ts";
import { buildPage } from "../pages/build.ts";
import { startedBy } from "../pages/versions.ts";
import type { TriggerConfig } from "./model.ts";
import { kit, MINUTE, privateMail } from "./test-support-private.ts";

// Every place that lists or counts Jobs, asked about a private trigger's. `READERS` and `TOOL_READERS` are every procedure and every
// platform tool that could tell of one: a new one fails `conversation-readers.test.ts` until it is there. The rest are named below.

const WORD = "orchid";
/** Nothing but a Job's id and its trigger's, by kind: what the Audit keeps for who manages the workspace. */
const AUDIT = /^audit\.(list|download) /;
/** Where a manager is told that a private trigger is there, and what it costs. */
const COST = /^(triggers\.closed|triggers\.forms|spending\.(month|trigger|waits|agent)) /;

/**
 * Pat's private schedule, poll and table trigger, all of whose words are `WORD`, each with a budget; of the schedule, a failed Job and one that waits
 * for Pat; Mia's and Sam's own Jobs in the workspace. Clerk may read the workspace's settings, and a built page may add rows to the table watched.
 */
async function setup() {
  const s = await privateMail();
  const configure = { ...s.clerk, id: s.agent.id, bundles: ["data" as const, "configure" as const], toolIds: Object.values(s.toolIds) };
  await call(router.agents.update, configure, { context: s.owner });
  const { db, owner } = s;
  const { id } = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: WORD, instructions: `Read ${WORD}.`, config: s.CONFIGS.schedule },
    { context: s.pat },
  );
  const words = { agentId: s.agent.id, name: WORD, instructions: `Read ${WORD}.` };
  const [poll, table] = [
    await call(router.triggers.create, { ...words, config: { ...s.poll("mail"), arguments: { query: WORD } } as TriggerConfig }, { context: s.pat }),
    await call(router.triggers.create, { ...words, config: s.CONFIGS.table }, { context: s.pat }),
  ];
  const pluginId = await kit(s, id, poll.id, table.id);
  const built = { workspaceId: owner.workspaceId, title: "Clients", code: "<p>", powers: { addRows: [s.table.id] }, agentId: s.agent.id, approvedBy: "mia" };
  const { id: pageId } = await db.transaction((tx) => buildPage(tx, built));
  for (const triggerId of [id, poll.id, table.id]) {
    await call(router.spending.setBudget, { scope: "trigger", triggerId, budget: { period: "month", cents: 100 } }, { context: s.mia });
    await call(router.spending.setJobLimit, { scope: "trigger", triggerId, cents: 50 }, { context: s.mia });
  }
  const button = await s.make(s.mia, s.CONFIGS.button, { access: "workspace" });
  const start = async (by: typeof s.pat): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: by });
    return { runId, ownerId: by.ownerId, workspaceId: owner.workspaceId, agentId: s.agent.id };
  };
  const [mias, sams] = [await start(s.mia), await start(s.sam)];
  const [failed, waiting] = [await s.fire("schedule", id), await s.fire("schedule", id)];
  await owner.engine.idle();
  for (const [i, job] of [failed, waiting].entries()) {
    const step = await launchedStep(db, job.id);
    const of = { ownerId: "pat", runId: job.id, stepRunId: step.id };
    await db.insert(messages).values({ ...of, id: `msg_${i}`, role: "assistant", text: `It says ${WORD}.` });
    const art = { id: `art_${i}`, runId: job.id, stepRunId: step.id, messageId: `msg_${i}`, title: WORD, format: "html", code: WORD };
    await db.insert(artifacts).values(art as never);
    await db.insert(questions).values({
      ...{ ...of, id: `q_${i}`, addresseeId: "pat", status: "pending", placement: "notifications", kind: "approval" },
      payload: { kind: "permission", toolName: "echo", input: { message: WORD }, canAlwaysAllow: false },
    });
  }
  await db.update(runs).set({ status: "failed", error: WORD, finishedAt: s.time.now() }).where(eq(runs.id, failed.id));
  await db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.runId, failed.id));
  await db.update(questions).set({ status: "expired" }).where(eq(questions.id, "q_0"));
  await db.update(runs).set({ status: "waiting" }).where(eq(runs.id, waiting.id));
  await db.insert(spendingCalls).values({
    ...{ id: "call_1", runId: failed.id, stepRunId: "step_x", harnessId: s.harnessId, model: "m", workspaceId: owner.workspaceId, at: s.time.now() },
    ...{ agentId: s.agent.id, agentName: "Clerk", triggerId: id, triggerName: failed.jobTriggerName, costMicros: 7_000 },
    ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
  });
  const given: Ids = {
    agents: [s.agent.id],
    runs: [failed.id, waiting.id],
    questions: ["q_0", "q_1"],
    artifacts: ["art_0", "art_1"],
    harnessId: s.harnessId,
    runnerId: `runner_${s.harnessId}`,
    triggers: [id, poll.id, table.id],
    pages: [pageId],
    plugins: [pluginId],
    words: [WORD],
  };
  return {
    ...s,
    id,
    theirs: [id, poll.id, table.id],
    poll,
    watching: table,
    pageId,
    pluginId,
    button,
    mias,
    sams,
    failed,
    waiting,
    asked: { owner, given, files: [] },
  };
}

test(
  "private trigger's Jobs › no list, count, search or read tells anyone else of one, and its owner finds them under the trigger, not among their chats",
  { timeout: 600_000 },
  async () => {
    const s = await setup();
    const ids = [s.failed.id, s.waiting.id];
    expect((await s.db.select().from(runs).where(inArray(runs.id, ids))).map((r) => [r.id === r.conversationId, r.ownerId])).toEqual([
      [true, "pat"],
      [true, "pat"],
    ]);

    // Each reader of Jobs finds them for Pat, so that finding none for the others means something.
    const his = await readBy(s.asked, s.pat);
    const finds = (path: string) => telling(his, [WORD, ...ids]).some((name) => name.startsWith(`${path} `));
    const places = ["runs.get", "runs.stream", "runs.list", "runs.failures", "jobs.get", "jobs.def", "jobs.list", "artifacts.get", "questions.list"];
    for (const path of [...places, "triggers.list", "triggers.get", "spending.month", "plugins.list", "plugins.conflicts"])
      expect(finds(path), path).toBe(true);
    // Under its trigger, not in the chat list, however asked.
    expect(finds("runs.conversations")).toBe(false);
    expect((await call(router.runs.list, { triggerId: s.id }, { context: s.pat })).map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(await call(router.runs.list, { kind: "chat" }, { context: s.pat })).toEqual([]);

    for (const person of [s.sam, s.mia, s.owner]) {
      const manages = person !== s.sam;
      const read = await readBy(s.asked, person);
      expect(telling(read, [WORD]), person.ownerId).toEqual([]);
      expect(
        telling(read, ids).filter((name) => !(manages && (AUDIT.test(name) || COST.test(name)))),
        person.ownerId,
      ).toEqual([]);
      // The triggers themselves: not even in the Audit.
      expect(
        telling(read, s.theirs).filter((name) => !(manages && COST.test(name))),
        person.ownerId,
      ).toEqual([]);
      // Not even that something is there to count: as if Pat's trigger had never fired.
      expect(await call(router.questions.count, undefined, { context: person })).toEqual({ count: 0 });
      expect((await call(router.runs.list, {}, { context: person })).map((r) => r.id).sort()).toEqual([s.mias.runId, s.sams.runId].sort());
      for (const runId of ids) await expect(call(router.runs.stop, { runId }, { context: person })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(await call(router.questions.count, undefined, { context: s.pat })).toEqual({ count: 2 });
    for (const job of [s.mias, s.sams]) expect(telling(await readByJob(s.asked, job), [WORD, ...ids, ...s.theirs]), `a Job of ${job.ownerId}`).toEqual([]);
    expect(Object.keys(READERS).length).toBeGreaterThan(50);
  },
);

test("private trigger's Jobs › a page's versions say only that one may start, and a plugin's removal that there is one, to who manages the workspace alone", async () => {
  const s = await setup();
  for (const context of [s.pat, s.sam, s.mia]) {
    const { versions } = await call(router.pages.versions, { id: s.pageId }, { context });
    expect(versions[0]!.page.shown).toEqual({ starts: [], privateStarts: true });
  }
  // An open one on the same table is named as ever.
  await s.make(s.sam, s.CONFIGS.table, { access: "workspace" });
  const { versions } = await call(router.pages.versions, { id: s.pageId }, { context: s.sam });
  expect(versions[0]!.page.shown).toEqual({ starts: [{ agentId: s.agent.id, tableIds: [s.table.id] }], privateStarts: true });
  // A Job's own card names it only once the Job reaches its agent: Custom, a Job of another agent's counts it as private.
  await s.db.update(agents).set({ access: "custom" }).where(eq(agents.id, s.agent.id));
  await s.db.insert(runs).values({ id: "run_other", workspaceId: s.owner.workspaceId, ownerId: "sam", source: "agent", version: 1, status: "running" });
  const job = { db: s.db, ownerId: "sam", job: { runId: "run_other" } };
  expect(await startedBy(s.db, s.owner.workspaceId, [{ addRows: [s.table.id] }], job)).toEqual([{ starts: [], privateStarts: true }]);

  const reasons = async (context: typeof s.owner) => {
    const { elements, ...rest } = await call(router.plugins.uninstallPreview, { id: s.pluginId }, { context });
    return { ...rest, keys: Object.fromEntries(elements.map((e) => [e.kind, [...e.reasons.map((r) => r.key.split(".").at(-1)), ...e.needs]])) };
  };
  // Asked about as every agent is; of the button of Mia's and the triggers of Sam's, by name; of Pat's three, one sentence.
  const others = ["agent", "ownTrigger", "ownTrigger", "job"];
  const needs = [`tool:${s.toolIds.mail}`, `table:${s.table.id}`];
  for (const context of [s.pat, s.sam]) expect((await reasons(context)).keys).toEqual({ agent: [...others, ...needs], tool: [], table: ["pageUses"] });
  for (const context of [s.mia, s.owner])
    expect((await reasons(context)).keys).toEqual({
      agent: ["agent", "ownTrigger", "ownTrigger", "privateTrigger", "job", ...needs],
      tool: [],
      table: ["pageUses"],
    });
  // Off the plugin's agent, a private trigger that polls its tool is said once, naming neither.
  await s.db.update(agents).set({ pluginId: null, pluginComponent: null }).where(eq(agents.id, s.agent.id));
  await s.db.update(triggers).set({ pluginId: null, pluginComponent: null });
  expect(await reasons(s.sam)).not.toHaveProperty("privateTriggers");
  const told = await reasons(s.mia);
  expect(told).toMatchObject({ privateTriggers: { key: "plugins.reason.privatelyUsed" } });
  expect(told.keys.tool).not.toContain("triggerPolls");
});

test("private trigger's Jobs › what a deleted private trigger cost is in the rest of its agent's work, but for whose it was", async () => {
  const s = await setup();
  await s.db.update(triggers).set({ pluginId: null, pluginComponent: null });
  await call(router.triggers.delete, { id: s.id }, { context: s.pat });
  const month = async (context: typeof s.owner) => {
    const read = await call(router.spending.month, undefined, { context });
    return { agent: read.byAgent[0]!, budgets: read.budgets.flatMap((b) => (b.scope === "trigger" ? [b.triggerId] : [])) };
  };
  const his = await month(s.pat);
  expect(his.agent.triggers).toMatchObject([{ triggerId: s.id, name: "Private trigger", deleted: true, spend: { estimatedMicros: 7_000 } }]);
  for (const context of [s.sam, s.mia]) {
    const { agent, budgets } = await month(context);
    expect([agent.triggers, agent.other.estimatedMicros, agent.spend.estimatedMicros]).toEqual([[], 7_000, 7_000]);
    // Its budget holds until its period ends: a manager's to know.
    expect(budgets.includes(s.id)).toBe(context === s.mia);
  }
  await expect(call(router.spending.periodTotals, { scope: "trigger", triggerId: s.id }, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const asked = { ...s.asked, given: { ...s.asked.given, runs: [], questions: [], artifacts: [] } };
  // In the Audit, Mia reads still what she did about it herself.
  // built from constant patterns of the test, no input (a Semgrep false positive)
  // nosemgrep
  const may = { sam: /^$/, [s.owner.ownerId]: COST, mia: new RegExp(`${COST.source}|^audit\\.(list|download) `) } as Record<string, RegExp>;
  for (const context of [s.sam, s.mia, s.owner]) {
    const read = await readBy(asked, context);
    expect(telling(read, [WORD]), context.ownerId).toEqual([]);
    expect(
      telling(read, [s.id]).filter((name) => !may[context.ownerId]!.test(name)),
      context.ownerId,
    ).toEqual([]);
  }
});

test("private trigger's Jobs › they start no trigger on other agents' Jobs", async () => {
  const s = await setup();
  const other = await call(router.agents.create, { name: "Watcher", harnessId: s.harnessId, systemPrompt: "" }, { context: s.owner });
  const watch = await call(
    router.triggers.create,
    { agentId: other.id, name: "Jobs", instructions: "Look.", config: { kind: "primitive", tableId: "job", operations: ["created", "finished", "failed"] } },
    { context: s.sam },
  );
  await s.fire("schedule", s.id);
  await s.owner.engine.stopRun(s.waiting.id);
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect(await s.db.select().from(eventFires).where(eq(eventFires.triggerId, watch.id))).toEqual([]);
  const told = await s.db.select().from(events).where(eq(events.tableId, "job"));
  const private_ = new Set((await s.jobsOf(s.id)).map((r) => r.id));
  expect(told.filter((e) => private_.has(e.rowId))).toEqual([]);
});

test("private trigger's Jobs › one paused at a budget or its limit per Job is counted to a manager, with none of its words, and to a member not at all", async () => {
  const s = await setup();
  const paused = (at: "budget" | "jobLimit") =>
    s.db
      .update(stepRuns)
      .set({
        status: "running",
        pendingAction: { kind: "deliver", paused: at, need: 1, ...(at === "budget" ? { by: { scope: "workspace", period: "month" } } : {}) } as never,
      })
      .where(eq(stepRuns.runId, s.waiting.id));
  await paused("budget");
  const waits = (context: typeof s.owner) => call(router.spending.waits, { subject: { scope: "workspace" } }, { context });
  expect(await waits(s.pat)).toMatchObject({ triggers: [{ triggerId: s.id, name: WORD, count: 1 }], otherJobs: 0 });
  expect(await waits(s.mia)).toMatchObject({ triggers: [], started: null, otherJobs: 1 });
  expect(await waits(s.sam)).toMatchObject({ triggers: [], started: null, otherJobs: 0 });
  await paused("jobLimit");
  const { reconcileJobLimits } = await import("../spending/job-items.ts");
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: s.id, cents: 0 }, { context: s.mia });
  await reconcileJobLimits(s.db, s.owner.workspaceId, s.time.now());
  const [notice] = await call(router.questions.notices, { status: "all" }, { context: s.mia });
  expect(notice).toMatchObject({ notice: { notice: "jobLimit", source: { kind: "conversation" } } });
  expect(JSON.stringify(notice)).not.toContain(WORD);
  expect(notice!.jobLimit!.jobs[0]).toMatchObject({ spentMicros: null, startedAt: null, agentId: null, mayStop: false });
});

test("private trigger's Jobs › its owner shares none, and what asks them something goes to them alone", async () => {
  const s = await setup();
  await expect(call(router.runs.share, { runId: s.waiting.id, version: 0 }, { context: s.pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const chat = await call(router.jobs.start, { triggerId: (await s.make(s.pat, { kind: "manual", placement: "chat" })).id }, { context: s.pat });
  const access = async (runId: string) => (await call(router.runs.access, { runId }, { context: s.pat })).conversation;
  expect(await access(s.waiting.id)).toMatchObject({ mine: true, canShare: false });
  expect(await access(chat.runId)).not.toHaveProperty("canShare");
  const { addresseeOf } = await import("../engine/addressee.ts");
  expect(await addresseeOf(s.db, s.waiting.id)).toBe("pat");
  // Its button starts one for nobody else, whoever asks the engine.
  await s.db.update(triggers).set({ kind: "manual", config: s.CONFIGS.button }).where(eq(triggers.id, s.id));
  await expect(s.owner.engine.startJob(s.id, "sam")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.db.select().from(pollItems)).toEqual([]);
});
