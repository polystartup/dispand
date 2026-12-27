// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { lastOwnInput, trackOwnInputs } from "./own-inputs.ts";

afterEach(() => vi.useRealTimers());

test("the app's own clicks and keys are kept, until it stops keeping them", () => {
  vi.useFakeTimers();
  const stop = trackOwnInputs();
  vi.setSystemTime(1_000);
  window.dispatchEvent(new Event("pointerdown"));
  expect(lastOwnInput()).toBe(1_000);
  vi.setSystemTime(2_000);
  window.dispatchEvent(new KeyboardEvent("keydown"));
  expect(lastOwnInput()).toBe(2_000);
  // A long press on the app: the release, which activates a touch screen, counts too.
  vi.setSystemTime(9_000);
  window.dispatchEvent(new Event("pointerup"));
  expect(lastOwnInput()).toBe(9_000);
  vi.setSystemTime(2_000);
  window.dispatchEvent(new Event("touchend"));
  expect(lastOwnInput()).toBe(2_000);
  // Back to a page through history: the activation left may be another frame's.
  vi.setSystemTime(2_500);
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect(lastOwnInput()).toBe(2_500);
  stop();
  vi.setSystemTime(3_000);
  window.dispatchEvent(new Event("pointerdown"));
  expect(lastOwnInput()).toBe(2_500);
});
