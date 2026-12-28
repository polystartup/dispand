import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { runs, stepRuns, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import type { BrowserViews, BrowserWatcher } from "../runners/browser-views.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";

/** A run of the reader's opened by its chat, with a running session on runner `r1` when `live`; the hub's views faked. */
async function watched(live: boolean, start?: (watcher: BrowserWatcher) => (() => void) | undefined) {
  const owner = await ownerContext();
  const reader = await personContext(owner, "reader", "member");
  await owner.db
    .insert(runs)
    .values({ id: "chat", conversationId: "chat", workspaceId: owner.workspaceId, ownerId: "reader", source: "workflow", version: 1, status: "running" });
  if (live)
    await owner.db
      .insert(stepRuns)
      .values({ id: "step", runId: "chat", nodeId: "job", status: "running", sessionId: "s1", runnerId: "r1", startedAt: new Date() });
  const watches: { runnerId: string; sessionId: string; watcher: BrowserWatcher }[] = [];
  const stop = vi.fn();
  const views: BrowserViews = {
    watch: (runnerId, sessionId, watcher) => {
      watches.push({ runnerId, sessionId, watcher });
      return start ? start(watcher) : stop;
    },
    frame: () => undefined,
  };
  owner.hub.browserViews = views;
  const open = async (context: object = reader, stepRunId?: string) => {
    const abort = new AbortController();
    const stream = await call(
      router.runs.browser,
      { runId: "chat", ...(stepRunId ? { stepRunId } : {}) },
      { context: context as typeof reader, signal: abort.signal },
    );
    onTestFinished(async () => {
      abort.abort();
      await stream.return?.(undefined);
    });
    return { stream, abort };
  };
  return { owner, reader, watches, stop, open };
}

test("a run's live browser shows each frame of its running session's browser, its origin with it, and stops watching once closed", async () => {
  const w = await watched(true);
  const { stream } = await w.open();
  const next = stream.next();
  await vi.waitFor(() => expect(w.watches).toHaveLength(1));
  expect(w.watches[0]).toMatchObject({ runnerId: "r1", sessionId: "s1" });
  w.watches[0]!.watcher({ jpeg: "/9j/", origin: "http://localhost:3000" });
  expect((await next).value).toEqual({ type: "frame", jpeg: "/9j/", origin: "http://localhost:3000" });
  // No page open: nothing to show.
  w.watches[0]!.watcher({});
  expect((await stream.next()).value).toEqual({ type: "frame", jpeg: null, origin: null });
  await stream.return?.(undefined);
  expect(w.stop).toHaveBeenCalled();
});

test("no running session says idle; a session this server can't watch, or whose watch ended, says unavailable", async () => {
  const idle = await watched(false);
  expect((await (await idle.open()).stream.next()).value).toEqual({ type: "idle" });
  const elsewhere = await watched(true, () => undefined);
  expect((await (await elsewhere.open()).stream.next()).value).toEqual({ type: "unavailable" });
  const ended = await watched(true);
  const { stream } = await ended.open();
  const next = stream.next();
  await vi.waitFor(() => expect(ended.watches).toHaveLength(1));
  ended.watches[0]!.watcher(null);
  expect((await next).value).toEqual({ type: "unavailable" });
});

test("only someone who may open the run watches it, never a Job; one who loses access sees no frame past the next check", async () => {
  const w = await watched(true);
  const outsider = await personContext(w.owner, "outsider", "member");
  // A run of the reader's own chat: another member can't open it.
  await expect((await w.open(outsider)).stream.next()).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(w.open({ ...w.reader, job: { runId: "chat", ownerId: "reader", workspaceId: w.owner.workspaceId, agentId: "a" } })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const { stream } = await w.open();
  const next = stream.next();
  await vi.waitFor(() => expect(w.watches).toHaveLength(1));
  await w.owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "reader"));
  // Its watch ends meanwhile; the next check finds them gone: the stream ends.
  w.watches[0]!.watcher(null);
  expect((await next).value).toEqual({ type: "unavailable" });
  await expect(stream.next()).rejects.toMatchObject({ code: "NOT_FOUND" });
}, 20_000);

test("a colleague watches a shared conversation's browser only once its session began after the sharing", async () => {
  const w = await watched(true);
  const colleague = await personContext(w.owner, "colleague", "member");
  await w.owner.db.update(runs).set({ sharedAt: new Date(), shareVersion: 1 }).where(eq(runs.id, "chat"));
  // Its session began while the conversation was the reader's alone: it may hold what was private then.
  expect((await (await w.open(colleague)).stream.next()).value).toEqual({ type: "idle" });
  expect(w.watches).toEqual([]);
  await w.owner.db.update(stepRuns).set({ shareVersion: 1 }).where(eq(stepRuns.id, "step"));
  const { stream } = await w.open(colleague);
  const next = stream.next();
  await vi.waitFor(() => expect(w.watches).toHaveLength(1));
  w.watches[0]!.watcher({ jpeg: "/9j/" });
  expect((await next).value).toEqual({ type: "frame", jpeg: "/9j/", origin: null });
});

test("the view watches the step it names, and a run that ended says idle and ends", async () => {
  const w = await watched(true);
  await w.owner.db
    .insert(stepRuns)
    .values({ id: "other", runId: "chat", nodeId: "b", status: "running", sessionId: "s2", runnerId: "r1", startedAt: new Date(Date.now() + 1000) });
  const { stream } = await w.open(w.reader, "step");
  const next = stream.next();
  await vi.waitFor(() => expect(w.watches).toHaveLength(1));
  expect(w.watches[0]).toMatchObject({ sessionId: "s1" });
  w.watches[0]!.watcher({});
  await next;
  await w.owner.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, "chat"));
  const ended = await w.open();
  expect(await ended.stream.next()).toEqual({ done: false, value: { type: "idle" } });
  expect((await ended.stream.next()).done).toBe(true);
});
