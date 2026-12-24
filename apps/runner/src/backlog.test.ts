import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_NOT_RUNNING } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { BacklogFile, RETRY_MS } from "./backlog.ts";

test("an error written before failures had a kind is read back with its kind", () => {
  const dir = mkdtempSync(join(tmpdir(), "backlog-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "backlog.jsonl");
  const event = (seq: number, message: string) => JSON.stringify({ type: "event", seq, sessionId: "ses_1", event: { type: "error", message } });
  writeFileSync(path, `${event(1, SESSION_NOT_RUNNING.message)}\n${event(2, "boom")}\n`);
  const file = new BacklogFile(path, { bytes: () => 0, raws: () => [] });
  onTestFinished(() => file.close());
  expect(file.load().map((e) => e.event)).toEqual([SESSION_NOT_RUNNING, { type: "error", message: "boom" }]);
});

/** Every write fails as on a full disk, until the function it returns frees it. */
function fillDisk() {
  const { writeSync } = fs;
  fs.writeSync = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  const free = () => {
    fs.writeSync = writeSync;
    syncBuiltinESMExports();
  };
  onTestFinished(free);
  return free;
}

test.each([
  ["a timer", false],
  ["the file's closing", true],
] as const)("a file that failed to write is written again by %s, every 5 seconds until there is room", (_name, byClose) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const dir = mkdtempSync(join(tmpdir(), "backlog-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const raw = JSON.stringify({ type: "event", seq: 1, sessionId: "ses_1", event: { type: "turn-end" } });
  const file = new BacklogFile(join(dir, "backlog.jsonl"), { bytes: () => raw.length, raws: () => [raw] });
  const free = fillDisk();
  file.write(raw, "turn-end");
  expect(file.failing).toBe(true);
  // Still no room: the timer is set again.
  vi.advanceTimersByTime(RETRY_MS);
  expect(file.failing).toBe(true);
  free();
  if (byClose) file.close();
  else vi.advanceTimersByTime(RETRY_MS);
  expect(file.failing).toBe(false);
  file.close();
});
