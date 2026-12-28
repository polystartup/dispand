import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MAX_FRAME_BASE64, type BrowserFrameMessage } from "@dispand/runner-protocol";
import { BrowserWatches, FRAME_EVERY_MS, originOf } from "./browser-watch.ts";
import type { SessionTools } from "./sandbox/tools.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A session whose browser shows `page.data` at `page.url`, or none (`page.data` undefined). */
function session(page: { data?: string; url?: string }) {
  const screenshot = vi.fn(async () =>
    page.data === undefined ? undefined : { result: { content: [{ type: "image" as const, data: page.data, mimeType: "image/jpeg" }] }, url: page.url },
  );
  return { tools: { screenshot } as unknown as SessionTools, screenshot };
}

function watches(sessions: Record<string, SessionTools>, online = () => true) {
  const sent: BrowserFrameMessage[] = [];
  const w = new BrowserWatches(
    (id) => sessions[id],
    (msg) => online() && sent.push(msg) > 0,
  );
  return { w, sent };
}

const tick = () => vi.advanceTimersByTimeAsync(FRAME_EVERY_MS);

test("a watched browser's frame goes when it changes, with its origin alone, until the watch ends", async () => {
  const page = { data: "AAAA", url: "https://example.com/private?token=x" };
  const s = session(page);
  const { w, sent } = watches({ s1: s.tools });
  w.watch("s1", 3);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent).toEqual([{ type: "browser.frame", sessionId: "s1", jpeg: "AAAA", origin: "https://example.com" }]);
  await tick();
  expect(sent).toHaveLength(1); // Unchanged: not sent again.
  page.data = "BBBB";
  await tick();
  expect(sent.at(-1)).toMatchObject({ jpeg: "BBBB" });
  // Said again, the watch goes on, its frame sent again unchanged; past its time, no screenshot is taken.
  w.watch("s1", 2);
  await tick();
  expect(sent).toHaveLength(3);
  expect(sent.at(-1)).toMatchObject({ jpeg: "BBBB" });
  await vi.advanceTimersByTimeAsync(5 * FRAME_EVERY_MS);
  const calls = s.screenshot.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5 * FRAME_EVERY_MS);
  expect(s.screenshot.mock.calls.length).toBe(calls);
});

test("a watch said to stop stops at once, and a frame not sent offline goes at the next tick", async () => {
  const s = session({ data: "AAAA", url: "http://localhost:3000/" });
  let online = false;
  const { w, sent } = watches({ s1: s.tools }, () => online);
  w.watch("s1", 30);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent).toEqual([]);
  online = true;
  await tick();
  expect(sent).toEqual([{ type: "browser.frame", sessionId: "s1", jpeg: "AAAA", origin: "http://localhost:3000" }]);
  w.watch("s1", 0);
  const calls = s.screenshot.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * FRAME_EVERY_MS);
  expect(s.screenshot.mock.calls.length).toBe(calls);
});

test("no browser open, a frame over the bound or a session gone shows nothing; a session gone ends its watch", async () => {
  const page: { data?: string; url?: string } = {};
  const s = session(page);
  const sessions: Record<string, SessionTools> = { s1: s.tools };
  const { w, sent } = watches(sessions);
  w.watch("s1", 60);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent).toEqual([{ type: "browser.frame", sessionId: "s1" }]);
  Object.assign(page, { data: "A".repeat(MAX_FRAME_BASE64 + 4), url: "https://example.com/" });
  await tick();
  expect(sent.at(-1)).toEqual({ type: "browser.frame", sessionId: "s1", origin: "https://example.com" });
  delete sessions.s1;
  await tick();
  expect(sent.at(-1)).toEqual({ type: "browser.frame", sessionId: "s1" });
  const count = sent.length;
  await vi.advanceTimersByTimeAsync(10 * FRAME_EVERY_MS);
  expect(sent).toHaveLength(count);
});

test("a page's origin is shown, never its path, and nothing for a page with none", () => {
  expect(originOf("http://localhost:3000/a/b?c=d#e")).toBe("http://localhost:3000");
  expect(originOf("about:blank")).toBeUndefined();
  expect(originOf("not a url")).toBeUndefined();
  expect(originOf(undefined)).toBeUndefined();
});
