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
  stop();
  vi.setSystemTime(3_000);
  window.dispatchEvent(new Event("pointerdown"));
  expect(lastOwnInput()).toBe(2_000);
});
