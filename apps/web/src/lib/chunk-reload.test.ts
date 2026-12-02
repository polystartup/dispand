// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { failUnlessLeaving, reloadOnStyleError } from "./chunk-reload.ts";

const reload = vi.fn();
let stop = () => {};
beforeEach(() => {
  sessionStorage.clear();
  reload.mockClear();
  vi.stubGlobal("location", { ...window.location, reload });
  stop = reloadOnStyleError();
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

const fail = (message = "Unable to preload CSS for /assets/page.css") => {
  const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: new Error(message) });
  window.dispatchEvent(event);
  return event;
};

test("a stylesheet that fails to load reloads the page and swallows the error", () => {
  expect(fail().defaultPrevented).toBe(true);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a script that fails to load is the router's", () => {
  expect(fail("Failed to fetch dynamically imported module: /assets/page.js").defaultPrevented).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

test("a second failure within a minute is left to the error boundary", () => {
  fail();
  expect(fail().defaultPrevented).toBe(false);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a failure a minute later reloads again", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fail();
  vi.setSystemTime(Date.now() + 61_000);
  expect(fail().defaultPrevented).toBe(true);
  expect(reload).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

test("without storage it never reloads", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(fail().defaultPrevented).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

test("once stopped, a failure is left alone", () => {
  stop();
  expect(fail().defaultPrevented).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

test("while the page is being left, a failed load waits a few seconds and reloads nothing, then fails as before", async () => {
  vi.useFakeTimers();
  try {
    const error = new Error("Failed to fetch dynamically imported module: /assets/page.js");
    await expect(failUnlessLeaving(error)).rejects.toBe(error);
    window.dispatchEvent(new Event("beforeunload"));
    let failed = false;
    const held = failUnlessLeaving(error).catch((e: unknown) => ((failed = true), e));
    expect(fail().defaultPrevented).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(failed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await held).toBe(error);
    // The navigation never left the page (a download): a stylesheet that fails now reloads it.
    expect(fail().defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
