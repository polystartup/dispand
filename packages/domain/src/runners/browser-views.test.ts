import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BROWSER_WATCH_PROTOCOL } from "@dispand/runner-protocol";
import { type BrowserView, LocalBrowserViews, WATCH_RENEW_MS, WATCH_SECONDS } from "./browser-views.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function views(protocols: Record<string, number> = { r1: BROWSER_WATCH_PROTOCOL }, sends = () => Promise.resolve<unknown>("conn")) {
  const sent: { runnerId: string; sessionId: string; seconds: number }[] = [];
  const local = new LocalBrowserViews({
    protocol: (runnerId) => protocols[runnerId],
    send: (runnerId, msg) => (sent.push({ runnerId, sessionId: msg.sessionId, seconds: msg.seconds }), sends()),
  });
  return { local, sent };
}

const frame = (sessionId: string, jpeg?: string) => ({ type: "browser.frame" as const, sessionId, ...(jpeg ? { jpeg, origin: "https://example.com" } : {}) });

test("one watch per session goes to its runner, said again while watched, and stopped with its last watcher", async () => {
  const { local, sent } = views();
  const a: (BrowserView | null)[] = [];
  const b: (BrowserView | null)[] = [];
  const stopA = local.watch("r1", "s1", (v) => a.push(v))!;
  expect(sent).toEqual([{ runnerId: "r1", sessionId: "s1", seconds: WATCH_SECONDS }]);
  local.frame("r1", frame("s1", "AAAA"));
  // A second watcher shares the watch and gets the last frame at once.
  const stopB = local.watch("r1", "s1", (v) => b.push(v))!;
  expect(sent).toHaveLength(1);
  expect(b).toEqual([{ jpeg: "AAAA", origin: "https://example.com" }]);
  await vi.advanceTimersByTimeAsync(WATCH_RENEW_MS);
  expect(sent).toHaveLength(2);
  stopA();
  stopB();
  expect(sent.at(-1)).toEqual({ runnerId: "r1", sessionId: "s1", seconds: 0 });
  await vi.advanceTimersByTimeAsync(3 * WATCH_RENEW_MS);
  expect(sent).toHaveLength(3);
  expect(a).toEqual([{ jpeg: "AAAA", origin: "https://example.com" }]);
});

test("a frame from another runner than the watch's, or of a session nobody watches, reaches nobody", () => {
  const { local } = views({ r1: BROWSER_WATCH_PROTOCOL, r2: BROWSER_WATCH_PROTOCOL });
  const got: (BrowserView | null)[] = [];
  local.watch("r1", "s1", (v) => got.push(v));
  local.frame("r2", frame("s1", "AAAA"));
  local.frame("r1", frame("s2", "AAAA"));
  local.frame("r1", frame("s1"));
  expect(got).toEqual([{}]);
});

test("no watch of a runner not connected here or too old; a watch whose runner left ends, its watchers told", async () => {
  expect(views({ r1: BROWSER_WATCH_PROTOCOL - 1 }).local.watch("r1", "s1", () => undefined)).toBeUndefined();
  expect(views({}).local.watch("r1", "s1", () => undefined)).toBeUndefined();
  let connected = true;
  const { local } = views(undefined, () => Promise.resolve(connected ? "conn" : false));
  const got: (BrowserView | null)[] = [];
  local.watch("r1", "s1", (v) => got.push(v));
  connected = false;
  await vi.advanceTimersByTimeAsync(WATCH_RENEW_MS);
  expect(got).toEqual([null]);
  // Watched again, it starts over.
  connected = true;
  expect(local.watch("r1", "s1", () => undefined)).toBeTypeOf("function");
});

test("a session that moved to another runner is watched there: the old watch ends", () => {
  const { local } = views({ r1: BROWSER_WATCH_PROTOCOL, r2: BROWSER_WATCH_PROTOCOL });
  const old: (BrowserView | null)[] = [];
  local.watch("r1", "s1", (v) => old.push(v));
  const now: (BrowserView | null)[] = [];
  local.watch("r2", "s1", (v) => now.push(v));
  local.frame("r2", frame("s1", "BBBB"));
  expect(old).toEqual([null]);
  expect(now).toEqual([{ jpeg: "BBBB", origin: "https://example.com" }]);
});
