import { call } from "@orpc/server";
import { and, eq, like } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, audit, conversationReads, questions, runs, stepRuns, workspaceMembers } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, recordingHub } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

// A conversation's person shares it, and stops (`workflows/sharing.ts`). What each reader then gets of it is in
// `rpc/conversation-readers.test.ts`; what its sessions read and write, in `engine/shared-chat.test.ts`.

const NOT_FOUND = { code: "NOT_FOUND" };

/** Ana, a member, in a chat with an agent that consulted one more; Bo, a colleague; Mia, a manager. */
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
  const { id: agentId } = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "" }, { context: owner });
  const start = async (placement: "chat" | "button") => {
    const { id } = await call(
      router.triggers.create,
      { agentId, name: placement, instructions: "Work.", config: { kind: "manual", placement } },
      { context: owner },
    );
    return (await call(router.jobs.start, { triggerId: id }, { context: ana })).runId;
  };
  const [runId, consultedId, buttonId] = [await start("chat"), await start("button"), await start("button")];
  await engine.idle();
  await db.update(runs).set({ conversationId: runId }).where(eq(runs.id, consultedId));
  type Person = typeof ana;
  const share = (version: number, context: Person = ana, id = runId) => call(router.runs.share, { runId: id, version }, { context });
  const unshare = (version: number, context: Person = ana, id = runId) => call(router.runs.unshare, { runId: id, version }, { context });
  const access = async (context: Person, id = runId) => (await call(router.runs.access, { runId: id }, { context })).conversation;
  const recorded = async () =>
    (await db.select().from(audit).where(like(audit.action, "conversation.%")).orderBy(audit.at)).map(
      ({ action, actor, jobId, resourceType, resourceId, details }) => ({ action, actor, jobId, resourceType, resourceId, details }),
    );
  return { owner, db, engine, ana, bo, mia, agentId, runId, consultedId, buttonId, share, unshare, access, recorded };
}

test("sharing › its person shares a conversation and stops: what they and a colleague are told, and one Audit row each", async () => {
  const s = await setup();
  const mine = { id: s.runId, workspaceId: s.owner.workspaceId, mine: true, person: "ana" };
  expect(await s.access(s.ana)).toEqual({ shared: false, version: 0, ...mine });
  await expect(s.access(s.bo)).rejects.toMatchObject(NOT_FOUND);

  expect(await s.share(0)).toEqual({ shared: true, version: 1 });
  expect(await s.access(s.ana)).toEqual({ shared: true, version: 1, ...mine });
  for (const context of [s.bo, s.mia, s.owner])
    for (const id of [s.runId, s.consultedId])
      expect(await s.access(context, id)).toEqual({ id: s.runId, workspaceId: s.owner.workspaceId, shared: true, version: 1, mine: false, person: "ana" });
  // Reading gives no control.
  expect(await call(router.runs.access, { runId: s.runId }, { context: s.bo })).toMatchObject({ canManage: false, canAcknowledge: false });

  expect(await s.unshare(1)).toEqual({ shared: false, version: 2 });
  for (const context of [s.bo, s.mia, s.owner]) for (const id of [s.runId, s.consultedId]) await expect(s.access(context, id)).rejects.toMatchObject(NOT_FOUND);
  const row = { actor: { type: "user", userId: "ana" }, jobId: s.runId, resourceType: "job", resourceId: s.runId, details: {} };
  expect(await s.recorded()).toEqual([
    { action: "conversation.shared", ...row },
    { action: "conversation.unshared", ...row },
  ]);
});

test("sharing › a colleague reads whom a question waits for, who answered it and which Job a consult made", async () => {
  const s = await setup();
  const [step] = await s.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, s.runId));
  const common = {
    runId: s.runId,
    stepRunId: step!.id,
    placement: "chat" as const,
    status: "pending" as const,
    payload: { kind: "choice" as const, questions: [] },
  };
  const answered = { status: "answered" as const, answer: { kind: "choice" as const, answers: {} }, answeredAt: new Date() };
  await s.db.insert(questions).values([
    { ...common, id: "q_waits", addresseeId: "ana" },
    { ...common, id: "q_ana", addresseeId: "ana", ...answered, answeredBy: { type: "user", userId: "ana" } },
    {
      ...common,
      id: "q_consult",
      ...answered,
      answeredBy: { type: "agent", agentId: s.agentId, runId: s.consultedId, name: "Expert" },
      consultRunId: s.consultedId,
    },
  ]);
  const read = async (context: typeof s.ana) =>
    new Map(
      (await call(router.runs.get, { runId: s.runId }, { context })).questions.map(({ id, waitsFor, answeredBy, consultRunId }) => [
        id,
        { waitsFor, answeredBy, consultRunId },
      ]),
    );
  await s.share(0);
  expect(Object.fromEntries(await read(s.ana))).toMatchObject({ q_waits: { waitsFor: undefined }, q_ana: { answeredBy: "you" } });
  for (const context of [s.bo, s.mia])
    expect(Object.fromEntries(await read(context))).toEqual({
      q_waits: { waitsFor: "ana" },
      q_ana: { answeredBy: { userId: "ana" } },
      q_consult: { answeredBy: { name: "Expert" }, consultRunId: s.consultedId },
    });
  await expect(call(router.questions.answer, { questionId: "q_waits", answer: answered.answer }, { context: s.bo })).rejects.toMatchObject(NOT_FOUND);
});

test("sharing › nobody else shares or stops it, nor a Job of its person, and only a conversation is shared", async () => {
  const s = await setup();
  const job = { runId: s.runId, ownerId: "ana", workspaceId: s.owner.workspaceId, agentId: s.agentId };
  const refused = async (version: number) => {
    for (const context of [s.bo, s.mia, s.owner]) {
      await expect(s.share(version, context)).rejects.toMatchObject(NOT_FOUND);
      await expect(s.unshare(version, context)).rejects.toMatchObject(NOT_FOUND);
    }
    for (const change of [s.share, s.unshare]) await expect(change(version, { ...s.ana, job } as typeof s.ana)).rejects.toMatchObject({ code: "FORBIDDEN" });
  };
  await refused(0);
  for (const id of [s.consultedId, s.buttonId, "run_none"]) await expect(s.share(0, s.ana, id)).rejects.toMatchObject(NOT_FOUND);
  await s.share(0);
  // A colleague reads it now, and still stops nothing.
  await refused(1);
  expect(await s.access(s.ana)).toMatchObject({ shared: true, version: 1 });
  expect(await s.recorded()).toHaveLength(1);
  // A run in no conversation says nothing of one.
  expect(await s.access(s.ana, s.buttonId)).toBeNull();
});

test("sharing › a request held back until after a later one changes nothing; one sent again, or two at once, change it once", async () => {
  const s = await setup();
  // A double click, or the page resending what it had no answer to.
  expect(await Promise.all([s.share(0), s.share(0)])).toEqual([
    { shared: true, version: 1 },
    { shared: true, version: 1 },
  ]);
  expect(await s.share(0)).toEqual({ shared: true, version: 1 });
  await s.unshare(1);
  // The first click's, arriving at last: she has stopped since.
  expect(await s.share(0)).toEqual({ shared: false, version: 2 });
  expect(await s.share(2)).toEqual({ shared: true, version: 3 });
  // Nor does a late stop end a later sharing.
  expect(await s.unshare(1)).toEqual({ shared: true, version: 3 });
  expect((await s.recorded()).map((r) => r.action)).toEqual(["conversation.shared", "conversation.unshared", "conversation.shared"]);
});

test("sharing › an emptied conversation isn't shared; one shared before its content was removed can be stopped", async () => {
  const s = await setup();
  const empty = () => s.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, s.runId));
  await s.share(0);
  await empty();
  expect(await s.unshare(1)).toEqual({ shared: false, version: 2 });
  await expect(s.share(2)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "engine.chatRemoved" } });
  expect(await s.access(s.ana)).toMatchObject({ shared: false, version: 2 });
});

test("sharing › each page open on it, or on what it consulted, hears of it: a colleague's quiet stream ends when its person stops", async () => {
  const s = await setup();
  await s.share(0);
  const open = async (runId: string, context: typeof s.ana) => {
    const abort = new AbortController();
    // The idle re-check is an hour away: only an event of the run can end it.
    const stream = await call(router.runs.stream, { runId }, { context: { ...context, organizationRecheckMs: 3_600_000 }, signal: abort.signal });
    onTestFinished(async () => {
      abort.abort();
      await stream.return?.(undefined);
    });
    expect((await stream.next()).value).toMatchObject({ type: "snapshot" });
    return stream;
  };
  const colleague = [await open(s.runId, s.bo), await open(s.consultedId, s.bo), await open(s.runId, s.mia)];
  const hers = await open(s.runId, s.ana);
  const next = colleague.map((stream) => stream.next().then(String, (e: unknown) => e));
  await s.unshare(1);
  for (const ended of await Promise.all(next)) expect(ended).toMatchObject(NOT_FOUND);
  expect((await hers.next()).value).toMatchObject({ type: "run", run: { id: s.runId } });
});

test("sharing › a shared conversation says whose it was only while they can open its workspace", async () => {
  const s = await setup();
  await s.share(0);
  await s.db.delete(workspaceMembers).where(and(eq(workspaceMembers.userId, "ana"), eq(workspaceMembers.workspaceId, s.owner.workspaceId)));
  expect(await s.access(s.bo)).toEqual({ id: s.runId, workspaceId: s.owner.workspaceId, shared: true, version: 1, mine: false, person: null });
  await expect(s.unshare(1)).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|FORBIDDEN/) });
});

test("sharing › whatever names a run's person to someone else does only while they can open its workspace: its page, the lists, its failure and its question", async () => {
  const s = await setup();
  await s.share(0);
  // Ana saw to the failure of her Job, whose question then went to the owner.
  await s.db.update(runs).set({ status: "failed", failureAcknowledgedAt: new Date(), failureAcknowledgedBy: "ana" }).where(eq(runs.id, s.buttonId));
  await s.db.update(agents).set({ escalateMode: "auto" }).where(eq(agents.id, s.agentId));
  await s.db.insert(questions).values({
    id: "q_moved",
    runId: s.buttonId,
    ownerId: s.owner.ownerId,
    addresseeId: s.owner.ownerId,
    placement: "notifications",
    kind: "question",
    status: "pending",
    payload: { kind: "choice", questions: [] },
    route: { hop: 3, reason: "orgOwner", tried: ["ana", s.owner.ownerId], left: "notAllowed" },
  });
  const named = async () => ({
    page: (await call(router.runs.access, { runId: s.buttonId }, { context: s.mia })).startedBy,
    conversation: (await call(router.runs.access, { runId: s.runId }, { context: s.bo })).startedBy,
    list: [...new Set((await call(router.runs.list, {}, { context: s.bo })).map((r) => r.startedBy))],
    failure: (await call(router.runs.access, { runId: s.buttonId }, { context: s.mia })).acknowledged?.by,
    question: (await call(router.questions.list, { status: "pending" }, { context: s.owner })).find((q) => q.id === "q_moved")?.escalation?.previous,
  });
  expect(await named()).toEqual({ page: "ana", conversation: "ana", list: ["ana"], failure: "ana", question: "ana" });
  await s.db.delete(workspaceMembers).where(and(eq(workspaceMembers.userId, "ana"), eq(workspaceMembers.workspaceId, s.owner.workspaceId)));
  expect(await named()).toEqual({ page: null, conversation: null, list: [null], failure: null, question: null });
});

test("sharing › what it had read of its person's private things stays told to them alone", async () => {
  const s = await setup();
  await s.db.insert(conversationReads).values({ conversationId: s.runId, source: "memory" });
  await s.share(0);
  expect(await call(router.runs.get, { runId: s.runId }, { context: s.ana })).toMatchObject({ privateReads: { memory: true } });
  expect(await call(router.runs.get, { runId: s.runId }, { context: s.bo })).not.toHaveProperty("privateReads");
});

test("sharing › its span and its count say what was asked and whether it changed, by ids alone", async () => {
  const s = await setup();
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  await s.share(0);
  await s.share(0);
  await s.unshare(1);
  const attributes = [
    { "dispand.share.asked": "share", "dispand.result": "changed" },
    { "dispand.share.asked": "share", "dispand.result": "unchanged" },
    { "dispand.share.asked": "stop", "dispand.result": "changed" },
  ];
  expect((await telemetry.metrics()).filter((m) => m.name === "dispand.conversation.sharings").map((m) => m.attributes)).toEqual(attributes);
  const spans = telemetry.spans().filter((span) => span.name === "conversation.sharing");
  expect(spans.map((span) => span.attributes)).toEqual(attributes.map((a) => expect.objectContaining({ ...a, "dispand.run.id": s.runId })));
});

test("sharing › the organization's owner, who is in no workspace, still has their name on what they shared", async () => {
  const s = await setup();
  await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, s.owner.ownerId));
  await s.db.update(runs).set({ ownerId: s.owner.ownerId }).where(eq(runs.id, s.runId));
  await s.share(0, s.owner);
  expect(await s.access(s.bo)).toMatchObject({ mine: false, person: "Ada" });
  expect(await call(router.runs.access, { runId: s.runId }, { context: s.bo })).toMatchObject({ startedBy: "Ada" });
  const listed = await call(router.runs.list, {}, { context: s.bo });
  expect(listed.find((r) => r.id === s.runId)).toMatchObject({ startedBy: "Ada" });
});
