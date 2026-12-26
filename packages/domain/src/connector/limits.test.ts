import { expect, onTestFinished, test, vi } from "vitest";
import { memoryRateLimits } from "./limits.ts";

test("a count over an hour is kept while counts over a minute come and go", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const limits = memoryRateLimits();
  const [hour, minute] = [
    { window: 3600, max: 1 },
    { window: 60, max: 1 },
  ];
  expect(await limits.consume("hourly", hour)).toEqual({ allowed: true, retryAfter: null });
  vi.advanceTimersByTime(120_000);
  expect((await limits.consume("each minute", minute)).allowed).toBe(true);
  expect(await limits.consume("hourly", hour)).toEqual({ allowed: false, retryAfter: 3480 });
  vi.advanceTimersByTime(3480_000);
  expect((await limits.consume("hourly", hour)).allowed).toBe(true);
});
