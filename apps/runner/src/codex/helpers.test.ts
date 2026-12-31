import type { HarnessEvent } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { codexHelpers } from "./helpers.ts";

test("a Codex helper is told once as it starts (its prompt once, also when it comes after), under a helper that started it, then its calls; cut, it ends stopped, and nothing more is counted", () => {
  const events: HarnessEvent[] = [];
  const helpers = codexHelpers(
    (e) => events.push(e),
    () => undefined,
  );
  helpers.started("thr_a", "thr_main", undefined, "Read the tests");
  helpers.started("thr_a", "thr_main", "again", undefined);
  helpers.started("thr_b", "thr_a", "/root/b", undefined);
  // Its prompt after its start: told then, once.
  helpers.started("thr_b", "thr_a", undefined, "Read one");
  helpers.started("thr_b", "thr_a", undefined, "Read one");
  helpers.call("thr_a");
  expect(helpers.running("thr_a")).toBe(true);
  helpers.turnEnded("thr_a", "interrupted");
  helpers.turnEnded("thr_a", "completed");
  helpers.call("thr_a");
  helpers.turnEnded("thr_b", "failed");
  helpers.call("thr_unknown");
  expect(helpers.running("thr_a")).toBe(false);
  expect(events.map((e) => (e.type === "helper" ? { ...e, durationMs: 0 } : e))).toEqual([
    { type: "helper", helperId: "thr_a", status: "running", prompt: "Read the tests", toolCalls: 0, durationMs: 0 },
    { type: "helper", helperId: "thr_b", status: "running", parentId: "thr_a", description: "/root/b", toolCalls: 0, durationMs: 0 },
    { type: "helper", helperId: "thr_b", status: "running", prompt: "Read one", toolCalls: 0, durationMs: 0 },
    { type: "helper", helperId: "thr_a", status: "running", toolCalls: 1, durationMs: 0 },
    { type: "helper", helperId: "thr_a", status: "stopped", toolCalls: 1, durationMs: 0 },
    { type: "helper", helperId: "thr_b", status: "failed", toolCalls: 0, durationMs: 0 },
  ]);
});
