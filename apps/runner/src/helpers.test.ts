import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { claudeHelpers } from "./helpers.ts";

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

test("a stop, a failure and a kill end a helper; a shell command and an ambient task are no helpers", () => {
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

test("a workflow is a helper with its agents under it: each told once with its name and prompt, then its counts, its end and its result; those left end with it", () => {
  const agent = (agentId: string, state: string, extra: object = {}) => ({
    type: "workflow_agent",
    agentId,
    label: `Do ${agentId}`,
    state,
    promptPreview: `Please ${agentId}`,
    ...extra,
  });
  const wfProgress = (agents: object[], taskId = "wf") =>
    ({
      type: "system",
      subtype: "task_progress",
      task_id: taskId,
      description: "",
      usage: { total_tokens: 1, tool_uses: 1, duration_ms: 10 },
      workflow_progress: agents,
      ...base,
    }) as unknown as SDKMessage;
  const helpers = claudeHelpers(() => {});
  const events: HarnessEvent[] = [];
  const tracked = claudeHelpers((e) => events.push(e));
  for (const m of [
    started("wf", { task_type: "local_workflow", workflow_name: "review", description: "Review it", prompt: "export const meta = {}" }),
    wfProgress([agent("a1", "running"), agent("a2", "queued")]),
    wfProgress([agent("a1", "running", { toolCalls: 2, durationMs: 500 }), agent("a2", "running")]),
    wfProgress([agent("a1", "done", { toolCalls: 3, durationMs: 900, resultPreview: "found it" }), agent("a2", "running")]),
    // Told again once ended: nothing more.
    wfProgress([agent("a1", "done", { toolCalls: 3, durationMs: 900, resultPreview: "found it" }), { state: "running" }]),
    notification("wf", "completed"),
  ])
    tracked.read(m);
  expect(events).toEqual([
    { type: "helper", helperId: "wf", status: "running", description: "review", prompt: "export const meta = {}" },
    { type: "helper", helperId: "wf", status: "running", toolCalls: 1, durationMs: 10 },
    { type: "helper", helperId: "wf/a1", status: "running", parentId: "wf", description: "Do a1", prompt: "Please a1" },
    { type: "helper", helperId: "wf/a2", status: "running", parentId: "wf", description: "Do a2", prompt: "Please a2" },
    { type: "helper", helperId: "wf/a1", status: "running", parentId: "wf", toolCalls: 2, durationMs: 500 },
    { type: "helper", helperId: "wf/a1", status: "completed", parentId: "wf", toolCalls: 3, durationMs: 900 },
    { type: "helper-text", helperId: "wf/a1", text: "found it" },
    { type: "helper", helperId: "wf/a2", status: "stopped", parentId: "wf" },
    { type: "helper", helperId: "wf", status: "completed", toolCalls: 1, durationMs: 10 },
  ]);
  // Stopping the workflow stops its task; one of its agents can't be stopped alone.
  expect(tracked.taskOf("wf")).toBeUndefined();
  helpers.read(started("wf2", { task_type: "local_workflow" }));
  helpers.read(wfProgress([agent("a1", "running")], "wf2"));
  expect(helpers.taskOf("wf2")).toBe("wf2");
  expect(helpers.taskOf("wf2/a1")).toBeUndefined();
});
