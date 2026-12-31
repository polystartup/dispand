import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, questions, runners, runs } from "../db/schema.ts";
import { jobOfToken, jobTokenOf } from "../platform/token.ts";
import { checkGrant } from "../runners/grants.ts";
import { type Numbered, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { MAY_HAVE_RUN } from "./answers.ts";
import { STEERED_ON_CLI } from "./errors.ts";
import { markSteered, takesSteering } from "./steering.ts";

// Steered Jobs on a runner (SECURITY.md): only a session started steered (protocol 46) receives anything once its Job is
// steered. A session started before is ended, and the conversation resumes in a steered start that carries what it was
// owed; the Job endpoint refuses its token meanwhile.

type Start = Extract<Numbered, { type: "session.start" }>;

/** A Job on a runner, its session started unsteered, then steered (as a consult's answer from the other side marks it). */
async function steeredJob(chat = false, personal = false) {
  const s = await startedJob({ chat, personal });
  const token = async () => {
    const [run] = await s.context.db.select({ id: runs.id, tokenSealed: runs.tokenSealed }).from(runs).where(eq(runs.id, s.runId));
    return jobTokenOf(s.context.secrets, run!)!;
  };
  const before = await token();
  expect(await jobOfToken(s.context.db, before)).not.toBeNull();
  await s.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, s.runId));
  /** The runner ends the session it was told to stop: its stop's error, then its end. */
  const ends = () => {
    s.runner().emit(s.sessionId, { type: "error", message: "the session was stopped" });
    s.runner().emit(s.sessionId, { type: "session-ended" });
  };
  return { ...s, token, before, ends };
}

test("a steered Job's answer never reaches its session started unsteered: it ends, and the conversation resumes steered, the answer in its prompt", async () => {
  const s = await steeredJob();
  // Between the mark and the steered start, the Job endpoint refuses the old session's token.
  expect(await jobOfToken(s.context.db, s.before)).toBeNull();
  const id = await s.consulted("Plan B, sentinel-steered-answer.");
  // Nothing is written to it: it is told to end.
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  expect(s.machine.took.filter((m) => m.type === "session.answer")).toEqual([]);
  expect((await s.question(id)).deliveredAt).toBeNull();
  s.ends();
  // Its conversation resumes in a steered start, which carries the answer as words: the `ask` call it waited on ended with it.
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.start"]));
  const resumed = s.machine.took.at(-1) as Start;
  expect(resumed.start).toMatchObject({ sessionId: s.sessionId, steered: true, resumeCliSessionId: "cli-1" });
  expect(resumed.start.prompt).toContain("sentinel-steered-answer");
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // The replacement's end is a write of its own, after the start went: the answer's receipt may be stored before it.
  await waitFor(async () => expect(await s.row()).toMatchObject({ status: "running", resumeAfterSession: null, start: { steered: true } }));
  // The steered session may call Dispand again, and takes what comes next as itself.
  expect(await jobOfToken(s.context.db, await s.token())).not.toBeNull();
  await s.allow();
  await waitFor(() => expect(s.machine.took.at(-1)).toMatchObject({ type: "session.answer", sessionId: s.sessionId }));
});

test("a steered chat's message waits for the steered start too: the session started unsteered never gets it", async () => {
  const s = await steeredJob(true);
  // Its first turn is over: the message would go at once.
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  s.runner().emit(s.sessionId, { type: "turn-end", turnId: "t1" });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("idle"));
  await s.context.engine.sendChat(s.runId, "sentinel-chat-message");
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  expect(s.machine.took.filter((m) => m.type !== "session.start")).toEqual([]);
  s.ends();
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.at(-1) as Start;
  expect(resumed.start.steered).toBe(true);
  expect(resumed.start.prompt).toContain("sentinel-chat-message");
});

test("a steered Job whose runner doesn't take steered starts never gets the text: its session ends, and the step fails, told why", async () => {
  const s = await steeredJob();
  await s.context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL - 1 })
    .where(eq(runners.id, s.runnerId));
  await s.consulted("sentinel-never-sent");
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  s.ends();
  await waitFor(async () => expect(await s.row()).toMatchObject({ status: "failed", error: STEERED_ON_CLI }));
  expect(s.machine.took.map((m) => m.type)).toEqual(["session.start"]);
  expect(JSON.stringify(s.machine.seen)).not.toContain("sentinel-never-sent");
});

test("a Job on a personal subscription takes steering text: its unsteered worker ends, and the conversation goes on in a steered worker of its own grant", async () => {
  const s = await steeredJob(false, true);
  expect(await takesSteering(s.context.db, s.runId)).toBe(true);
  const first = (s.machine.took[0] as Start).start.grant!;
  const id = await s.consulted("Plan B, sentinel-personal-answer.");
  // The unsteered worker gets nothing more: it is told to end.
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  expect(s.machine.took.filter((m) => m.type === "session.answer")).toEqual([]);
  s.ends();
  // A steered start on the same subscription, with a grant of its own, carrying the answer as words.
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.start"]));
  const resumed = s.machine.took.at(-1) as Start;
  expect(resumed.start).toMatchObject({ sessionId: s.sessionId, steered: true, resumeCliSessionId: "cli-1", grant: { enrollmentId: first.enrollmentId } });
  expect(resumed.start.grant!.id).not.toBe(first.id);
  expect(resumed.start.prompt).toContain("sentinel-personal-answer");
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  await waitFor(async () =>
    expect(await s.row()).toMatchObject({ status: "running", resumeAfterSession: null, pendingAction: null, start: { steered: true } }),
  );
  // Nothing granted to the old worker outlives it: its grant is over.
  expect(await checkGrant(s.context.db, s.runnerId, first.id)).toBeFalsy();
  expect(await checkGrant(s.context.db, s.runnerId, resumed.start.grant!.id)).toBeTruthy();
});

test("a personal worker's approval written but never acknowledged before the switch is told as may already have run, and the steered session asks again", async () => {
  const s = await startedJob({ personal: true });
  // The approval is written to the unsteered worker; its receipt never comes back.
  s.runner().cut = { type: "session.answer", at: "receipt" };
  const allowed = await s.allow();
  await s.runner().closed;
  expect((await s.question(allowed)).deliveredAt).toBeNull();
  // Meanwhile the Job is steered: a consult's answer from the other side waits.
  await s.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, s.runId));
  await s.consulted("sentinel-after-approval", false);
  const runner = await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  runner.emit(s.sessionId, { type: "error", message: "the session was stopped" });
  runner.emit(s.sessionId, { type: "session-ended" });
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.at(-1) as Start;
  expect(resumed.start.steered).toBe(true);
  // The approval rides the steered start as words, with Dispand's warning, and the consult's answer with it.
  expect(resumed.start.prompt).toContain(`The owner allowed Bash.\n\n${MAY_HAVE_RUN}`);
  expect(resumed.start.prompt).toContain("sentinel-after-approval");
  // The same action asked again is a new question for the subscriber: the old approval answers nothing more.
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  const again = await s.allow();
  expect(again).not.toBe(allowed);
  await waitFor(() => expect(s.machine.took.at(-1)).toMatchObject({ type: "session.answer", sessionId: s.sessionId }));
});

test("a personal Job steered by a community skill from its first start runs on its owner's subscription, steered from the start", async () => {
  const s = await startedJob({ personal: true, skill: "community" });
  const first = (s.machine.took[0] as Start).start;
  // Steered from the first start: the strictest the runner has, on the owner's enrollment, with a grant of its own.
  expect(first).toMatchObject({ steered: true, grant: { enrollmentId: "enr_1" } });
  expect(await checkGrant(s.context.db, s.runnerId, first.grant!.id)).not.toBeNull();
  const [run] = await s.context.db.select({ steeredAt: runs.steeredAt }).from(runs).where(eq(runs.id, s.runId));
  expect(run!.steeredAt).not.toBeNull();
  expect(await s.row()).toMatchObject({ status: "running", start: { steered: true } });
  // Nothing to switch: a consult's answer reaches it without ending its worker.
  // Asked by this worker, so under its grant, as every personal question is.
  const id = await s.consulted("sentinel-community", false);
  await s.context.db.update(questions).set({ grantId: first.grant!.id }).where(eq(questions.id, id));
  await s.context.engine.deliver(s.stepId);
  await waitFor(() => expect(s.machine.seen.filter((m) => m.type === "session.answer")).toHaveLength(1));
  expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(1);
  expect(s.machine.frames).not.toContain("session.stop");
});

test("an agent that keeps its own settings after a consult: its session started unsteered goes on and gets the answer; other outside text then ends it, and it resumes steered", async () => {
  const s = await startedJob();
  await s.context.db
    .update(agents)
    .set({ bundles: ["configure"], keepsOwnSettings: true })
    .where(eq(agents.id, s.agentId));
  const token = async () => {
    const [run] = await s.context.db.select({ id: runs.id, tokenSealed: runs.tokenSealed }).from(runs).where(eq(runs.id, s.runId));
    return jobTokenOf(s.context.secrets, run!)!;
  };
  // Steered by a consult's answer alone, as `markSteered` records it.
  await s.context.db.update(runs).set({ steeredAt: new Date(), steeredByConsult: true }).where(eq(runs.id, s.runId));
  expect(await jobOfToken(s.context.db, await token())).not.toBeNull();
  const id = await s.consulted("Plan B.");
  await waitFor(() => expect(s.machine.took.at(-1)).toMatchObject({ type: "session.answer", sessionId: s.sessionId }));
  expect(s.machine.frames).not.toContain("session.stop");
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // A marketplace's text ends that: the next write stops the session, which resumes in a steered start.
  await s.context.db.transaction((tx) => markSteered(tx, s.runId, "plugins-discover"));
  expect(await jobOfToken(s.context.db, await token())).toBeNull();
  await s.consulted("Plan C, sentinel-after-outside-text.");
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  s.runner().emit(s.sessionId, { type: "error", message: "the session was stopped" });
  s.runner().emit(s.sessionId, { type: "session-ended" });
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.filter((m) => m.type === "session.start").at(-1) as Start;
  expect(resumed.start).toMatchObject({ sessionId: s.sessionId, steered: true });
  expect(resumed.start.prompt).toContain("sentinel-after-outside-text");
});

test("an agent that keeps its own settings after a consult resumes its conversation as an ordinary session; switched off, the resume is steered, and on again it is ordinary again", async () => {
  const s = await startedJob();
  await s.context.db
    .update(agents)
    .set({ bundles: ["configure"], keepsOwnSettings: true })
    .where(eq(agents.id, s.agentId));
  await s.context.db.update(runs).set({ steeredAt: new Date(), steeredByConsult: true }).where(eq(runs.id, s.runId));
  const starts = () => s.machine.took.filter((m): m is Start => m.type === "session.start");
  /** Its runner reconnects holding no session: the conversation resumes in a new start. */
  const resume = async (n: number) => {
    await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
    await s.reconnect([]);
    await waitFor(() => expect(starts()).toHaveLength(n + 1));
    return starts().at(-1)!.start;
  };
  expect((await resume(1)).steered).toBeUndefined();
  await s.context.db.update(agents).set({ keepsOwnSettings: false }).where(eq(agents.id, s.agentId));
  expect((await resume(2)).steered).toBe(true);
  // On again, the next fresh start is an ordinary one once more.
  await s.context.db.update(agents).set({ keepsOwnSettings: true }).where(eq(agents.id, s.agentId));
  expect((await resume(3)).steered).toBeUndefined();
});
