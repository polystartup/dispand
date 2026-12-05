import { messages } from "../db/schema.ts";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { startedJob, waitFor } from "../runners/test-support-runner.ts";

// A session's inputs reach its runner over a real WebSocket, as the hub and the engine send them.

test("an answer reaches its session's runner over the socket, and is marked delivered", async () => {
  const s = await startedJob();
  const id = await s.allow();
  await waitFor(() =>
    expect(s.machine.took.filter((m) => m.type === "session.answer")).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, questionId: "q-1", answer: { kind: "permission", decision: "allow" } }),
    ]),
  );
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
});

// The lost answer, as delivery works today: written into a connection that dies before the runner
// reads it, it counts as delivered at the write, so the next catch-up never sends it again and its
// session waits for good.
test("today, an answer cut on the wire counts as delivered and never goes again", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer" };
  const id = await s.allow();
  await s.runner().closed;
  expect(s.runner().wasCut).toBe(true);
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  const runner = await s.reconnect([s.sessionId]);
  // An event sent after the hello is handled once its catch-up is done: nothing went again by then.
  runner.emit(s.sessionId, { type: "text", delta: "caught up", newMessage: true });
  await waitFor(async () =>
    expect(
      await s.context.db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.runId, s.runId), eq(messages.text, "caught up"))),
    ).toHaveLength(1),
  );
  // And whatever the catch-up started has settled.
  await s.context.engine.idle();
  expect(s.machine.took.filter((m) => m.type === "session.answer")).toEqual([]);
});
