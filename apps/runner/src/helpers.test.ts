import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { claudeHelpers, HELPERS_BUSY, HELPERS_TOO_DEEP, MAX_WORKING_HELPERS } from "./helpers.ts";

const base = { uuid: "00000000-0000-0000-0000-000000000000", session_id: "s" } as const;
const started = (taskId: string, extra: object = {}) =>
  ({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: `call-${taskId}`,
    task_type: "local_agent",
    description: `Do ${taskId}`,
    prompt: `Please ${taskId}`,
    ...base,
    ...extra,
  }) as unknown as SDKMessage;
const progress = (taskId: string, tool_uses: number, duration_ms: number) =>
  ({
    type: "system",
    subtype: "task_progress",
    task_id: taskId,
    description: "",
    usage: { total_tokens: 1, tool_uses, duration_ms },
    ...base,
  }) as unknown as SDKMessage;
const notification = (taskId: string, status: string, usage?: object) =>
  ({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status,
    output_file: "",
    summary: "",
    ...(usage ? { usage } : {}),
    ...base,
  }) as unknown as SDKMessage;
const said = (parent: string, id: string, content: object[], usage: object = { input_tokens: 10, output_tokens: 2 }) =>
  ({ type: "assistant", parent_tool_use_id: parent, message: { id, model: "claude-haiku-4-5", content, usage }, ...base }) as unknown as SDKMessage;

function run(...msgs: SDKMessage[]) {
  const events: HarnessEvent[] = [];
  const helpers = claudeHelpers((e) => events.push(e));
  for (const m of msgs) helpers.read(m);
  return events;
}

test("a helper is told once with what it was asked, then its counts, its text and its tokens, then its end once", () => {
  const events = run(
    started("t1"),
    progress("t1", 2, 1500),
    said("call-t1", "m1", [{ type: "text", text: "Reading the tests." }], { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 1 }),
    // The same call again with its output grown: counted once, at its largest.
    said("call-t1", "m1", [{ type: "tool_use", id: "x", name: "Read", input: {} }], { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 40 }),
    notification("t1", "completed", { total_tokens: 1, tool_uses: 3, duration_ms: 4000 }),
    notification("t1", "completed"),
  );
  expect(events).toEqual([
    { type: "helper", helperId: "t1", status: "running", description: "Do t1", prompt: "Please t1" },
    { type: "helper", helperId: "t1", status: "running", toolCalls: 2, durationMs: 1500 },
    { type: "helper-text", helperId: "t1", text: "Reading the tests." },
    {
      type: "helper",
      helperId: "t1",
      status: "running",
      toolCalls: 2,
      durationMs: 1500,
      usage: [{ model: "claude-haiku-4-5", input: 100, cacheRead: 50, cacheWrite: 0, cacheWrite1h: 0, output: 1, calls: 1 }],
    },
    expect.objectContaining({ status: "running", usage: [expect.objectContaining({ output: 40 })] }),
    {
      type: "helper",
      helperId: "t1",
      status: "completed",
      toolCalls: 3,
      durationMs: 4000,
      usage: [{ model: "claude-haiku-4-5", input: 100, cacheRead: 50, cacheWrite: 0, cacheWrite1h: 0, output: 40, calls: 1 }],
    },
  ]);
});

test("a helper started by another names it; one whose parent isn't a helper names none", () => {
  const events = run(started("t1"), started("t2", { parent_task_id: "t1" }), started("t3", { parent_task_id: "gone" }));
  expect(events.map((e) => (e.type === "helper" ? [e.helperId, e.parentId] : null))).toEqual([
    ["t1", undefined],
    ["t2", "t1"],
    ["t3", undefined],
  ]);
});

test("a stop, a failure and a kill end a helper; a shell command, a workflow and an ambient task are no helpers", () => {
  const events = run(
    started("a"),
    started("b"),
    started("c"),
    started("sh", { task_type: "local_bash" }),
    started("wf", { task_type: "local_workflow" }),
    started("amb", { ambient: true }),
    notification("a", "stopped"),
    notification("b", "failed"),
    { type: "system", subtype: "task_updated", task_id: "c", patch: { status: "killed" }, ...base } as unknown as SDKMessage,
    progress("a", 9, 9),
    notification("sh", "completed"),
  );
  expect(events.filter((e) => e.type === "helper" && e.status !== "running")).toEqual([
    { type: "helper", helperId: "a", status: "stopped" },
    { type: "helper", helperId: "b", status: "failed" },
    { type: "helper", helperId: "c", status: "stopped" },
  ]);
  expect(events.filter((e) => e.type === "helper").map((e) => (e as { helperId: string }).helperId)).not.toContain("sh");
});

test("the session's own text and frames of no known helper tell nothing", () => {
  const events = run(
    {
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: "m", model: "x", content: [{ type: "text", text: "main" }] },
      ...base,
    } as unknown as SDKMessage,
    said("call-unknown", "m2", [{ type: "text", text: "lost" }]),
  );
  expect(events).toEqual([]);
});

test("each run of a task is a helper of its own, a resume keeping what the first run was asked; a late frame of the first run tells nothing", () => {
  const events = run(
    started("t1", { run_id: "r1" }),
    notification("t1", "completed"),
    started("t1", { run_id: "r2", prompt: undefined, tool_use_id: "call-again" }),
    { ...(progress("t1", 5, 10) as object), run_id: "r1" } as unknown as SDKMessage,
    said("call-again", "m9", [{ type: "text", text: "Going on." }]),
    { ...(notification("t1", "completed", { total_tokens: 1, tool_uses: 2, duration_ms: 20 }) as object), run_id: "r2" } as unknown as SDKMessage,
  );
  expect(events).toEqual([
    { type: "helper", helperId: "t1/r1", status: "running", description: "Do t1", prompt: "Please t1" },
    { type: "helper", helperId: "t1/r1", status: "completed" },
    { type: "helper", helperId: "t1/r2", status: "running", description: "Do t1", prompt: "Please t1" },
    { type: "helper-text", helperId: "t1/r2", text: "Going on." },
    expect.objectContaining({ helperId: "t1/r2", status: "running", usage: [expect.objectContaining({ input: 10 })] }),
    expect.objectContaining({ helperId: "t1/r2", status: "completed", toolCalls: 2, durationMs: 20 }),
  ]);
});

test("a late start of a task's earlier run changes nothing", () => {
  const events = run(started("t1", { run_id: "r1" }), started("t1", { run_id: "r2" }), started("t1", { run_id: "r1" }), {
    ...(notification("t1", "completed") as object),
    run_id: "r2",
  } as unknown as SDKMessage);
  expect(events.map((e) => (e.type === "helper" ? [e.helperId, e.status] : null))).toEqual([
    ["t1/r1", "running"],
    ["t1/r1", "stopped"],
    ["t1/r2", "running"],
    ["t1/r2", "completed"],
  ]);
});

test("an end told before the final counts keeps them, without a second end", () => {
  const events = run(
    started("t1"),
    { type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "completed" }, ...base } as unknown as SDKMessage,
    notification("t1", "completed", { total_tokens: 1, tool_uses: 7, duration_ms: 900 }),
    notification("t1", "completed", { total_tokens: 1, tool_uses: 7, duration_ms: 900 }),
  );
  expect(events.slice(1)).toEqual([
    { type: "helper", helperId: "t1", status: "completed" },
    { type: "helper", helperId: "t1", status: "completed", toolCalls: 7, durationMs: 900 },
  ]);
});

test("a backgrounded main session is the session itself: never a helper", () => {
  const events: HarnessEvent[] = [];
  const helpers = claudeHelpers((e) => events.push(e));
  helpers.read(started("main", { subagent_type: "main-session" }));
  expect(events).toEqual([]);
});

test("a task resumed after a pause ends its earlier run: no helper is left running", () => {
  const events: HarnessEvent[] = [];
  const helpers = claudeHelpers((e) => events.push(e));
  helpers.read(started("t1", { run_id: "r1" }));
  helpers.read({ type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "paused" }, ...base } as unknown as SDKMessage);
  helpers.read(started("t1", { run_id: "r2" }));
  expect(events.filter((e) => e.type === "helper").map((e) => [e.helperId, e.status])).toEqual([
    ["t1/r1", "running"],
    ["t1/r1", "stopped"],
    ["t1/r2", "running"],
  ]);
});

test("a helper's task is known while it runs, as its current run, and never for another task", () => {
  const helpers = claudeHelpers(() => undefined);
  helpers.read(started("t1", { run_id: "r1" }));
  helpers.read(started("sh", { task_type: "local_bash" }));
  expect(helpers.taskOf("t1/r1")).toBe("t1");
  expect(helpers.taskOf("sh")).toBeUndefined();
  helpers.read({ ...(notification("t1", "completed") as object), run_id: "r1" } as unknown as SDKMessage);
  expect(helpers.taskOf("t1/r1")).toBeUndefined();
  helpers.read(started("t1", { run_id: "r2" }));
  expect(helpers.taskOf("t1/r1")).toBeUndefined();
  expect(helpers.taskOf("t1/r2")).toBe("t1");
});

test(`${MAX_WORKING_HELPERS} helpers work at once at most, those let through counted until they start; helpers two deep start none`, () => {
  const helpers = claudeHelpers(() => {});
  // Let through before any starts: each counts at once, and the same call asked again is the same one.
  for (let i = 0; i < MAX_WORKING_HELPERS; i++) expect(helpers.refusal(undefined, `call-t${i}`)).toBeUndefined();
  expect(helpers.refusal(undefined, "call-t0")).toBeUndefined();
  expect(helpers.refusal(undefined, "call-more")).toBe(HELPERS_BUSY);
  for (let i = 0; i < MAX_WORKING_HELPERS; i++) helpers.read(started(`t${i}`, { spawn_depth: 1 }));
  expect(helpers.refusal("t0", "call-more")).toBe(HELPERS_BUSY);
  // A paused one still counts: the CLI may resume it by itself.
  helpers.read({ type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "paused" }, ...base } as unknown as SDKMessage);
  expect(helpers.refusal(undefined, "call-more")).toBe(HELPERS_BUSY);
  // Two end: two may start again, one of them from a helper.
  helpers.read(notification("t0", "completed"));
  helpers.read(notification("t1", "killed"));
  expect(helpers.refusal("t2", "call-deep")).toBeUndefined();
  helpers.read(started("deep", { tool_use_id: "call-deep", parent_task_id: "t2" }));
  // Two deep, its depth told or worked out from its parent's: no helper of its own.
  expect(helpers.refusal("deep", "call-deeper")).toBe(HELPERS_TOO_DEEP);
  expect(helpers.refusal(undefined, "call-last")).toBeUndefined();
  expect(helpers.refusal(undefined, "call-over")).toBe(HELPERS_BUSY);
  // A call that ended without starting one lets go of it, and the turn's end of all those left.
  helpers.read({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-last", content: "Denied." }] },
    parent_tool_use_id: null,
    ...base,
  } as unknown as SDKMessage);
  expect(helpers.refusal(undefined, "call-over")).toBeUndefined();
  expect(helpers.refusal(undefined, "call-other")).toBe(HELPERS_BUSY);
  helpers.read({ type: "result", subtype: "success", ...base } as unknown as SDKMessage);
  expect(helpers.refusal(undefined, "call-over")).toBeUndefined();
});

test("a helper's call let through outlives the turn's end, starts one level down with no ancestry told, and lets go when the helper ends", () => {
  const helpers = claudeHelpers(() => {});
  helpers.read(started("t0", { spawn_depth: 1, run_id: "r1" }));
  for (let i = 1; i < MAX_WORKING_HELPERS - 1; i++) helpers.read(started(`t${i}`, { spawn_depth: 1 }));
  expect(helpers.refusal("t1", "call-child")).toBeUndefined();
  helpers.read({ type: "result", subtype: "success", ...base } as unknown as SDKMessage);
  expect(helpers.refusal(undefined, "call-more")).toBe(HELPERS_BUSY);
  // Its start says neither depth nor parent: its call's depth holds, so it starts none.
  helpers.read(started("child", { tool_use_id: "call-child" }));
  expect(helpers.refusal("child", "call-deeper")).toBe(HELPERS_TOO_DEEP);
  // Resumed, a task keeps its depth.
  helpers.read(started("child", { run_id: "r2" }));
  expect(helpers.refusal("child", "call-deeper")).toBe(HELPERS_TOO_DEEP);
  helpers.read(notification("child", "completed"));
  // A helper that ends lets go of its calls still waiting.
  expect(helpers.refusal("t2", "call-waiting")).toBeUndefined();
  expect(helpers.refusal(undefined, "call-more")).toBe(HELPERS_BUSY);
  helpers.read(notification("t2", "completed"));
  expect(helpers.refusal(undefined, "call-more")).toBeUndefined();
});
