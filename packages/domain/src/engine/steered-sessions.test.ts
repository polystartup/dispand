import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runners, runs } from "../db/schema.ts";
import { jobOfToken, jobTokenOf } from "../platform/token.ts";
import { type Numbered, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { STEERED_ON_CLI } from "./errors.ts";
import { takesSteering } from "./steering.ts";

// Steered Jobs on a runner (SECURITY.md): only a session started steered (protocol 46) receives anything once its Job is
// steered. A session started before is ended, and the conversation resumes in a steered start that carries what it was
// owed; the Job endpoint refuses its token meanwhile.

type Start = Extract<Numbered, { type: "session.start" }>;

/** A Job on a runner, its session started unsteered, then steered (as a consult's answer from the other side marks it). */
async function steeredJob(chat = false) {
  const s = await startedJob({ chat });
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

test("a Job on a personal subscription takes no steering text: its worker can't resume with an answer it never got", async () => {
  const s = await startedJob({ personal: true });
  expect(await takesSteering(s.context.db, s.runId)).toBe(false);
  const ordinary = await startedJob();
  expect(await takesSteering(ordinary.context.db, ordinary.runId)).toBe(true);
});
