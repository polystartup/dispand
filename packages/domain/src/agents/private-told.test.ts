import { call } from "@orpc/server";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, messages, pluginConflicts, proposals, questions, roots, runs, stepRuns } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { askCheckpoint } from "../engine/roots.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { setupReadiness } from "../platform/readiness.ts";
import { setupCards } from "../platform/setup-inbox.ts";
import { PushSender, type PushPayload } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { openReached } from "../spending/items.ts";
import { kit, privateMail } from "../triggers/test-support-private.ts";

// What names an agent apart from its own pages, each asked about one made private: its owner reads its name there, nobody else does.

const WORD = "orchid";

/** Pat's agent Orchid, the workspace's, with an engine whose harness records what each session starts with. */
async function setup() {
  const s = await privateMail(["shared"]);
  const fake = new FakeAdapter();
  const engine = new Engine(s.db, fake, undefined, undefined, undefined, s.owner.secrets);
  onTestFinished(() => engine.stop());
  const [pat, sam, mia] = [s.pat, s.sam, s.mia].map((c) => ({ ...c, engine })) as [typeof s.pat, typeof s.sam, typeof s.mia];
  const fields = { name: WORD, harnessId: s.harnessId, systemPrompt: `Mind the ${WORD}.` };
  const { id } = await call(router.agents.create, fields, { context: pat });
  const close = () => call(router.agents.setAccess, { id, access: "private" }, { context: pat });
  const chat = async (by: typeof pat, agentId = id) => {
    const { triggerId } = await call(router.agents.chat, { agentId }, { context: by });
    const runId = await engine.startJob(triggerId, by.ownerId);
    await engine.idle();
    const [step] = await s.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    return { runId, triggerId, stepId: step!.id, start: fake.starts.find((f) => f.start.sessionId === step!.sessionId)!.start };
  };
  return { ...s, engine, pat, sam, mia, id, fields, close, chat };
}

test("private agent told › a session may ask it only in its owner's own private conversation", async () => {
  const s = await setup();
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, consultMode: "auto" }, { context: s.owner });
  const asks = async (by: typeof s.pat) => (await s.chat(by, s.agent.id)).start.askTargets?.map((t) => t.name) ?? [];
  expect([await asks(s.pat), await asks(s.sam)]).toEqual([[WORD], [WORD]]);
  await s.close();
  expect([await asks(s.pat), await asks(s.sam)]).toEqual([[WORD], []]);
});

test("private agent told › a session started by a Job made before it was private lists it no more", async () => {
  const s = await setup();
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, consultMode: "auto" }, { context: s.owner });
  const { triggerId } = await call(router.agents.chat, { agentId: s.agent.id }, { context: s.sam });
  const runId = await s.db.transaction((tx) =>
    s.engine.createJob(tx, { ownerId: "sam", agentId: s.agent.id, triggerId, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }),
  );
  expect((await s.db.select().from(runs).where(eq(runs.id, runId)))[0]!.snapshot!.consults).toEqual([{ agentId: s.id }]);
  await s.close();
  await s.engine.continueRun(runId);
  await s.engine.idle();
  const [step] = await s.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
  expect(step!.start!.askTargets).toBeUndefined();
});

test("private agent told › its instructions and that it changed are told of a past conversation to its owner alone", async () => {
  const s = await setup();
  const [pats, sams] = [await s.chat(s.pat), await s.chat(s.sam)];
  const instructions = async (by: typeof s.pat, runId: string) => (await call(router.runs.instructions, { runId }, { context: by })).map((i) => i.text);
  for (const [by, { runId }] of [
    [s.pat, pats],
    [s.sam, sams],
  ] as const) {
    expect(await instructions(by, runId)).toEqual([`Mind the ${WORD}.`]);
    await call(router.runs.sendChat, { runId, text: "Hello." }, { context: by });
    expect(await call(router.runs.agentUpdated, { runId }, { context: by })).toBeNull();
  }
  await s.close();
  await call(router.agents.update, { ...s.fields, id: s.id, systemPrompt: "Mind it more." }, { context: s.pat });
  expect(await instructions(s.pat, pats.runId)).toEqual([`Mind the ${WORD}.`]);
  expect(await instructions(s.sam, sams.runId)).toEqual([null]);
  expect(await call(router.runs.agentUpdated, { runId: pats.runId }, { context: s.pat })).not.toBeNull();
  expect(await call(router.runs.agentUpdated, { runId: sams.runId }, { context: s.sam })).toBeNull();
});

test("private agent told › a checkpoint's Approval names it to nobody", async () => {
  const s = await setup();
  const { runId } = await s.chat(s.pat);
  await s.close();
  const [run] = await s.db.select().from(runs).where(eq(runs.id, runId));
  const [root] = await s.db.select().from(roots).where(eq(roots.id, run!.rootId!));
  const id = await s.db.transaction((tx) => askCheckpoint(tx, root!, runId));
  const [asked] = await s.db.select().from(questions).where(eq(questions.id, id));
  expect(asked!.payload).toMatchObject({ input: { agents: ["Private agent"] } });
});

test("private agent told › a setup card names it, and a setup's readiness counts it, to its owner alone", async () => {
  const s = await setup();
  const [pats, sams] = [await s.chat(s.pat), await s.chat(s.sam)];
  // Each conversation's applied proposal made it, whose tool still needs its sign-in.
  await call(router.agents.update, { ...s.fields, id: s.id, toolIds: [s.toolIds.mail] }, { context: s.pat });
  for (const { runId, stepId } of [pats, sams]) {
    const ownerId = runId === pats.runId ? "pat" : "sam";
    const card = { id: `msg_${runId}`, ownerId, runId, stepRunId: stepId, role: "tool" as const, text: "setup" };
    await s.db.insert(messages).values({ ...card, result: { kind: "setup", runId } });
    const items = [{ tool: "agents_create", input: { name: WORD }, usedAt: new Date().toISOString(), createdId: s.id }];
    await s.db
      .insert(proposals)
      .values({ id: `prop_${runId}`, ownerId, workspaceId: s.owner.workspaceId, runId, status: "approved", agentId: s.id, items } as never);
  }
  const told = async (ownerId: string, runId: string) => {
    const cards = await setupCards(s.db, ownerId, s.owner.workspaceId);
    const ready = await setupReadiness({ ...s.owner, engine: s.engine } as never, s.owner.workspaceId, runId, ownerId);
    return [cards.map((c) => c.agent.name), [...ready.steps, ...ready.done].map((step) => (step as { name?: string }).name)];
  };
  expect([await told("pat", pats.runId), await told("sam", sams.runId)]).toEqual([
    [[WORD], [WORD, "Mail"]],
    [[WORD], [WORD, "Mail"]],
  ]);
  await s.close();
  expect(await told("pat", pats.runId)).toEqual([[WORD], [WORD, "Mail"]]);
  expect(await told("sam", sams.runId)).toEqual([["Private agent"], []]);
});

test("private agent told › a push names it to its owner, and to a colleague of their old Job with it doesn't", async () => {
  const s = await setup();
  const [pats, sams] = [await s.chat(s.pat), await s.chat(s.sam)];
  await s.close();
  await call(router.spending.setBudget, { scope: "agent", agentId: s.id, budget: { period: "month", cents: 100 } }, { context: s.mia });
  for (const context of [s.pat, s.sam, s.mia]) {
    const keys = { p256dh: "p256dh-key", auth: "auth-key" };
    await call(router.push.subscribe, { endpoint: `https://push.example.com/${context.ownerId}`, keys, language: "en" }, { context });
  }
  const sent: [string, string][] = [];
  const send = vi.fn(async (to: { endpoint: string }, payload: string) => {
    sent.push([to.endpoint.split("/").at(-1)!, (JSON.parse(payload) as PushPayload).text]);
  });
  const flush = async () => {
    sent.length = 0;
    const sender = new PushSender(s.db, s.engine, s.owner.secrets, { subject: "mailto:push@example.com", send: send as never });
    await sender.flush();
    await sender.stop();
    return sent.toSorted();
  };
  // An item is pushed to the devices that were there before it.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const ask = { kind: "permission" as const, toolName: "Bash", input: {}, canAlwaysAllow: false };
  for (const [ownerId, c] of [
    ["pat", pats],
    ["sam", sams],
  ] as const)
    await s.db.insert(questions).values({
      ...{ id: `q_${ownerId}`, ownerId, addresseeId: ownerId, runId: c.runId, stepRunId: c.stepId, status: "pending" as const },
      ...{ placement: "notifications" as const, kind: "approval" as const, payload: ask },
    });
  expect(await flush()).toEqual([
    ["pat", `${WORD} needs your decision.`],
    ["sam", "Private agent needs your decision."],
  ]);
  await s.db.transaction(async (tx) => {
    const { periodState } = await import("../spending/scopes.ts");
    const budget = { scope: "agent" as const, agentId: s.id, budget: { period: "month" as const, cents: 100 } };
    const state = await periodState(tx, s.owner.workspaceId, budget, { zone: "UTC", now: new Date(), lock: true });
    await openReached(tx, s.owner.workspaceId, budget, {
      ...state,
      spendingId: state.id!,
      subscriptionMicros: 0,
      needMicros: null,
      reachedAt: null,
      start: new Date(),
    });
  });
  const reached = await flush();
  expect(reached.map(([to]) => to)).toEqual(["pat"]);
  expect(reached[0]![1]).toContain(WORD);
});

test("private agent told › what a plugin changed and someone else did stands on it no more, whoever asks", async () => {
  const s = await setup();
  const pluginId = await kit(s);
  await s.db
    .update(agents)
    .set({ pluginId, pluginComponent: WORD, upstream: { name: WORD } })
    .where(eq(agents.id, s.id));
  const conflict = { pluginId, kind: "agent" as const, elementId: s.id, field: "name", old: WORD, next: "Fern", status: "open" as const, mine: WORD };
  const read = (context: typeof s.pat) => call(router.plugins.conflicts, { kind: "agent", id: s.id }, { context });
  await s.db.insert(pluginConflicts).values({ ...conflict, id: "conflict_1" });
  expect(JSON.stringify(await read(s.sam))).toContain(WORD);
  await s.close();
  expect(
    await s.db
      .select()
      .from(pluginConflicts)
      .where(inArray(pluginConflicts.elementId, [s.id])),
  ).toEqual([]);
  for (const context of [s.sam, s.mia]) expect(await read(context)).toEqual([]);
});

test("private agent told › a price is asked of its model only by who prices it and its owner", async () => {
  const s = await setup();
  const cloud = { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud as never, { context: s.owner });
  await s.close();
  await s.db
    .update(agents)
    .set({ harnessId: harness.id, model: `model-${WORD}` })
    .where(eq(agents.id, s.id));
  const priced = async (context: typeof s.pat) => JSON.stringify(await call(router.spending.prices, undefined, { context })).includes(WORD);
  expect([await priced(s.pat), await priced(s.sam), await priced(s.mia)]).toEqual([true, false, true]);
});

test("private agent told › a Job of a private agent, or of a private trigger on an open one, is made for its owner alone, whatever fires it", async () => {
  const s = await setup();
  const { runId } = await s.chat(s.pat, s.agent.id);
  const onClerk = await s.make(s.pat, s.CONFIGS.button, { access: "private" });
  await s.close();
  const [asking] = await s.db.select().from(runs).where(eq(runs.id, runId));
  // A consult has no trigger: only the agent's own check stands in its way.
  const consult = (ownerId: string | null) =>
    s.db.transaction((tx) =>
      s.engine.createJob(tx, {
        ...{ ownerId, agentId: s.id, rootId: asking!.rootId! },
        cause: { kind: "consult", questionId: "q_1", jobId: runId, depth: 1 },
        firing: { type: "consult", questionId: "q_1", outputs: { question: "Which?", asking_agent: "Clerk" } },
      }),
    );
  for (const ownerId of ["sam", null]) await expect(consult(ownerId)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.notFound" } });
  await expect(consult("pat")).resolves.toBeDefined();
  await expect(s.engine.startJob(onClerk.id, "sam")).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "triggers.notFound" } });
  await expect(s.engine.startJob(onClerk.id, "pat")).resolves.toBeDefined();
});
