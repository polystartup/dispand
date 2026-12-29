import { GIT_RELAY_PROTOCOL } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { jobNarrowings, runners, runs } from "../db/schema.ts";
import { type Numbered, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { REGISTRY_HOSTS } from "./narrow.ts";

// A Job holding private code (`git/narrow.ts`): every later start of its session carries the narrowing, and none goes to a
// runner too old to enforce it.

type Start = Extract<Numbered, { type: "session.start" }>;

/** A Job on a runner whose first start went unnarrowed, then opened a private repository, then steered: its session starts again. */
async function narrowedJob() {
  const s = await startedJob();
  expect((s.machine.took[0] as Start).start.narrowed).toBeUndefined();
  await s.context.db.insert(jobNarrowings).values({ runId: s.runId });
  await s.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, s.runId));
  await s.consulted("Go on.");
  await waitFor(() => expect(s.machine.frames).toContain("session.stop"));
  return s;
}

test("a resumed session of a Job holding private code starts narrowed to the registries", async () => {
  const s = await narrowedJob();
  s.runner().emit(s.sessionId, { type: "error", message: "the session was stopped" });
  s.runner().emit(s.sessionId, { type: "session-ended" });
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.start"]));
  expect((s.machine.took.at(-1) as Start).start).toMatchObject({ sessionId: s.sessionId, resumeCliSessionId: "cli-1", narrowed: REGISTRY_HOSTS });
});

test("a Job holding private code doesn't start again on a runner too old to narrow it: its step fails, nothing is sent", async () => {
  const s = await narrowedJob();
  await s.context.db
    .update(runners)
    .set({ protocolVersion: GIT_RELAY_PROTOCOL - 1 })
    .where(eq(runners.id, s.runnerId));
  s.runner().emit(s.sessionId, { type: "error", message: "the session was stopped" });
  s.runner().emit(s.sessionId, { type: "session-ended" });
  await waitFor(async () => expect((await s.row()).status).toBe("failed"));
  expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(1);
});
