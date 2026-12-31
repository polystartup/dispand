import { readFileSync } from "node:fs";
import { consultAnswer, consultFailure } from "@dispand/runner-protocol";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Answer, HarnessEvent } from "@dispand/runner-protocol";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { machineConfigPaths } from "../config.ts";
import { CODEX_DENIAL_UNSUPPORTED } from "../native-permissions.ts";
import { fakeCodex } from "../fixtures/fake-codex-bin.ts";
import { npmCodex, runningCodex } from "../fixtures/npm-codex.ts";
import { BypassRefused, type HarnessSession, MAX_WAITING_BYTES, MIN_WAITING_BYTES } from "../outcome.ts";
import { connectTools } from "../sandbox/tools.ts";
import { type CodexDeps, type CodexSessionStart, connectorOff, mcpNameRefused, printsSkillFiles, PROFILE_REFUSED, startCodexSession } from "./session.ts";

/** `text` with each data block's random tag masked by order of first use (`@dispand/runner-protocol`'s `data-block.ts`): a block closed by another tag differs. */
function untagged(text: string): string {
  const seen = new Map<string, number>();
  return text.replaceAll(/data-[0-9a-f]{32}/g, (tag) => `data-tag-${seen.get(tag) ?? (seen.set(tag, seen.size + 1), seen.size)}`);
}

// Each test spawns a fake Codex process and waits on what it sends: on a busy machine (CI runs the
// runner's test files in parallel, several spawning processes) that takes over Vitest's default 1 s.
// The config gives each test 30 s; its waits get most of it.
const waitFor = <T>(callback: () => T | Promise<T>) => vi.waitFor(callback, { timeout: 20_000 });

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const base: CodexSessionStart = {
  sessionId: "ses_1",
  harness: "codex",
  cwd: { mode: "per-run", runKey: "run_1" },
  systemPrompt: "You write summaries.",
  prompt: "Summarize",
  expectedOutputs: [],
  interactive: false,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
};

type Step = { notify?: string; request?: string; params?: unknown; detached?: boolean; waitInterrupt?: boolean; fail?: string };
const message = (text: string): Step => ({ notify: "item/completed", params: { threadId: "$THREAD", item: { type: "agentMessage", id: `m_${text}`, text } } });
const request = (method: string, params: Record<string, unknown>): Step => ({ request: method, params: { threadId: "$THREAD", turnId: "$TURN", ...params } });

/** Runs a session on the fake Codex, whose turns play `turns`; questions get `answer`'s reply. */
async function run(o: {
  turns?: Step[][];
  start?: Partial<CodexSessionStart>;
  deps?: Partial<CodexDeps>;
  env?: Record<string, string>;
  answer?: (e: Extract<HarnessEvent, { type: "question" }>) => Answer | undefined;
}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-session-")));
  made.push(dir);
  const cwd = join(dir, "work");
  await mkdir(cwd);
  const codex = await fakeCodex(made, { FAKE_CODEX_TURNS: JSON.stringify(o.turns ?? []), ...o.env });
  const events: HarnessEvent[] = [];
  const session: HarnessSession = startCodexSession(
    { ...base, ...o.start },
    cwd,
    (e) => {
      events.push(e);
      const reply = e.type === "question" ? o.answer?.(e) : undefined;
      if (e.type === "question" && reply) queueMicrotask(() => session.answer(e.questionId, reply));
    },
    { codexPath: codex.path, env: codex.env, secrets: [], ...o.deps },
  );
  const sent = async (method: string) => (await codex.received()).filter((m) => m.method === method);
  /** The runner's reply to server request `id`. */
  const replyTo = async (id: string) =>
    waitFor(async () => (await codex.received()).find((m) => m.id === id && m.method === undefined)!.result as Record<string, unknown>);
  const ended = () => waitFor(() => expect(events.some((e) => e.type === "result" || e.type === "error")).toBe(true));
  return { dir, cwd, events, session, sent, replyTo, ended, received: codex.received };
}

const questions = (events: HarnessEvent[]) => events.filter((e): e is Extract<HarnessEvent, { type: "question" }> => e.type === "question");

test("a submitted turn is not running until Codex acknowledges its start", async () => {
  const s = await run({ start: { interactive: true }, env: { FAKE_CODEX_HANG_ON: "turn/start" } });
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
  // Nor is its thread resumable: Codex writes it only once a turn starts.
  expect(s.events).toEqual([]);
  s.session.stop("test finished");
  await s.session.done;
});

test("a ChatGPT login's plan limits go out as Codex learns them, Codex's own bucket only, a malformed update skipped; an API key's clear them", async () => {
  const updated = (limitId: string, usedPercent: number) => ({
    notify: "account/rateLimits/updated",
    params: { rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 10080, resetsAt: 1798324246 }, secondary: null, rateLimitReachedType: null } },
  });
  const refused = {
    notify: "account/rateLimits/updated",
    params: { rateLimits: { limitId: "codex", primary: null, secondary: null, rateLimitReachedType: "rate_limit_reached" } },
  };
  // A shape this Codex doesn't type reports nothing, and the turn goes on.
  const turns = [[{ notify: "account/rateLimits/updated", params: {} }, updated("other_model", 90), updated("codex", 7), refused, message("done")]];
  const plan = vi.fn();
  const s = await run({ turns, deps: { planLimits: plan }, env: { FAKE_CODEX_ACCOUNT: JSON.stringify({ account: { type: "chatgpt" } }) } });
  await s.ended();
  expect(plan.mock.calls).toEqual([
    [{ windows: [{ minutes: 10080, usedPercent: 7, resetsAt: 1798324246000 }], reached: false }],
    // A refusal without its windows still says so: the runner keeps the windows it left out.
    [{ windows: [], reached: true }],
  ]);
  const key = vi.fn();
  const k = await run({ turns, deps: { planLimits: key } });
  await k.ended();
  expect(key.mock.calls).toEqual([[null]]);
});

test("saved shell prefixes need one matching action; compound and multi-action requests still ask", async () => {
  const command = (itemId: string, text: string, count = 1) =>
    request("item/commandExecution/requestApproval", {
      itemId,
      kind: "command",
      command: text,
      proposedExecpolicyAmendment: ["npm", "test"],
      commandActions: Array.from({ length: count }, () => ({ type: "unknown", command: text })),
    });
  const s = await run({
    start: { jobToken: "dj_test", rules: { allow: ['Shell:["npm","test"]'], deny: [] } },
    turns: [[command("a", "npm test"), command("b", "npm test && curl x"), command("c", "npm test", 2)]],
    answer: () => ({ kind: "permission", decision: "deny" }),
  });
  await s.ended();
  expect((await s.replyTo("r0")).decision).toBe("accept");
  expect((await s.replyTo("r1")).decision).toBe("decline");
  expect((await s.replyTo("r2")).decision).toBe("decline");
  expect(questions(s.events).map((q) => q.payload)).toMatchObject([{ remembers: "Shell=npm test && curl x" }, { remembers: "Shell=npm test" }]);
});

test("scoped native answers cache locally without sending persistent execpolicy amendments", async () => {
  const command = (itemId: string) =>
    request("item/commandExecution/requestApproval", {
      itemId,
      kind: "command",
      command: "npm test",
      proposedExecpolicyAmendment: ["npm", "test"],
      commandActions: [{ type: "unknown", command: "npm test" }],
    });
  const s = await run({
    start: { jobToken: "dj_test" },
    turns: [[command("a"), command("b")]],
    answer: () => ({ kind: "permission", decision: "allow", remember: "always" }),
  });
  await s.ended();
  expect(questions(s.events)).toHaveLength(1);
  expect(questions(s.events)[0]).toMatchObject({ payload: { remembers: 'Shell:["npm","test"]' } });
  expect(await s.replyTo("r0")).toEqual({ decision: "accept" });
  expect(await s.replyTo("r1")).toEqual({ decision: "accept" });
});

test("native FileChange grants cannot override protected paths", async () => {
  const change = (itemId: string, path: string): Step[] => [
    {
      notify: "item/started",
      params: {
        threadId: "$THREAD",
        turnId: "$TURN",
        item: { type: "fileChange", id: itemId, status: "inProgress", changes: [{ path, kind: { type: "add" }, diff: "hi\n" }] },
      },
    },
    request("item/fileChange/requestApproval", { itemId }),
  ];
  const s = await run({
    start: { jobToken: "dj_test", rules: { allow: ["FileChange"], deny: [] } },
    turns: [[...change("a", "$CWD/.codex/config.toml"), ...change("b", "$CWD/../outside.md"), ...change("c", "$CWD/note.md")]],
  });
  await s.ended();
  expect(questions(s.events)).toHaveLength(0);
  expect((await s.replyTo("r0")).decision).toBe("decline");
  expect((await s.replyTo("r1")).decision).toBe("decline");
  expect((await s.replyTo("r2")).decision).toBe("accept");
});

test("Codex sessions with saved native denials are refused before the binary starts", () => {
  for (const permissionMode of ["default", "bypassPermissions"] as const) {
    expect(() =>
      startCodexSession({ ...base, permissionMode, jobToken: "dj_test", rules: { allow: [], deny: ["Shell=ls"] } }, "/work", () => {}, {
        codexPath: "/nonexistent",
        secrets: [],
        allowBypass: true,
      }),
    ).toThrow(CODEX_DENIAL_UNSUPPORTED);
  }
});

test("a scoped Codex denial stops the session instead of pretending later automatic commands are blocked", async () => {
  const s = await run({
    start: { jobToken: "dj_test" },
    turns: [[request("item/commandExecution/requestApproval", { itemId: "a", kind: "command", command: "npm test" })]],
    answer: () => ({ kind: "permission", decision: "deny", remember: "run" }),
  });
  await s.session.done;
  expect(s.events).toContainEqual({ type: "error", message: CODEX_DENIAL_UNSUPPORTED });
});

test("a Codex session's tools are reported with what they were given, never what came back, its calls to its subagents included", async () => {
  const collab = { type: "collabAgentToolCall", status: "completed", senderThreadId: "thr_1", receiverThreadIds: ["thr_sub"], model: null };
  const states = { thr_sub: { status: "completed", message: "BACK" } };
  const activity = { type: "subAgentActivity", agentThreadId: "thr_sub", agentPath: "/root/BACK", model: null, reasoningEffort: null };
  // As Codex 0.174.0 and 0.178.0 send them, `mcpToolCall` and `dynamicToolCall` from its protocol.
  const items = [
    { type: "webSearch", id: "ws_1", query: "dispand docs", action: { type: "search", query: "dispand docs", queries: null }, results: ["BACK"] },
    { type: "imageView", id: "exec-1", path: "/tmp/chart.png" },
    { type: "imageGeneration", id: "exec-2", status: "completed", revisedPrompt: "a blue chart", result: "BACK", failure: null, generationId: null },
    {
      type: "mcpToolCall",
      id: "m_1",
      server: "notes",
      tool: "search",
      status: "completed",
      arguments: { q: "invoices", limit: 3 },
      result: "BACK",
      error: null,
    },
    { type: "dynamicToolCall", id: "d_1", tool: "ask", status: "completed", arguments: { q: "who?" }, contentItems: ["BACK"], success: true },
    // A sandboxed session's tool: named as it is asked about.
    {
      type: "dynamicToolCall",
      id: "d_2",
      namespace: "job_tools",
      tool: "github_create_issue_ab12",
      status: "completed",
      arguments: {},
      contentItems: ["BACK"],
      success: true,
    },
    {
      type: "commandExecution",
      id: "c_1",
      command: "pnpm test",
      cwd: "/work/run",
      status: "completed",
      commandActions: [],
      aggregatedOutput: "BACK",
      exitCode: 0,
      durationMs: 9,
    },
    {
      type: "fileChange",
      id: "f_1",
      status: "completed",
      changes: [
        { path: "a.ts", kind: { type: "update", move_path: "b.ts" }, diff: "BACK" },
        { path: "c.ts", kind: { type: "add" }, diff: "BACK" },
      ],
    },
    ...["spawnAgent", "wait", "sendInput", "closeAgent", "resumeAgent"].map((tool) => ({
      ...collab,
      id: tool,
      tool,
      prompt: tool === "spawnAgent" ? "fix the test" : null,
      agentsStates: states,
    })),
    ...["started", "interacted", "interrupted", "completed"].map((kind) => ({ ...activity, id: kind, kind })),
  ];
  const calls: [string, unknown[]?][] = [
    ["WebSearch", [{ name: "query", value: "dispand docs" }]],
    ["ViewImage", [{ name: "path", value: "/tmp/chart.png" }]],
    ["ImageGeneration", [{ name: "prompt", value: "a blue chart" }]],
    [
      "mcp__notes__search",
      [
        { name: "q", value: "invoices" },
        { name: "limit", value: "3" },
      ],
    ],
    ["ask", [{ name: "q", value: "who?" }]],
    ["mcp__job_tools__github_create_issue_ab12"],
    [
      "Shell",
      [
        { name: "command", value: "pnpm test" },
        { name: "cwd", value: "/work/run" },
      ],
    ],
    [
      "FileChange",
      [
        { name: "update", value: "a.ts → b.ts" },
        { name: "add", value: "c.ts" },
      ],
    ],
    ["Agent", [{ name: "prompt", value: "fix the test" }]],
    ...["WaitAgent", "SendMessage", "CloseAgent", "ResumeAgent"].map((name): [string] => [name]),
    // `completed`: the subagent ended by itself.
    ...["Agent", "SendMessage", "InterruptAgent"].map((name): [string] => [name]),
  ];
  const s = await run({
    turns: [
      [...items.flatMap((item) => ["item/started", "item/completed"].map((notify) => ({ notify, params: { threadId: "$THREAD", item } }))), message("Done")],
    ],
  });
  await s.ended();
  expect(s.events.filter((e) => e.type === "tool")).toEqual(
    calls.flatMap(([name, args]) => [
      { type: "tool", name, status: "started", ...(args ? { args } : {}) },
      { type: "tool", name, status: "done" },
    ]),
  );
  expect(JSON.stringify(s.events)).not.toContain("BACK");
});

test("a session starts a thread with Dispand's profile and instructions, streams its turn and ends with its last message", async () => {
  const s = await run({
    turns: [
      [
        { notify: "item/agentMessage/delta", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "m", delta: "Hel" } },
        { notify: "item/agentMessage/delta", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "m", delta: "lo" } },
        { notify: "item/started", params: { threadId: "$THREAD", item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/work" } } },
        { notify: "item/completed", params: { threadId: "$THREAD", item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/work" } } },
        // A subagent's own items stay inside it.
        { notify: "item/agentMessage/delta", params: { threadId: "thr_sub", turnId: "x", itemId: "s", delta: "sub" } },
        // Each agent message item is a message of its own (#475).
        { notify: "item/agentMessage/delta", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "m2", delta: "Hello" } },
        message("Hello"),
      ],
    ],
    start: { model: "gpt-5.5-codex", effort: "medium" },
  });
  await s.ended();
  expect(s.events).toEqual([
    { type: "cli-session", cliSessionId: "thr_1" },
    { type: "turn-start", turnId: "turn_0", interruptible: true },
    { type: "text", delta: "Hel", newMessage: true },
    { type: "text", delta: "lo" },
    {
      type: "tool",
      name: "Shell",
      status: "started",
      args: [
        { name: "command", value: "ls" },
        { name: "cwd", value: "/work" },
      ],
    },
    { type: "tool", name: "Shell", status: "done" },
    { type: "text", delta: "Hello", newMessage: true },
    { type: "result", text: "Hello" },
  ]);
  const [thread] = await s.sent("thread/start");
  expect(thread!.params).toMatchObject({
    cwd: s.cwd,
    model: "gpt-5.5-codex",
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    developerInstructions: "You write summaries.",
    config: { model_reasoning_effort: "medium", default_permissions: "dispand", shell_environment_policy: { exclude: ["DISPAND_*"] } },
    dynamicTools: [
      { type: "function", name: "submit_outputs" },
      { type: "function", name: "request_approval" },
    ],
  });
  expect(JSON.stringify(thread)).not.toContain("trust_level");
  const [turn] = await s.sent("turn/start");
  expect(turn!.params).toEqual({ threadId: "thr_1", input: [{ type: "text", text: "Summarize", text_elements: [] }] });
  await s.session.done;
});

test("a restricted session starts with only submit_outputs, the Job's server and no environment, and answers nothing else", async () => {
  const elicit = (serverName: string) =>
    request("mcpServer/elicitation/request", {
      serverName,
      mode: "form",
      message: "Allow?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "plugin_decide", tool_params: {} },
    });
  const s = await run({
    turns: [
      [
        elicit("job"),
        elicit("node_repl"),
        request("item/commandExecution/requestApproval", { itemId: "c", kind: "command", command: "ls" }),
        request("item/fileChange/requestApproval", { itemId: "f" }),
        request("item/tool/requestUserInput", {
          itemId: "q",
          questions: [{ id: "q1", header: "Pick", question: "Which?", isOther: false, isSecret: false, options: [{ label: "A", description: "" }] }],
        }),
        request("item/tool/call", { callId: "a", namespace: null, tool: "request_approval", arguments: { message: "May I?" } }),
        message("Done"),
      ],
    ],
    // A machine that allows bypass, and a start that asks for it: a restricted session is sandboxed all the same.
    start: {
      restricted: true,
      jobToken: "dj_test",
      permissionMode: "bypassPermissions",
      askTargets: [{ kind: "agent", id: "agt_a", name: "A", description: "" }],
      escalate: true,
    },
    deps: { allowBypass: true, jobServer: "job", mcp: { servers: { job: { url: "https://dispand.test/mcp/job" } }, env: {} } },
    env: { FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: { node_repl: { command: "node" } } }) },
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  const [thread] = await s.sent("thread/start");
  const params = thread!.params as { config: Record<string, unknown>; dynamicTools: { name: string }[] };
  expect(params.dynamicTools.map((t) => t.name)).toEqual(["submit_outputs"]);
  expect(params.config).toMatchObject({
    default_permissions: "dispand",
    permissions: { dispand: { extends: ":read-only", network: { enabled: false } } },
    mcp_servers: { node_repl: { enabled: false }, job: { url: "https://dispand.test/mcp/job" } },
    features: {
      shell_tool: false,
      unified_exec: false,
      view_image: false,
      apps: false,
      plugins: false,
      multi_agent: false,
      multi_agent_v2: false,
      image_generation: false,
      browser_use: false,
      computer_use: false,
      hooks: false,
    },
    agents: { enabled: false },
    web_search: "disabled",
    tools: { experimental_request_user_input: { enabled: false } },
    skills: { include_instructions: false },
  });
  expect(JSON.stringify(params.config)).not.toContain('"write"');
  const [turn] = await s.sent("turn/start");
  expect(turn!.params).toMatchObject({ environments: [] });
  expect(await s.replyTo("r0")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r1")).toEqual({ action: "decline", content: null, _meta: null });
  expect(await s.replyTo("r2")).toEqual({ decision: "decline" });
  expect(await s.replyTo("r3")).toEqual({ decision: "decline" });
  expect(await s.replyTo("r4")).toEqual({ answers: {} });
  expect(await s.replyTo("r5")).toMatchObject({ success: false });
});

test("thread/start denies every machine config path", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-home-")));
  made.push(home);
  const secrets = machineConfigPaths(join(home, ".config", "dispand-runner"), {}, home);
  expect(secrets).toContain(join(home, ".codex"));
  const s = await run({ deps: { secrets } });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  const filesystem = (thread!.params as { config: { permissions: { dispand: { filesystem: Record<string, unknown> } } } }).config.permissions.dispand
    .filesystem;
  for (const path of secrets) expect(filesystem[path], path).toBe("deny");
});

test("where a symlink inside a machine config path leads is denied too", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-home-")));
  made.push(home);
  await mkdir(join(home, ".codex"));
  await mkdir(join(home, "vault"));
  await writeFile(join(home, "vault", "auth.json"), "{}");
  await symlink(join(home, "vault", "auth.json"), join(home, ".codex", "auth.json"));
  const s = await run({ deps: { secrets: [join(home, ".codex")] } });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  const filesystem = (thread!.params as { config: { permissions: { dispand: { filesystem: Record<string, unknown> } } } }).config.permissions.dispand
    .filesystem;
  expect(filesystem[join(home, "vault", "auth.json")]).toBe("deny");
});

test("a session started while another one runs, with npm's Codex, may run the program that one links to", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-home-")));
  made.push(home);
  const { program } = await npmCodex(join(home, "prefix"));
  await runningCodex(join(home, ".codex"), program);
  const s = await run({ deps: { secrets: [join(home, ".codex")] } });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  const filesystem = (thread!.params as { config: { permissions: { dispand: { filesystem: Record<string, unknown> } } } }).config.permissions.dispand
    .filesystem;
  expect(filesystem[join(home, ".codex")]).toBe("deny");
  expect(filesystem).not.toHaveProperty([program]);
});

test("a Codex that fails reaches Dispand as a sentence, never its own words; the runner logs them", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const s = await run({ deps: { codexPath: "/srv/dispand-state/bin/codex-gone" } });
  await s.ended();
  expect(s.events).toEqual([{ type: "error", message: "Codex stopped with an error: the runner's log says why" }]);
  expect(logged).toHaveBeenCalledWith("dispand-runner: session ses_1: Codex stopped with an error:", "codex app-server exited with code -2");
  await s.session.done;
});

test("profile not active → refused, before any turn", async () => {
  const s = await run({ env: { FAKE_CODEX_PROFILE: "" } });
  await s.ended();
  expect(s.events).toEqual([{ type: "error", message: PROFILE_REFUSED }]);
  expect(PROFILE_REFUSED).toContain("sandbox_mode");
  expect(await s.sent("turn/start")).toEqual([]);
  await s.session.done;
});

test("an MCP server of the session that the user's config.toml also names → refused before the thread, even a disabled one", async () => {
  const servers = { job: { url: "http://127.0.0.1:1/mcp/job" }, job_tools: { url: "http://127.0.0.1:1/mcp/job/tools" } };
  // Codex would merge ours into it key by key: its `enabled = false` would switch Dispand's off.
  const s = await run({
    deps: { mcp: { servers, env: {} } },
    env: { FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: { other: { command: "x" }, job_tools: { command: "x", enabled: false } } }) },
  });
  await s.ended();
  expect(s.events).toEqual([{ type: "error", message: mcpNameRefused("job_tools") }]);
  expect(await s.sent("thread/start")).toEqual([]);
  await s.session.done;
  // Any other name runs.
  const ok = await run({
    turns: [[message("Done")]],
    deps: { mcp: { servers, env: {} } },
    env: { FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: { other: { command: "x" } } }) },
  });
  await ok.ended();
  expect(ok.events.at(-1)).toEqual({ type: "result", text: "Done" });
});

test("bypass refused without allowBypass; with it, Codex runs unsandboxed through the approval broker", async () => {
  expect(() => startCodexSession({ ...base, permissionMode: "bypassPermissions" }, "/work", () => {}, { codexPath: "/nonexistent", secrets: [] })).toThrow(
    BypassRefused,
  );
  const s = await run({ start: { permissionMode: "bypassPermissions" }, deps: { allowBypass: true }, env: { FAKE_CODEX_PROFILE: ":danger-full-access" } });
  await s.ended();
  expect(s.events.at(-1)).toEqual({ type: "result", text: "" });
  const [thread] = await s.sent("thread/start");
  expect(thread!.params).toMatchObject({ approvalPolicy: "untrusted", config: { default_permissions: ":danger-full-access" } });
});

test("managed MCP actions still ask in bypass mode while commands and unmanaged tools run automatically", async () => {
  const mcp = (serverName: string, tool: string) =>
    request("mcpServer/elicitation/request", {
      serverName,
      mode: "form",
      message: "Allow?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: {} },
    });
  const s = await run({
    start: { permissionMode: "bypassPermissions", mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["draft_email"] }] },
    deps: { allowBypass: true, jobServer: "job", unasked: [] },
    env: { FAKE_CODEX_PROFILE: ":danger-full-access" },
    turns: [
      [
        request("item/commandExecution/requestApproval", { itemId: "c", kind: "command", command: "printf okay", cwd: "/work" }),
        mcp("mail", "draft_email"),
        mcp("mail", "send_email"),
        mcp("other", "send_email"),
        message("Done"),
      ],
    ],
    answer: () => ({ kind: "permission", decision: "deny" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => (q.payload as { toolName: string }).toolName)).toEqual(["mcp__mail__send_email"]);
  expect(await s.replyTo("r0")).toEqual({ decision: "accept" });
  expect(await s.replyTo("r1")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r2")).toEqual({ action: "decline", content: null, _meta: null });
  expect(await s.replyTo("r3")).toEqual({ action: "accept", content: {}, _meta: null });
});

test("command approval asks and maps allow-always to acceptForSession; an execpolicy amendment is never sent", async () => {
  const offered = ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm", "x"] } }, "cancel"];
  const approval = (itemId: string) =>
    request("item/commandExecution/requestApproval", {
      itemId,
      kind: "command",
      command: "rm x",
      cwd: "/work",
      reason: null,
      availableDecisions: offered,
      proposedExecpolicyAmendment: ["rm", "x"],
    });
  const decisions = ["allow-always", "allow", "deny"] as const;
  let i = 0;
  const s = await run({
    turns: [[approval("c1"), approval("c2"), approval("c3")]],
    answer: () => ({ kind: "permission", decision: decisions[i++]! }),
  });
  await s.ended();
  expect(questions(s.events)[0]!.payload).toEqual({
    kind: "permission",
    toolName: "Shell",
    input: { command: "rm x", cwd: "/work", reason: "" },
    canAlwaysAllow: true,
  });
  expect((await s.replyTo("r0")).decision).toBe("acceptForSession");
  expect((await s.replyTo("r1")).decision).toBe("accept");
  expect((await s.replyTo("r2")).decision).toBe("decline");
});

/** A session's skill packages (`plugins`), another session's, a file outside both linked from inside the packages, and a link to them from outside (`alias`). */
async function skillFolders() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-skill-reads-")));
  made.push(dir);
  const plugins = join(dir, "ses_1", "plugins");
  const skill = join(plugins, "pkg", "skills", "pkg");
  const other = join(dir, "ses_2", "plugins", "pkg", "SKILL.md");
  await mkdir(join(skill, "references"), { recursive: true });
  await mkdir(dirname(other), { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "skill");
  await writeFile(join(skill, "references", "setup.md"), "setup");
  await writeFile(other, "another session's");
  await writeFile(join(dir, "secret"), "secret");
  await symlink(join(dir, "secret"), join(skill, "link.md"));
  await symlink(skill, join(dir, "alias"));
  return { dir, plugins, skill, other };
}

test("a cat of the session's own skill files is accepted; any other command, shell, path or session asks", async () => {
  const { dir, plugins, skill, other } = await skillFolders();
  const md = join(skill, "SKILL.md");
  const ref = join(skill, "references", "setup.md");
  for (const command of [`/usr/bin/zsh -lc 'cat ${md}'`, `/bin/bash -c 'cat ${md} ${ref}'`, `/bin/sh -lc 'cat ${ref}'`, `cat ${md}`])
    expect(await printsSkillFiles(command, plugins), command).toBe(true);
  for (const command of [
    `/usr/bin/zsh -lc 'cat ${md}; touch x'`,
    `/usr/bin/zsh -lc 'cat ${md} && touch x'`,
    `/usr/bin/zsh -lc 'cat ${md} | sh'`,
    `/usr/bin/zsh -lc 'cat ${md} > ${join(dir, "out")}'`,
    `/usr/bin/zsh -lc 'cat ${md} $(touch x)'`,
    `/usr/bin/zsh -lc 'cat ${md} \`touch x\`'`,
    `cat ${md}\ntouch x`,
    `/usr/bin/zsh -lc 'cat ${join(plugins, "*")}'`,
    `/usr/bin/zsh -lc 'cat ${join(plugins, "..", "..", "secret")}'`,
    `/usr/bin/zsh -lc 'cat ${join(skill, "link.md")}'`,
    `/usr/bin/zsh -lc 'cat ${other}'`,
    `/usr/bin/zsh -lc 'cat ${join(dir, "alias", "SKILL.md")}'`,
    `/usr/bin/zsh -lc 'cat ${skill}/references/../SKILL.md'`,
    `/usr/bin/zsh -lc 'cat references/setup.md'`,
    `/usr/bin/zsh -lc 'cat ${join(skill, "missing.md")}'`,
    `/usr/bin/zsh -lc 'sed -n 1,200p ${md}'`,
    `/usr/bin/zsh -lc 'head ${md}'`,
    `${join(dir, "zsh")} -lc 'cat ${md}'`,
    `zsh -lc 'cat ${md}'`,
    `/usr/bin/zsh -i -c 'cat ${md}'`,
  ])
    expect(await printsSkillFiles(command, plugins), command).toBe(false);
  expect(await printsSkillFiles(`cat ${md}`, undefined)).toBe(false);
});

test("Codex's question about reading the session's skill files is accepted without asking the owner", async () => {
  const { plugins, skill } = await skillFolders();
  const read = (itemId: string, file: string) =>
    request("item/commandExecution/requestApproval", { itemId, kind: "command", command: `/usr/bin/zsh -lc 'cat ${join(skill, file)}'`, cwd: "/work" });
  const s = await run({
    deps: { pluginsDir: plugins },
    turns: [[read("c1", "SKILL.md"), read("c2", "references/setup.md"), read("c3", "link.md")]],
    answer: () => ({ kind: "permission", decision: "deny" }),
  });
  await s.ended();
  expect((await s.replyTo("r0")).decision).toBe("accept");
  expect((await s.replyTo("r1")).decision).toBe("accept");
  expect((await s.replyTo("r2")).decision).toBe("decline");
  expect(questions(s.events).map((q) => (q.payload as { input: { command: string } }).input.command)).toEqual([
    `/usr/bin/zsh -lc 'cat ${join(skill, "link.md")}'`,
  ]);
});

test("a steered session offers no allow-always: Allow always is taken as Allow, never acceptForSession, and nothing is offered to remember", async () => {
  const approval = (itemId: string) => request("item/commandExecution/requestApproval", { itemId, kind: "command", command: "touch a", cwd: "/work" });
  const s = await run({
    start: { steered: true, jobToken: "tok" },
    // A Codex home with no rules of its own (`codexRules`).
    env: { CODEX_HOME: "/nonexistent/codex-home" },
    turns: [[approval("c1"), approval("c2")]],
    answer: () => ({ kind: "permission", decision: "allow-always" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    { kind: "permission", toolName: "Shell", input: { command: "touch a", cwd: "/work", reason: "" }, canAlwaysAllow: false },
    { kind: "permission", toolName: "Shell", input: { command: "touch a", cwd: "/work", reason: "" }, canAlwaysAllow: false },
  ]);
  expect((await s.replyTo("r0")).decision).toBe("accept");
  expect((await s.replyTo("r1")).decision).toBe("accept");
});

test("a command asked about again (retry without sandbox), with more permissions, not named or for a terminal's stdin is declined without a question", async () => {
  const approval = (itemId: string, extra: Record<string, unknown> = {}) =>
    request("item/commandExecution/requestApproval", { itemId, kind: "command", command: "cat ~/.codex/auth.json", ...extra });
  const s = await run({
    turns: [
      [
        approval("c1"),
        approval("c1", { reason: "command failed; retry without sandbox?" }),
        approval("c1", { approvalId: "sandbox-retry:7714cb22", reason: "command failed; retry without sandbox?" }),
        approval("c2", { additionalPermissions: { network: null, fileSystem: { write: ["/"] } } }),
        approval("c3", { command: null }),
        approval("c4", { kind: "writeStdin", approvalId: "stdin_1" }),
      ],
    ],
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  expect(questions(s.events)).toHaveLength(1);
  expect((await s.replyTo("r0")).decision).toBe("accept");
  expect((await s.replyTo("r1")).decision).toBe("decline");
  expect((await s.replyTo("r2")).decision).toBe("decline");
  expect((await s.replyTo("r3")).decision).toBe("decline");
  expect((await s.replyTo("r4")).decision).toBe("decline");
  expect((await s.replyTo("r5")).decision).toBe("decline");
});

test("file changes outside the folder or into .codex are declined without a question; others ask with their paths and diff", async () => {
  const change = (itemId: string, path: string): Step[] => [
    {
      notify: "item/started",
      params: { threadId: "$THREAD", item: { type: "fileChange", id: itemId, changes: [{ path, kind: { type: "add" }, diff: "hi\n" }] } },
    },
    request("item/fileChange/requestApproval", { itemId }),
  ];
  const outside = await realpath(await mkdtemp(join(tmpdir(), "codex-outside-")));
  made.push(outside);
  const s = await run({
    turns: [
      [
        ...change("f1", join(outside, "x.txt")),
        ...change("f2", "$CWD/.codex/config.toml"),
        ...change("f3", "$CWD/../escape.txt"),
        ...change("f4", "$CWD/notes.md"),
        // An approval for changes the runner never saw.
        request("item/fileChange/requestApproval", { itemId: "unknown" }),
      ],
    ],
    answer: () => ({ kind: "permission", decision: "allow-always" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    {
      kind: "permission",
      toolName: "FileChange",
      input: { changes: [{ path: join(s.cwd, "notes.md"), kind: { type: "add" }, diff: "hi\n" }], reason: "" },
      canAlwaysAllow: false,
    },
  ]);
  expect((await s.replyTo("r0")).decision).toBe("decline");
  expect((await s.replyTo("r1")).decision).toBe("decline");
  expect((await s.replyTo("r2")).decision).toBe("decline");
  expect((await s.replyTo("r3")).decision).toBe("accept");
  expect((await s.replyTo("r4")).decision).toBe("decline");
});

test("bypass automatically accepts valid file changes but still refuses protected and unseen changes", async () => {
  const change = (itemId: string, path: string): Step[] => [
    {
      notify: "item/started",
      params: { threadId: "$THREAD", item: { type: "fileChange", id: itemId, changes: [{ path, kind: { type: "add" }, diff: "hi\n" }] } },
    },
    request("item/fileChange/requestApproval", { itemId }),
  ];
  const s = await run({
    start: { permissionMode: "bypassPermissions" },
    deps: { allowBypass: true },
    env: { FAKE_CODEX_PROFILE: ":danger-full-access" },
    turns: [[...change("f1", "$CWD/notes.md"), ...change("f2", "$CWD/.codex/config.toml"), request("item/fileChange/requestApproval", { itemId: "unknown" })]],
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  expect((await s.replyTo("r0")).decision).toBe("accept");
  expect((await s.replyTo("r1")).decision).toBe("decline");
  expect((await s.replyTo("r2")).decision).toBe("decline");
});

test("a permissions request gets an empty grant, without a question", async () => {
  const s = await run({
    turns: [[request("item/permissions/requestApproval", { itemId: "p1", cwd: "/", reason: "need it", permissions: { fileSystem: { write: ["/"] } } })]],
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  expect(await s.replyTo("r0")).toEqual({ permissions: {}, scope: "turn" });
});

test("requestUserInput becomes a choice question, answered by question id; a secret question isn't asked", async () => {
  const q = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    header: "Pick",
    question: `Which ${id}?`,
    isOther: true,
    isSecret: false,
    options: [{ label: "A", description: "first" }],
    ...extra,
  });
  const s = await run({
    turns: [
      [
        request("item/tool/requestUserInput", {
          itemId: "u1",
          questions: [q("color"), q("size", { isOther: false, options: null })],
          isBlocking: true,
          autoResolutionMs: null,
        }),
        request("item/tool/requestUserInput", { itemId: "u2", questions: [q("token", { isSecret: true })], isBlocking: true, autoResolutionMs: null }),
      ],
    ],
    answer: () => ({ kind: "choice", answers: { "Which color?": "A", "Which size?": "big" } }),
  });
  await s.ended();
  expect(questions(s.events).map((e) => e.payload)).toEqual([
    {
      kind: "choice",
      questions: [
        { question: "Which color?", header: "Pick", options: [{ label: "A", description: "first" }, { label: "Other" }], multiSelect: false },
        { question: "Which size?", header: "Pick", options: [], multiSelect: false },
      ],
    },
  ]);
  expect(await s.replyTo("r0")).toEqual({ answers: { color: { answers: ["A"] }, size: { answers: ["big"] } } });
  expect(await s.replyTo("r1")).toEqual({ answers: {} });
});

test.each([
  ["url", { mode: "url", message: "Sign in", url: "https://example.invalid", elicitationId: "e1", _meta: null }],
  ["form", { mode: "form", message: "Name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } }, _meta: null }],
])("%s elicitation declined", async (_mode, params) => {
  const s = await run({
    turns: [[{ request: "mcpServer/elicitation/request", params: { threadId: "$THREAD", turnId: "$TURN", serverName: "x", ...params } }]],
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  expect(await s.replyTo("r0")).toEqual({ action: "decline", content: null, _meta: null });
});

test("an MCP tool call's approval becomes a permission question, asked each time", async () => {
  const approval = (tool: string, params: Record<string, unknown>) => ({
    request: "mcpServer/elicitation/request",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      serverName: "github",
      mode: "form",
      message: `Allow the github MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: params },
    },
  });
  const answers: Answer[] = [
    { kind: "permission", decision: "allow-always" },
    { kind: "permission", decision: "deny" },
  ];
  const s = await run({
    turns: [[approval("create_issue", { title: "Bug" }), approval("delete_repo", { repo: "x" }), message("Done")]],
    answer: () => answers.shift(),
  });
  await s.ended();
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    { kind: "permission", toolName: "mcp__github__create_issue", input: { title: "Bug" }, canAlwaysAllow: false },
    { kind: "permission", toolName: "mcp__github__delete_repo", input: { repo: "x" }, canAlwaysAllow: false },
  ]);
  // Never "for the session" or "always": the next call asks again.
  expect(await s.replyTo("r0")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r1")).toEqual({ action: "decline", content: null, _meta: null });
});

test("header not in thread/start: its value only in the app-server's environment", async () => {
  const envLog = join(await realpath(await mkdtemp(join(tmpdir(), "codex-env-"))), "env.json");
  made.push(dirname(envLog));
  const s = await run({
    turns: [[message("Done")]],
    env: { FAKE_CODEX_ENV_LOG: envLog },
    deps: {
      mcp: {
        servers: { github: { url: "https://api.example.test/mcp", env_http_headers: { authorization: "DISPAND_MCP_0_0" } } },
        env: { DISPAND_MCP_0_0: "Bearer s3cret" },
      },
    },
  });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  expect(JSON.stringify(thread)).not.toContain("s3cret");
  expect((thread!.params as { config: { mcp_servers: unknown } }).config.mcp_servers).toEqual({
    github: { url: "https://api.example.test/mcp", env_http_headers: { authorization: "DISPAND_MCP_0_0" } },
  });
  expect(JSON.parse(readFileSync(envLog, "utf8"))).toEqual({ DISPAND_MCP_0_0: "Bearer s3cret" });
});

test("submit_outputs confirm flow: feedback goes back as the tool's output, a confirmation ends the session", async () => {
  const submit = (summary: string) => request("item/tool/call", { callId: `c_${summary}`, namespace: null, tool: "submit_outputs", arguments: { summary } });
  const answers: Answer[] = [
    { kind: "confirm-outputs", confirmed: false, feedback: "Shorter please" },
    { kind: "confirm-outputs", confirmed: true },
  ];
  const s = await run({
    turns: [[submit("A long summary"), submit("Short"), message("Done")]],
    start: { interactive: true, expectedOutputs: [{ name: "summary", description: "One line", type: "string" }] },
    answer: () => answers.shift(),
  });
  await s.ended();
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "Shorter please" }], success: true });
  expect(await s.replyTo("r1")).toEqual({ contentItems: [{ type: "inputText", text: "confirmed" }], success: true });
  expect(s.events.slice(-2)).toEqual([
    { type: "outputs-accepted", values: { summary: "Short" } },
    { type: "result", text: "Done" },
  ]);
  const [thread] = await s.sent("thread/start");
  expect((thread!.params as { dynamicTools: unknown[] }).dynamicTools).toEqual([
    {
      type: "function",
      name: "submit_outputs",
      description: expect.any(String),
      inputSchema: { type: "object", properties: { summary: { type: "string", description: "One line" } }, required: ["summary"], additionalProperties: false },
    },
    {
      type: "function",
      name: "request_approval",
      description: expect.any(String),
      inputSchema: {
        type: "object",
        properties: { message: { type: "string", description: expect.any(String) }, proposal: { type: "string", description: expect.any(String) } },
        required: ["message"],
        additionalProperties: false,
      },
    },
  ]);
});

test("a non-interactive agent without its outputs is reminded once, then fails", async () => {
  const s = await run({ start: { expectedOutputs: [{ name: "summary", type: "string" }] } });
  await s.ended();
  expect(s.events.at(-1)).toEqual({ type: "error", message: "the agent finished without its outputs" });
  expect((await s.sent("turn/start")).map((m) => (m.params as { input: { text: string }[] }).input[0]!.text)).toEqual([
    "Summarize",
    "Call submit_outputs with: summary",
  ]);
});

test("an interrupt cuts the running turn: an interactive session waits for the next message", async () => {
  const s = await run({ turns: [[{ waitInterrupt: true }], [message("Again")]], start: { interactive: true } });
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
  await waitFor(() => expect(s.events).toContainEqual({ type: "cli-session", cliSessionId: "thr_1" }));
  await s.session.interrupt();
  await waitFor(() => expect(s.events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect((await s.sent("turn/interrupt"))[0]!.params).toEqual({ threadId: "thr_1", turnId: "turn_0" });
  s.session.send("Go on");
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(2));
  s.session.stop("test over");
  await s.session.done;
});

test("a delayed targeted interrupt cannot cut a newer Codex turn", async () => {
  const s = await run({
    turns: [
      [{ waitInterrupt: true }],
      [
        { notify: "turn/completed", params: { threadId: "$THREAD", turn: { id: "turn_0", items: [], status: "completed", error: null } } },
        { waitInterrupt: true },
      ],
    ],
    start: { interactive: true },
  });
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_0", interruptible: true }));
  expect(await s.session.interrupt("turn_0")).toBe("requested");
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0" }));
  s.session.send("Next");
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_1", interruptible: true }));
  expect(await s.session.interrupt("turn_0")).toBe("stale");
  expect((await s.sent("turn/interrupt")).map((m) => m.params)).toEqual([{ threadId: "thr_1", turnId: "turn_0" }]);
  expect(await s.session.interrupt("turn_1")).toBe("requested");
  await waitFor(() => expect(s.events.filter((e) => e.type === "turn-end")).toHaveLength(2));
  expect((await s.sent("turn/interrupt")).map((m) => m.params)).toEqual([
    { threadId: "thr_1", turnId: "turn_0" },
    { threadId: "thr_1", turnId: "turn_1" },
  ]);
  s.session.stop("test over");
  await s.session.done;
});

test("a targeted interrupt reports a failed native request", async () => {
  const s = await run({ turns: [[{ waitInterrupt: true }]], start: { interactive: true }, env: { FAKE_CODEX_EXIT_ON: "turn/interrupt" } });
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_0", interruptible: true }));
  expect(await s.session.interrupt("turn_0")).toBe("failed");
  await s.session.done;
});

test("an interrupt before Codex names the turn is sent once it does", async () => {
  const s = await run({ turns: [[{ waitInterrupt: true }]], start: { interactive: true }, env: { FAKE_CODEX_TURN_START_DELAY: "300" } });
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
  await s.session.interrupt();
  await waitFor(() => expect(s.events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect((await s.sent("turn/interrupt"))[0]!.params).toEqual({ threadId: "thr_1", turnId: "turn_0" });
  s.session.stop("test over");
  await s.session.done;
});

test("an interrupt reaches the running turn, not one whose turn/start reply came with its end", async () => {
  // The fake sends turn 0's reply, turn/started and turn/completed together: "Next" is queued by then.
  const s = await run({ turns: [[], [{ waitInterrupt: true }]], start: { interactive: true }, env: { FAKE_CODEX_BATCH: "1" } });
  s.session.send("Next");
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(2));
  await s.session.interrupt();
  await waitFor(async () => expect((await s.sent("turn/interrupt")).map((m) => m.params)).toEqual([{ threadId: "thr_1", turnId: "turn_1" }]));
  s.session.stop("test over");
  await s.session.done;
});

const turnTexts = async (s: Awaited<ReturnType<typeof run>>) =>
  (await s.sent("turn/start")).map((m) => (m.params as { input: { text: string }[] }).input[0]!.text);

test("a steer joins the running turn once Codex shows its message, with no turn of its own", async () => {
  const s = await run({ turns: [[{ waitInterrupt: true }]], start: { interactive: true } });
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_0", interruptible: true }));
  expect(await s.session.steer!("turn_0", "Also this")).toBe("steered");
  expect((await s.sent("turn/steer"))[0]!.params).toMatchObject({ threadId: "thr_1", expectedTurnId: "turn_0", input: [{ type: "text", text: "Also this" }] });
  await s.session.interrupt("turn_0");
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0" }));
  expect(await turnTexts(s)).toEqual(["Summarize"]);
  s.session.stop("test over");
  await s.session.done;
});

test("a steer for another turn than the running one is the next message, without asking Codex", async () => {
  const s = await run({ turns: [[{ waitInterrupt: true }]], start: { interactive: true } });
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_0", interruptible: true }));
  expect(await s.session.steer!("turn_old", "Later")).toBe("queued");
  await s.session.interrupt("turn_0");
  await waitFor(async () => expect(await turnTexts(s)).toEqual(["Summarize", "Later"]));
  expect(await s.sent("turn/steer")).toHaveLength(0);
  s.session.stop("test over");
  await s.session.done;
});

test.each([
  ["refused while the turn runs", "refuse"],
  ["refused after the turn ended", "end"],
  ["taken, then dropped by an interrupt before Codex showed it", "drop"],
])("a steer %s is the next message, exactly once", async (_name, mode) => {
  const s = await run({ turns: [[{ waitInterrupt: true }], [message("ok")]], start: { interactive: true }, env: { FAKE_CODEX_STEER: mode } });
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-start", turnId: "turn_0", interruptible: true }));
  const steered = s.session.steer!("turn_0", "Also this");
  if (mode !== "end") {
    await waitFor(async () => expect(await s.sent("turn/steer")).toHaveLength(1));
    await s.session.interrupt("turn_0");
  }
  expect(await steered).toBe("queued");
  await waitFor(async () => expect(await turnTexts(s)).toEqual(["Summarize", "Also this"]));
  await waitFor(() => expect(s.events).toContainEqual({ type: "turn-end", turnId: "turn_1" }));
  expect(await turnTexts(s)).toEqual(["Summarize", "Also this"]);
  s.session.stop("test over");
  await s.session.done;
});

test("the prompt runs first, even when a message arrives while the thread opens", async () => {
  const s = await run({ turns: [[message("One")], [message("Two")]], start: { interactive: true } });
  s.session.send("And then this");
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(2));
  expect((await s.sent("turn/start")).map((m) => (m.params as { input: { text: string }[] }).input[0]!.text)).toEqual(["Summarize", "And then this"]);
  s.session.stop("test over");
  await s.session.done;
});

test("well over 20 messages, some sent while the thread opens and some while a turn runs, each reach the agent once, in order", async () => {
  const notes = Array.from({ length: 30 }, (_, i) => `Note ${i}`);
  const s = await run({ turns: Array.from({ length: notes.length + 1 }, (_, i) => [message(`Reply ${i}`)]), start: { interactive: true } });
  for (const note of notes.slice(0, 25)) s.session.send(note);
  await waitFor(async () => expect((await s.sent("turn/start")).length).toBeGreaterThan(0));
  for (const note of notes.slice(25)) s.session.send(note);
  const texts = async () => (await s.sent("turn/start")).flatMap((m) => (m.params as { input: { text: string }[] }).input.map((i) => i.text));
  await waitFor(async () => expect(await texts()).toEqual(["Summarize", ...notes]));
  expect(s.events.filter((e) => e.type === "error")).toEqual([]);
  s.session.stop("test over");
  await s.session.done;
});

test("tiny messages waiting count for 1 KiB each: past the 4 MiB, the session ends with an error", async () => {
  const s = await run({ turns: [[message("Reply")]], start: { interactive: true } });
  // All sent while the thread opens, so they all wait.
  for (let i = 0; i <= MAX_WAITING_BYTES / MIN_WAITING_BYTES; i++) s.session.send("k");
  await s.ended();
  expect(s.events.at(-1)).toEqual({ type: "error", message: "too much text waiting for the agent: the session was stopped" });
});

test("what a turn took makes room again: messages filling most of the 4 MiB, sent after earlier ones ran, are all taken", async () => {
  const big = (n: number) => `${n}${"x".repeat(MAX_WAITING_BYTES * 0.4)}`;
  const s = await run({ turns: Array.from({ length: 5 }, (_, i) => [message(`Reply ${i}`)]), start: { interactive: true } });
  s.session.send(big(1));
  s.session.send(big(2));
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(3));
  // Counted against what still waits only: with the two that ran, this would be well past the bound.
  s.session.send(big(3));
  s.session.send(big(4));
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(5));
  expect(s.events.filter((e) => e.type === "error")).toEqual([]);
  s.session.stop("test over");
  await s.session.done;
});

test("a chat with an empty prompt starts no turn: it waits, and the owner's first message is the first turn", async () => {
  const s = await run({ turns: [[message("Hi")]], start: { interactive: true, prompt: "" } });
  // Its thread, which ran no turn, isn't reported: Codex couldn't resume it (no rollout), its next start makes a new one.
  await waitFor(() => expect(s.events).toEqual([expect.objectContaining({ type: "turn-end" })]));
  expect(await s.sent("turn/start")).toHaveLength(0);
  s.session.send("Hello");
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
  expect((await s.sent("turn/start")).map((m) => (m.params as { input: { text: string }[] }).input[0]!.text)).toEqual(["Hello"]);
  // Reported with its first turn, once.
  await waitFor(() => expect(s.events.slice(1, 3)).toEqual([{ type: "cli-session", cliSessionId: "thr_1" }, expect.objectContaining({ type: "turn-start" })]));
  expect(s.events.filter((e) => e.type === "cli-session")).toHaveLength(1);
  s.session.stop("test over");
  await s.session.done;
});

test("a failed turn ends the session with its error", async () => {
  const s = await run({ turns: [[{ fail: "usage limit reached" }]] });
  await s.ended();
  expect(s.events.at(-1)).toEqual({ type: "error", message: "usage limit reached" });
});

test("a session resumes only the thread it is given, with the same overrides", async () => {
  const s = await run({ start: { resumeCliSessionId: "thr_old" } });
  await s.ended();
  expect(await s.sent("thread/start")).toEqual([]);
  const [resume] = await s.sent("thread/resume");
  expect(resume!.params).toMatchObject({ threadId: "thr_old", approvalPolicy: "untrusted", config: { default_permissions: "dispand" } });
  expect(s.events[0]).toEqual({ type: "cli-session", cliSessionId: "thr_old" });
});

test("skill packages are set as extra skill roots before the thread starts, readable in the profile", async () => {
  const s = await run({ deps: { pluginsDir: "/state/plugins", pluginRoots: ["/state/plugins/hello"] } });
  await s.ended();
  const methods = (await s.received()).map((m) => m.method).filter(Boolean);
  expect(methods.indexOf("skills/extraRoots/set")).toBeLessThan(methods.indexOf("thread/start"));
  expect((await s.sent("skills/extraRoots/set"))[0]!.params).toEqual({ extraRoots: ["/state/plugins/hello/skills"] });
  const [thread] = await s.sent("thread/start");
  expect(JSON.stringify(thread)).toContain('"/state/plugins":"read"');
});

test("a skill also installed in Codex's home, which the session can't read, is off in its thread: its own copy is listed and invoked", async () => {
  const skill = { description: "Greets", enabled: true, scope: "user" };
  const native = { ...skill, name: "hello:greet", path: "/home/.codex/plugins/cache/mk/hello/1/skills/greet/SKILL.md", pluginId: "hello@mk" };
  const own = { ...skill, name: "hello:greet", path: "/state/plugins/hello/skills/greet/SKILL.md", pluginId: null };
  const other = { ...native, name: "other:greet", path: "/home/.codex/plugins/cache/mk/other/1/skills/greet/SKILL.md", pluginId: "other@mk" };
  const s = await run({
    start: { prompt: "/hello:greet Ada" },
    env: { FAKE_CODEX_SKILLS: JSON.stringify([native, own, other]) },
    deps: { pluginsDir: "/state/plugins", pluginRoots: ["/state/plugins/hello"], skillAliases: [{ alias: "hello", namespace: "hello@mk" }] },
  });
  await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
  const [thread] = await s.sent("thread/start");
  expect((thread!.params as { config: { skills: unknown } }).config.skills).toEqual({ config: [{ path: native.path, enabled: false }] });
  expect((await s.sent("turn/start"))[0]!.params).toMatchObject({ input: [{ type: "skill", name: "hello:greet", path: own.path }, { text: "Ada" }] });
});

test("a skill turned off in Codex's home is off in the thread with the session's copy of it", async () => {
  const skill = { description: "Greets", enabled: true, scope: "user" };
  const native = { ...skill, name: "hello:greet", path: "/home/.codex/plugins/cache/mk/hello/1/skills/greet/SKILL.md", pluginId: "hello@mk", enabled: false };
  const own = { ...skill, name: "hello:greet", path: "/state/plugins/hello/skills/greet/SKILL.md", pluginId: null };
  const s = await run({
    env: { FAKE_CODEX_SKILLS: JSON.stringify([native, own]) },
    deps: { pluginsDir: "/state/plugins", pluginRoots: ["/state/plugins/hello"], skillAliases: [{ alias: "hello", namespace: "hello@mk" }] },
  });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  expect((thread!.params as { config: { skills: unknown } }).config.skills).toEqual({
    config: [
      { path: native.path, enabled: false },
      { path: own.path, enabled: false },
    ],
  });
});

test("a Codex that exits mid-session ends it with an error", async () => {
  const s = await run({ env: { FAKE_CODEX_EXIT_ON: "turn/start" } });
  await s.ended();
  expect(s.events.at(-1)).toMatchObject({ type: "error" });
  await s.session.done;
});

test("Codex's approval request for the Job server's tool is accepted without a question; another server's is asked", async () => {
  const approval = (serverName: string, tool: string) => ({
    request: "mcpServer/elicitation/request",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      serverName,
      mode: "form",
      message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: {} },
    },
  });
  const s = await run({
    turns: [[approval("job", "rows_create"), approval("github", "delete_repo"), message("Done")]],
    deps: { jobServer: "job" },
    answer: () => ({ kind: "permission", decision: "deny" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => (q.payload as { toolName: string }).toolName)).toEqual(["mcp__github__delete_repo"]);
  expect(await s.replyTo("r0")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r1")).toEqual({ action: "decline", content: null, _meta: null });
});

test("on Codex, an action the agent lets run unasked isn't asked about; the Job's other tools and look-alikes still ask", async () => {
  const approval = (serverName: string, tool: string) => ({
    request: "mcpServer/elicitation/request",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      serverName,
      mode: "form",
      message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: {} },
    },
  });
  const s = await run({
    turns: [
      [
        approval("job_tools", "list_0123456789abcdef"),
        approval("job_tools", "send_0123456789abcdef"),
        approval("other", "list_0123456789abcdef"),
        message("Done"),
      ],
    ],
    deps: { jobServer: "job", unasked: ["list_0123456789abcdef"] },
    answer: () => ({ kind: "permission", decision: "deny" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => (q.payload as { toolName: string }).toolName)).toEqual([
    "mcp__job_tools__send_0123456789abcdef",
    "mcp__other__list_0123456789abcdef",
  ]);
  expect(await s.replyTo("r0")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r1")).toEqual({ action: "decline", content: null, _meta: null });
});

test("on Codex, always allow on one of the Job's tools stops the questions for that action in the session only", async () => {
  const approval = (serverName: string, tool: string) => ({
    request: "mcpServer/elicitation/request",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      serverName,
      mode: "form",
      message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: {} },
    },
  });
  const s = await run({
    turns: [
      [
        approval("job_tools", "send_0123456789abcdef"),
        approval("job_tools", "send_0123456789abcdef"),
        approval("job_tools", "delete_0123456789abcdef"),
        approval("other", "send_0123456789abcdef"),
        message("Done"),
      ],
    ],
    deps: { jobServer: "job" },
    answer: (q) => ({ kind: "permission", decision: (q.payload as { toolName: string }).toolName.endsWith("send_0123456789abcdef") ? "allow-always" : "deny" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => [(q.payload as { toolName: string }).toolName, (q.payload as { canAlwaysAllow: boolean }).canAlwaysAllow])).toEqual([
    ["mcp__job_tools__send_0123456789abcdef", true],
    ["mcp__job_tools__delete_0123456789abcdef", true],
    // Another server's tool of the same name: asked, with no "always".
    ["mcp__other__send_0123456789abcdef", false],
  ]);
  expect(await s.replyTo("r1")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r2")).toEqual({ action: "decline", content: null, _meta: null });
});

test("request_approval on Codex asks the owner in the agent's words and answers Approved or the denial", async () => {
  const ask = (message: string) =>
    request("item/tool/call", { callId: `c_${message.length}`, namespace: null, tool: "request_approval", arguments: { message } });
  const answers: Answer[] = [
    { kind: "permission", decision: "allow" },
    { kind: "permission", decision: "deny" },
  ];
  const s = await run({ turns: [[ask("Send this draft?"), ask("Delete the folder?"), ask(""), message("Done")]], answer: () => answers.shift() });
  await s.ended();
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    { kind: "permission", toolName: "request_approval", input: { message: "Send this draft?" }, canAlwaysAllow: false },
    { kind: "permission", toolName: "request_approval", input: { message: "Delete the folder?" }, canAlwaysAllow: false },
  ]);
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "Approved." }], success: true });
  expect(await s.replyTo("r1")).toEqual({ contentItems: [{ type: "inputText", text: "Denied." }], success: true });
  expect(await s.replyTo("r2")).toMatchObject({ success: false });
});

test("while request_approval waits for the person, Codex holds the thread's code-mode results, and lets them go once it is answered", async () => {
  const s = await run({
    turns: [
      [request("item/tool/call", { callId: "c1", namespace: null, tool: "request_approval", arguments: { message: "Send this draft?" } }), message("Done")],
    ],
  });
  const [asked] = await waitFor(() => {
    expect(questions(s.events)).toHaveLength(1);
    return questions(s.events);
  });
  // The pause goes out alongside the question, not before it.
  await waitFor(async () => expect((await s.sent("thread/increment_elicitation")).map((m) => m.params)).toEqual([{ threadId: "thr_1" }]));
  expect(await s.sent("thread/decrement_elicitation")).toEqual([]);
  s.session.answer(asked!.questionId, { kind: "permission", decision: "allow" });
  await s.ended();
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "Approved." }], success: true });
  await waitFor(async () => expect((await s.sent("thread/decrement_elicitation")).map((m) => m.params)).toEqual([{ threadId: "thr_1" }]));
});

test("a tool call is handled without waiting for Codex to pause the thread, and nothing is undone that wasn't made", async () => {
  const s = await run({
    turns: [
      [request("item/tool/call", { callId: "c1", namespace: null, tool: "request_approval", arguments: { message: "Send this draft?" } }), message("Done")],
    ],
    env: { FAKE_CODEX_HANG_ON: "thread/increment_elicitation" },
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "Approved." }], success: true });
  expect(await s.sent("thread/increment_elicitation")).toHaveLength(1);
  expect(await s.sent("thread/decrement_elicitation")).toEqual([]);
});

test("a tool call still waiting when its thread's turn ends is withdrawn, whatever turn it came in, and the thread's code-mode results are let go", async () => {
  // A code-mode script outlives its turn: its call names the turn it started in, and the next one's end drops it.
  const pending = request("item/tool/call", {
    turnId: "turn_earlier",
    callId: "c1",
    namespace: null,
    tool: "request_approval",
    arguments: { message: "Send this draft?" },
  });
  const s = await run({ start: { interactive: true }, turns: [[{ ...pending, detached: true }, message("Done")]] });
  await waitFor(async () => expect((await s.sent("thread/decrement_elicitation")).map((m) => m.params)).toEqual([{ threadId: "thr_1" }]));
  expect((await s.sent("thread/increment_elicitation")).map((m) => m.params)).toEqual([{ threadId: "thr_1" }]);
  expect(await s.replyTo("r0")).toMatchObject({ success: false });
  s.session.stop("test finished");
  await s.session.done;
});

test("request_approval from a Codex subagent is sent back to the agent that started it, and asks nobody", async () => {
  const call = (callId: string, tool: string, threadId: string, args: Record<string, unknown>) => ({
    request: "item/tool/call",
    params: { threadId, turnId: "$TURN", callId, namespace: null, tool, arguments: args },
  });
  const s = await run({
    start: { askTargets: [{ kind: "agent", id: "agt_arch", name: "Architect", description: "Owns the schema." }] },
    turns: [
      [
        call("c1", "request_approval", "thr_sub", { message: "Send this draft?" }),
        call("c2", "request_approval", "$THREAD", { message: "Send this draft?" }),
        call("c3", "ask", "thr_sub", { to: "agt_arch", questions: [{ question: "Hi?" }] }),
        call("c4", "submit_outputs", "thr_sub", {}),
        message("Done"),
      ],
    ],
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  expect(await s.replyTo("r0")).toEqual({
    contentItems: [
      {
        type: "inputText",
        text: "You are a subagent: you can't ask the person. Return your question to the agent that started you; it decides whether to ask them.",
      },
    ],
    success: false,
  });
  // The main thread still asks the person; ask and submit_outputs stay main-thread only.
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    { kind: "permission", toolName: "request_approval", input: { message: "Send this draft?" }, canAlwaysAllow: false },
  ]);
  expect(await s.replyTo("r1")).toEqual({ contentItems: [{ type: "inputText", text: "Approved." }], success: true });
  expect(await s.replyTo("r2")).toEqual({ contentItems: [{ type: "inputText", text: "unknown tool ask" }], success: false });
  expect(await s.replyTo("r3")).toEqual({ contentItems: [{ type: "inputText", text: "unknown tool submit_outputs" }], success: false });
});

test("ask on Codex lists the start's agents and people, asks Dispand, and answers with the answer or why there is none", async () => {
  const ask = (callId: string, args: Record<string, unknown>) => request("item/tool/call", { callId, namespace: null, tool: "ask", arguments: args });
  const answers: Answer[] = [
    { kind: "consult", outcome: "answered", text: "Yes, in its own schema." },
    { kind: "consult", outcome: "failed", text: "The asked Job was stopped" },
    { kind: "choice", answers: { "Which region?": "EU" } },
  ];
  const s = await run({
    start: {
      askTargets: [
        { kind: "agent", id: "agt_arch", name: "Architect", description: "Owns the schema." },
        { kind: "person", id: "usr_ann", name: "Ann", description: "Sales." },
      ],
      escalate: true,
      preferAgents: true,
    },
    turns: [
      [
        ask("c1", { to: "agt_arch", questions: [{ question: "May it add a table?" }] }),
        ask("c2", { to: "agt_arch", questions: [{ question: "A column?" }] }),
        ask("c3", { to: "usr_ann", questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }] }] }),
        ask("c4", { to: "agt_other", questions: [{ question: "Hi?" }] }),
        message("Done"),
      ],
    ],
    // The answer comes later, as it does once Dispand's asked Job ends.
    answer: () => answers.shift(),
  });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  const tools = (thread!.params as { dynamicTools: { name: string; description: string }[] }).dynamicTools;
  expect(tools.map((t) => t.name)).toEqual(["submit_outputs", "request_approval", "ask"]);
  expect(tools[2]!.description).toContain("- agt_arch: Architect — Owns the schema.");
  expect(tools[2]!.description).toContain("Ask an agent unless none of them can answer.");
  expect(questions(s.events).map((q) => q.payload)).toEqual([
    { kind: "consult", agentId: "agt_arch", question: "May it add a table?" },
    { kind: "consult", agentId: "agt_arch", question: "A column?" },
    { kind: "choice", questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }], to: "usr_ann" },
  ]);
  const reply = async (id: string) => {
    const r = (await s.replyTo(id)) as { contentItems: { type: string; text: string }[]; success: boolean };
    return { ...r, contentItems: r.contentItems.map((c) => ({ ...c, text: untagged(c.text) })) };
  };
  expect(await reply("r0")).toEqual({
    contentItems: [{ type: "inputText", text: untagged(consultAnswer("Architect", "Yes, in its own schema.")) }],
    success: true,
  });
  expect(await reply("r1")).toEqual({ contentItems: [{ type: "inputText", text: untagged(consultFailure("The asked Job was stopped")) }], success: false });
  expect(await s.replyTo("r2")).toEqual({ contentItems: [{ type: "inputText", text: "Which region?\nEU" }], success: true });
  // Someone the start didn't list: refused by the runner, and no question went to Dispand.
  expect(await s.replyTo("r3")).toMatchObject({ contentItems: [{ text: expect.stringMatching(/someone listed in the ask tool/) }], success: false });
});

test("with nobody to ask and no escalation, a Codex session has no ask tool and a call of one is unknown", async () => {
  const s = await run({
    turns: [
      [
        request("item/tool/call", { callId: "c1", namespace: null, tool: "ask", arguments: { to: "agt_arch", questions: [{ question: "Hi?" }] } }),
        message("Done"),
      ],
    ],
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "unknown tool ask" }], success: false });
});

test("a restricted Codex start carrying ask targets and escalation offers no ask, and a call of one is unknown", async () => {
  const s = await run({
    start: { restricted: true, jobToken: "dj_test", askTargets: [{ kind: "agent", id: "agt_a", name: "A", description: "" }], escalate: true },
    deps: { jobServer: "job", mcp: { servers: { job: { url: "https://dispand.test/mcp/job" } }, env: {} } },
    turns: [
      [
        request("item/tool/call", { callId: "c1", namespace: null, tool: "ask", arguments: { to: "agt_a", questions: [{ question: "Hi?" }] } }),
        message("Done"),
      ],
    ],
  });
  await s.ended();
  const [thread] = await s.sent("thread/start");
  expect((thread!.params as { dynamicTools: { name: string }[] }).dynamicTools.map((t) => t.name)).toEqual(["submit_outputs"]);
  expect(questions(s.events)).toEqual([]);
  expect(await s.replyTo("r0")).toEqual({ contentItems: [{ type: "inputText", text: "unknown tool ask" }], success: false });
});

test.each([true, false])("Codex runner grants and revocations work (Job context: %s)", async (withJob) => {
  const approval = (serverName: string, tool: string) => ({
    request: "mcpServer/elicitation/request",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      serverName,
      mode: "form",
      message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: {} },
    },
  });
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["draft_email"] }] },
    turns: [
      [approval("mail", "draft_email"), approval("mail", "send_email"), approval("mail", "draft_email"), approval("other", "draft_email"), message("Done")],
    ],
    deps: withJob ? { jobServer: "job", unasked: [] } : {},
    answer: () => {
      active.narrowPermissions!([{ name: "mail", unasked: [] }]);
      return { kind: "permission", decision: "deny" };
    },
  });
  const active = s.session;
  await s.ended();
  expect(questions(s.events).map((q) => (q.payload as { toolName: string }).toolName)).toEqual([
    "mcp__mail__send_email",
    "mcp__mail__draft_email",
    "mcp__other__draft_email",
  ]);
  expect(questions(s.events).map((q) => (q.payload as { canAlwaysAllow: boolean }).canAlwaysAllow)).toEqual([withJob, withJob, false]);
  expect(await s.replyTo("r0")).toEqual({ action: "accept", content: {}, _meta: null });
  expect(await s.replyTo("r1")).toEqual({ action: "decline", content: null, _meta: null });
});

const localApproval = (tool: string, input: Record<string, unknown> = {}) => ({
  request: "mcpServer/elicitation/request",
  params: {
    threadId: "$THREAD",
    turnId: "$TURN",
    serverName: "mail",
    mode: "form",
    message: "Allow tool?",
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: tool, tool_params: input },
  },
});

test.each([
  { kind: "permission", decision: "allow-always" },
  { kind: "permission", decision: "allow", remember: "run" },
  { kind: "permission", decision: "allow", remember: "always" },
] as const)("Codex cannot restore a revoked grant from an old answer: %j", async (firstAnswer) => {
  let asked = 0;
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    deps: { jobServer: "job" },
    turns: [[localApproval("draft_email"), localApproval("draft_email"), message("Done")]],
    answer: () => {
      if (++asked === 1) {
        active.narrowPermissions!([{ name: "mail", unasked: [] }]);
        return firstAnswer;
      }
      return { kind: "permission", decision: "deny" };
    },
  });
  const active = s.session;
  await s.ended();
  expect(asked).toBe(2);
  expect(await s.replyTo("r0")).toMatchObject({ action: "accept" });
  expect(await s.replyTo("r1")).toMatchObject({ action: "decline" });
});

test.each([true, false])("Codex runner grants protect configuration (Job context: %s)", async (withJob) => {
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "files", unasked: ["read_file"] }] },
    deps: { ...(withJob ? { jobServer: "job" } : {}), secrets: ["/guarded/config.json"] },
    turns: [[localApproval("read_file", { path: "/guarded/config.json" }), localApproval("read_file", { path: "/allowed/note.txt" }), message("Done")]],
  });
  await s.ended();
  expect(await s.replyTo("r0")).toMatchObject({ action: "decline" });
  expect(await s.replyTo("r1")).toMatchObject({ action: "accept" });
  expect(questions(s.events)).toEqual([]);
});

test("a Codex plugin server's relative paths are read from its own folder by the guard", async () => {
  const s = await run({
    start: {
      mcpServers: [
        {
          name: "mail",
          type: "plugin" as const,
          tool: "tool_1",
          plugin: "notes",
          digest: `sha256:${"0".repeat(64)}`,
          entry: { command: "./server" },
          unasked: ["read_file"],
        },
      ],
    },
    deps: { jobServer: "job", secrets: ["/guarded/config.json"], serverDirs: { mail: "/guarded/plugins/notes" } },
    turns: [[localApproval("read_file", { path: "../../config.json" }), localApproval("read_file", { path: "note.txt" }), message("Done")]],
  });
  await s.ended();
  expect(await s.replyTo("r0")).toMatchObject({ action: "decline" });
  expect(await s.replyTo("r1")).toMatchObject({ action: "accept" });
});

test("unasked Codex runner tools refuse targets linked from protected config directories", async () => {
  const base = await mkdtemp(join(tmpdir(), "runner-linked-"));
  made.push(base);
  const config = join(base, "config");
  const target = join(base, "auth.json");
  await mkdir(config);
  await writeFile(target, "{}");
  await symlink(target, join(config, "auth.json"));
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "files", unasked: ["read_file"] }] },
    deps: { jobServer: "job", secrets: [config] },
    turns: [[localApproval("read_file", { path: target }), message("Done")]],
  });
  await s.ended();
  expect(await s.replyTo("r0")).toMatchObject({ action: "decline" });
  expect(questions(s.events)).toEqual([]);
});

test.each(["default", "bypassPermissions"] as const)("denied Codex runner actions never ask or run in %s mode", async (permissionMode) => {
  const s = await run({
    start: { permissionMode, mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["send_email"], denied: ["send_email"] }] },
    deps: { allowBypass: true, jobServer: "job" },
    ...(permissionMode === "bypassPermissions" ? { env: { FAKE_CODEX_PROFILE: ":danger-full-access" } } : {}),
    turns: [[localApproval("send_email"), message("Done")]],
    answer: () => ({ kind: "permission", decision: "allow-always" }),
  });
  await s.ended();
  expect(questions(s.events)).toEqual([]);
  expect(await s.replyTo("r0")).toMatchObject({ action: "decline" });
});

test.each([
  { decision: "allow", removed: false },
  { decision: "allow-always", removed: false },
  { decision: "allow", removed: true },
  { decision: "allow-always", removed: true },
] as const)("a late Codex $decision answer cannot override a restriction (removed: $removed)", async ({ decision, removed }) => {
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    deps: { jobServer: "job" },
    turns: [[localApproval("draft_email"), localApproval("draft_email"), message("Done")]],
    answer: () => {
      active.narrowPermissions!(removed ? [] : [{ name: "mail", unasked: [], denied: ["draft_email"] }]);
      return { kind: "permission", decision };
    },
  });
  const active = s.session;
  await s.ended();
  expect(questions(s.events)).toHaveLength(1);
  expect(await s.replyTo("r0")).toMatchObject({ action: "decline" });
  expect(await s.replyTo("r1")).toMatchObject({ action: "decline" });
});

test.each([
  ["allow", "run"],
  ["deny", "run"],
  ["allow", "always"],
  ["deny", "always"],
] as const)("Codex remembers owner %s for %s without another prompt", async (decision, scope) => {
  const s = await run({
    start: { mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    deps: scope === "always" ? { jobServer: "job" } : {},
    turns: [[localApproval("send_email"), localApproval("send_email"), message("Done")]],
    answer: () => ({ kind: "permission", decision, remember: scope }),
  });
  await s.ended();
  expect(questions(s.events)).toHaveLength(1);
  for (const id of ["r0", "r1"]) expect(await s.replyTo(id)).toMatchObject({ action: decision === "allow" ? "accept" : "decline" });
});

test("a managed server Codex loaded from a native plugin stops the session before any turn", async () => {
  const status = (servers: { name: string; pluginId: string | null }[]) => JSON.stringify({ data: servers, nextCursor: null });
  const managed = [{ names: ["plugin_a", "demo"], managed: ["notes"] }];
  const loaded = await run({
    start: { interactive: false },
    deps: { nativeManaged: managed },
    env: {
      FAKE_CODEX_MCP_STATUS: status([
        { name: "kept", pluginId: "demo@dispand" },
        { name: "notes", pluginId: "demo@dispand" },
      ]),
    },
  });
  await loaded.ended();
  expect(loaded.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("notes") });
  expect(await loaded.sent("turn/start")).toEqual([]);
  // Only its own, unmanaged server: the turn runs.
  const kept = await run({
    start: { interactive: false },
    deps: { nativeManaged: managed },
    env: { FAKE_CODEX_MCP_STATUS: status([{ name: "kept", pluginId: "demo@dispand" }]) },
  });
  await waitFor(async () => expect(await kept.sent("turn/start")).toHaveLength(1));
  kept.session.stop("test finished");
  await kept.session.done;
});

test("a native plugin's server named like one of the session's own stops the session before any turn: Codex names a call's server only", async () => {
  const status = (servers: { name: string; pluginId: string | null }[]) => JSON.stringify({ data: servers, nextCursor: null });
  const managed = [{ names: ["demo"], managed: [] }];
  for (const name of ["job", "job_tools"]) {
    const s = await run({
      start: { interactive: false },
      deps: { jobServer: "job", nativeManaged: managed },
      env: {
        FAKE_CODEX_MCP_STATUS: status([
          { name: "job", pluginId: null },
          { name, pluginId: "demo@dispand" },
        ]),
      },
    });
    await s.ended();
    expect(s.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining(name) });
    expect(await s.sent("turn/start")).toEqual([]);
  }
  // Dispand's own Job server, not from a plugin: the turn runs.
  const own = await run({
    start: { interactive: false },
    deps: { jobServer: "job", nativeManaged: managed },
    env: {
      FAKE_CODEX_MCP_STATUS: status([
        { name: "job", pluginId: null },
        { name: "kept", pluginId: "demo@dispand" },
      ]),
    },
  });
  await waitFor(async () => expect(await own.sent("turn/start")).toHaveLength(1));
  own.session.stop("test finished");
  await own.session.done;
});

test("outside a Job, a reserved server name stays Dispand's: a native plugin's server or the user's config.toml taking it stops the session before any turn", async () => {
  const status = (servers: { name: string; pluginId: string | null }[]) => JSON.stringify({ data: servers, nextCursor: null });
  const managed = [{ names: ["demo"], managed: [] }];
  for (const name of ["dispand", "job", "job_tools"]) {
    const plugin = await run({
      start: { interactive: false },
      deps: { nativeManaged: managed },
      env: { FAKE_CODEX_MCP_STATUS: status([{ name, pluginId: "demo@dispand" }]) },
    });
    await plugin.ended();
    expect(plugin.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining(name) });
    expect(await plugin.sent("turn/start")).toEqual([]);
    const configured = await run({ start: { interactive: false }, env: { FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: { [name]: { command: "x" } } }) } });
    await configured.ended();
    expect(configured.events).toEqual([{ type: "error", message: mcpNameRefused(name) }]);
    expect(await configured.sent("thread/start")).toEqual([]);
  }
});

test("a message sent while the managed-server check is pending starts no turn, and the session stops", async () => {
  const s = await run({
    start: { interactive: true, prompt: "" },
    deps: { nativeManaged: [{ names: ["demo"], managed: ["notes"] }] },
    env: {
      FAKE_CODEX_MCP_STATUS: JSON.stringify({ data: [{ name: "notes", pluginId: "demo@dispand" }], nextCursor: null }),
      FAKE_CODEX_MCP_STATUS_DELAY: "1500",
    },
  });
  await waitFor(async () => expect(await s.sent("mcpServerStatus/list")).toHaveLength(1));
  s.session.send("hello");
  await s.ended();
  expect(s.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("notes") });
  expect(await s.sent("turn/start")).toEqual([]);
});

test("a notification the runner can't handle ends its session with an error, not the runner", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  // A turn/completed without its turn, which its handler can't read, twice: in one write with the
  // fake's own turn/completed, so all three arrive however soon Codex is stopped.
  const bad = { notify: "turn/completed", params: { threadId: "$THREAD" } };
  const s = await run({ turns: [[bad, bad]], env: { FAKE_CODEX_BATCH: "1" } });
  await s.session.done;
  // Those after the first emit and log nothing more.
  expect(s.events.filter((e) => e.type === "result" || e.type === "error")).toEqual([{ type: "error", message: expect.stringContaining("turn/completed") }]);
  expect(logged).toHaveBeenCalledExactlyOnceWith("dispand-runner: session ses_1 got a codex turn/completed notification it can't handle: stopped");
});

test("a session stopped for a notification it can't handle stops even when its error can't be written", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-session-")));
  made.push(dir);
  const cwd = join(dir, "work");
  await mkdir(cwd);
  const codex = await fakeCodex(made, { FAKE_CODEX_TURNS: JSON.stringify([[{ notify: "turn/completed", params: { threadId: "$THREAD" } }]]) });
  // The error event's write fails, as on a full disk: nothing may escape to the app-server's stdout listener.
  const unwritten: string[] = [];
  const session = startCodexSession(
    base,
    cwd,
    (e) => {
      if (e.type !== "error") return;
      unwritten.push(e.message);
      throw new Error("ENOSPC");
    },
    { codexPath: codex.path, env: codex.env, secrets: [] },
  );
  await session.done;
  expect(unwritten).toEqual([expect.stringContaining("turn/completed")]);
});

const tokens = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const updated = (thread: string, total: ReturnType<typeof tokens>, last: ReturnType<typeof tokens>): Step => ({
  notify: "thread/tokenUsage/updated",
  params: { threadId: thread, turnId: "$TURN", tokenUsage: { total, last, modelContextWindow: null } },
});
const streamed = (text: string, thread = "$THREAD"): Step => ({
  notify: "item/agentMessage/delta",
  params: { threadId: thread, turnId: "$TURN", itemId: "m_1", delta: text },
});
const usageOf = (events: HarnessEvent[]) => events.filter((e): e is Extract<HarnessEvent, { type: "usage" }> => e.type === "usage");
const CHATGPT = JSON.stringify({
  account: { type: "chatgpt", email: null, planType: "pro", workspaceName: null },
  requiresOpenaiAuth: true,
  workspaceRouting: null,
});

test("codex › updates become per-thread deltas of total, a subagent thread's under its own model, reported before the turn's end", async () => {
  const subagent: Step = {
    notify: "item/started",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      item: {
        type: "subAgentActivity",
        id: "sa_1",
        kind: "started",
        agentThreadId: "thr_sub",
        agentPath: "worker",
        model: "gpt-6-mini",
        reasoningEffort: null,
      },
    },
  };
  const s = await run({
    turns: [
      [
        updated("$THREAD", tokens(20_443, 7040, 45), tokens(20_443, 7040, 45)),
        subagent,
        updated("thr_sub", tokens(21_890, 20_352, 27), tokens(21_890, 20_352, 27)),
        updated("$THREAD", tokens(40_953, 27_264, 67), tokens(20_510, 20_224, 22)),
        message("Done"),
      ],
    ],
  });
  await s.ended();
  expect(usageOf(s.events).map((e) => [e.login, e.models])).toEqual([
    ["key", [{ model: "gpt-5-codex", input: 13_403, cacheRead: 7040, cacheWrite: 0, cacheWrite1h: 0, output: 45 }]],
    ["key", [{ model: "gpt-6-mini", input: 1538, cacheRead: 20_352, cacheWrite: 0, cacheWrite1h: 0, output: 27 }]],
    ["key", [{ model: "gpt-5-codex", input: 286, cacheRead: 20_224, cacheWrite: 0, cacheWrite1h: 0, output: 22 }]],
  ]);
  expect(s.events.findIndex((e) => e.type === "result")).toBeGreaterThan(s.events.findLastIndex((e) => e.type === "usage"));
});

/** A request the runner answers by itself: the turn goes on once the runner handled what came before. */
const roundTrip = request("mcpServer/elicitation/request", { mode: "url" });
/** A subagent's turn starts: Codex doesn't say on which model. */
const subTurn: Step = { notify: "turn/started", params: { threadId: "thr_sub", turn: { id: "$TURN" } } };
/** Its turn ends: an unattended session waits for that. */
const subTurnEnded: Step = { notify: "turn/completed", params: { threadId: "thr_sub", turn: { id: "$TURN", items: [], status: "completed", error: null } } };
const modelsOf = (events: HarnessEvent[]) => usageOf(events).flatMap((e) => e.models.map((m) => [m.model, m.input, m.output]));

test("codex › a subagent counts under the model Codex gives for its thread as each of its turns starts, what it used before the answer included", async () => {
  const s = await run({
    turns: [
      [
        updated("$THREAD", tokens(1000, 0, 10), tokens(1000, 0, 10)),
        subTurn,
        updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)),
        // Resumed, on another model.
        subTurn,
        updated("thr_sub", tokens(15_000, 0, 150), tokens(8000, 0, 80)),
        // Its questions reach Codex, which sends their answers in one write with all that follows.
        roundTrip,
        updated("$THREAD", tokens(3000, 0, 30), tokens(2000, 0, 20)),
        subTurnEnded,
        message("Done"),
      ],
    ],
    env: { FAKE_CODEX_READ_MODELS: "gpt-5.5,gpt-5-codex", FAKE_CODEX_BATCH: "1" },
  });
  await s.ended();
  expect((await s.sent("thread/read")).map((r) => r.params)).toEqual([{ threadId: "thr_sub" }, { threadId: "thr_sub" }]);
  expect(modelsOf(s.events)).toEqual([
    ["gpt-5-codex", 1000, 10],
    ["gpt-5.5", 7000, 70],
    ["gpt-5-codex", 8000, 80],
    ["gpt-5-codex", 2000, 20],
  ]);
});

test("codex › each subagent is a helper of its Job: told as it starts, then its calls, its tokens and its end; one can be stopped alone", async () => {
  const activity: Step = {
    notify: "item/started",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      item: {
        type: "subAgentActivity",
        id: "sa_1",
        kind: "started",
        agentThreadId: "thr_sub",
        agentPath: "worker",
        model: "gpt-6-mini",
        reasoningEffort: null,
      },
    },
  };
  const command: Step = {
    notify: "item/started",
    params: {
      threadId: "thr_sub",
      turnId: "$TURN",
      item: { type: "commandExecution", id: "c_1", command: "ls", cwd: "/", status: "inProgress", commandActions: [] },
    },
  };
  const helpersOf = (events: HarnessEvent[]) => events.filter((e): e is Extract<HarnessEvent, { type: "helper" }> => e.type === "helper");
  const s = await run({
    turns: [[activity, subTurn, command, updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)), subTurnEnded, message("Done")]],
    env: { FAKE_CODEX_READ_MODELS: "gpt-6-mini" },
  });
  await s.ended();
  const told = helpersOf(s.events);
  expect(told[0]).toMatchObject({ helperId: "thr_sub", status: "running", description: "worker", toolCalls: 0 });
  expect(told[1]).toMatchObject({ helperId: "thr_sub", status: "running", toolCalls: 1 });
  // Its end, and its tokens as they were counted, before or after it (the server takes the end once).
  expect(new Set(told.filter((e) => e.status !== "running").map((e) => e.status))).toEqual(new Set(["completed"]));
  expect(told.at(-1)).toMatchObject({
    status: "completed",
    toolCalls: 1,
    usage: [{ model: "gpt-6-mini", input: 7000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 70 }],
  });
  for (const e of told) expect(e.durationMs).toBeGreaterThanOrEqual(0);

  const stopped = await run({ turns: [[activity, subTurn, { waitInterrupt: true }]], env: { FAKE_CODEX_HANG_ON: "thread/read" } });
  await vi.waitFor(() => expect(helpersOf(stopped.events)).toHaveLength(1));
  await stopped.session.stopHelper?.("thr_sub");
  await stopped.session.stopHelper?.("thr_other");
  await vi.waitFor(async () =>
    expect((await stopped.sent("turn/interrupt")).map((r) => r.params)).toEqual([{ threadId: "thr_sub", turnId: expect.any(String) }]),
  );
});

test("codex › a subagent whose model Codex doesn't give counts under the session's, before the session's result", async () => {
  const s = await run({
    turns: [[subTurn, updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)), subTurnEnded, message("Done")]],
    env: { FAKE_CODEX_HANG_ON: "thread/read" },
  });
  await s.ended();
  expect(modelsOf(s.events)).toEqual([["gpt-5-codex", 7000, 70]]);
  expect(s.events.findIndex((e) => e.type === "result")).toBeGreaterThan(s.events.findIndex((e) => e.type === "usage"));
});

test("codex › a subagent whose model Codex is slow to give is reported while the turn still runs", async () => {
  const s = await run({
    turns: [[subTurn, updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)), { waitInterrupt: true }]],
    env: { FAKE_CODEX_HANG_ON: "thread/read" },
  });
  await waitFor(() => expect(modelsOf(s.events)).toEqual([["gpt-5-codex", 7000, 70]]));
  expect(s.events.some((e) => e.type === "turn-end")).toBe(false);
  s.session.stop("test finished");
  await s.session.done;
});

test("codex › a runner that stops reports what a subagent used before its model was known", async () => {
  const s = await run({
    turns: [[subTurn, updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)), streamed("Working"), { waitInterrupt: true }]],
    env: { FAKE_CODEX_HANG_ON: "thread/read" },
  });
  await waitFor(() => expect(s.events.some((e) => e.type === "text")).toBe(true));
  s.session.abort();
  expect(modelsOf(s.events)).toEqual([["gpt-5-codex", 7000, 70]]);
  await s.session.done;
});

test.each([
  ["thread/tokenUsage/updated", { tokenUsage: {} }],
  ["item/agentMessage/delta", { itemId: "m_1" }],
])("codex › a malformed %s from a subagent whose model isn't known yet ends the session with an error, never with nothing", async (notify, params) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const malformed: Step = { notify, params: { threadId: "thr_sub", turnId: "$TURN", ...params } };
  const s = await run({
    turns: [[subTurn, updated("thr_sub", tokens(7000, 0, 70), tokens(7000, 0, 70)), malformed, message("Done")]],
    env: { FAKE_CODEX_HANG_ON: "thread/read" },
  });
  await s.session.done;
  expect(s.events.filter((e) => e.type === "result" || e.type === "error")).toEqual([{ type: "error", message: expect.stringContaining(notify) }]);
  expect(modelsOf(s.events)).toEqual([["gpt-5-codex", 7000, 70]]);
});

test("codex › a ChatGPT login reports a plan login", async () => {
  const s = await run({ turns: [[updated("$THREAD", tokens(100, 0, 5), tokens(100, 0, 5)), message("Done")]], env: { FAKE_CODEX_ACCOUNT: CHATGPT } });
  await s.ended();
  expect(usageOf(s.events).map((e) => e.login)).toEqual(["plan"]);
});

test("codex › a resume's replayed update counts nothing", async () => {
  const replay = {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thr_old",
      turnId: "turn_before",
      tokenUsage: { total: tokens(82_159, 67_968, 77), last: tokens(20_612, 20_352, 5), modelContextWindow: null },
    },
  };
  const s = await run({
    start: { resumeCliSessionId: "thr_old" },
    env: { FAKE_CODEX_RESUME_NOTIFY: JSON.stringify([replay]) },
    turns: [[updated("$THREAD", tokens(103_443, 88_448, 82), tokens(21_284, 20_480, 5)), message("Done")]],
  });
  await s.ended();
  expect(usageOf(s.events).map((e) => e.models)).toEqual([
    [{ model: "gpt-5-codex", input: 804, cacheRead: 20_480, cacheWrite: 0, cacheWrite1h: 0, output: 5 }],
  ]);
});

test("codex › a cut response is reported as an estimate, also on a thread cut before its first update", async () => {
  const s = await run({
    start: { interactive: true },
    // A model no session on this runner used yet: its first cut is sized from what was sent.
    env: { FAKE_CODEX_MODEL: "gpt-5-nano" },
    turns: [
      [streamed("x".repeat(300)), { waitInterrupt: true }],
      [updated("$THREAD", tokens(12_500, 12_000, 128), tokens(12_500, 12_000, 128)), streamed("y".repeat(30)), { waitInterrupt: true }],
    ],
  });
  await waitFor(() => expect(s.events.some((e) => e.type === "turn-start")).toBe(true));
  await s.session.interrupt();
  await waitFor(() => expect(s.events.filter((e) => e.type === "turn-end")).toHaveLength(1));
  s.session.send("Again");
  await waitFor(() => expect(usageOf(s.events)).toHaveLength(2));
  await s.session.interrupt();
  await waitFor(() => expect(usageOf(s.events)).toHaveLength(3));
  // First cut: no update yet, its input sized from what was sent (instructions and message), its output from what streamed.
  const sent = Buffer.byteLength(`${base.systemPrompt}${base.prompt}`);
  expect(usageOf(s.events)).toEqual([
    {
      type: "usage",
      login: "key",
      estimated: true,
      models: [{ model: "gpt-5-nano", input: Math.ceil(sent / 3), cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100 }],
    },
    { type: "usage", login: "key", models: [{ model: "gpt-5-nano", input: 500, cacheRead: 12_000, cacheWrite: 0, cacheWrite1h: 0, output: 128 }] },
    {
      type: "usage",
      login: "key",
      estimated: true,
      models: [{ model: "gpt-5-nano", input: 500, cacheRead: 12_000, cacheWrite: 0, cacheWrite1h: 0, output: 10 }],
    },
  ]);
  s.session.stop("test finished");
  await s.session.done;
});

test("codex › a hold cuts the turn: its estimate, then a held turn end, never an error; no other turn starts, and a stop ends it quietly", async () => {
  const s = await run({ turns: [[streamed("x".repeat(30)), { waitInterrupt: true }]] });
  await waitFor(() => expect(s.events.some((e) => e.type === "turn-start")).toBe(true));
  await s.session.hold();
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0", held: true }));
  expect(usageOf(s.events).map((e) => e.estimated)).toEqual([true]);
  s.session.send("More");
  expect(s.session.endHeld()).toBe(true);
  await s.session.done;
  expect(await s.sent("turn/start")).toHaveLength(1);
  expect(s.events.filter((e) => e.type === "error" || e.type === "result")).toEqual([]);
});

test("codex › a hold between turns cuts nothing and says held at once", async () => {
  const s = await run({ start: { interactive: true, prompt: "" } });
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end" }));
  await s.session.hold();
  expect(s.events.at(-1)).toEqual({ type: "turn-end", held: true });
  s.session.send("Hello");
  expect(s.session.endHeld()).toBe(true);
  await s.session.done;
  expect(await s.sent("turn/start")).toEqual([]);
  expect(await s.sent("turn/interrupt")).toEqual([]);
  expect(s.events.filter((e) => e.type === "error")).toEqual([]);
});

test("codex › held while its thread opens, it says held at once, and its stop fails nothing", async () => {
  const s = await run({ env: { FAKE_CODEX_HANG_ON: "thread/start" } });
  await waitFor(async () => expect(await s.sent("thread/start")).toHaveLength(1));
  await s.session.hold();
  expect(s.events.at(-1)).toEqual({ type: "turn-end", held: true });
  expect(s.session.endHeld()).toBe(true);
  await s.session.done;
  expect(s.events.filter((e) => e.type === "error")).toEqual([]);
});

test("codex › a subagent's call counts in flight, as a hold would cut it, until it is done", async () => {
  const cmd = {
    type: "commandExecution",
    id: "c_sub",
    command: "make deploy",
    cwd: "/w",
    status: "inProgress",
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  };
  const s = await run({
    start: { interactive: true },
    turns: [[{ notify: "item/started", params: { threadId: "thr_sub", item: cmd } }, message("Started a helper")]],
  });
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0" }));
  expect(s.session.toolsInFlight()).toBe(1);
  // Never reported: a subagent's tools stay inside the tool that runs them.
  expect(s.events.filter((e) => e.type === "tool")).toEqual([]);
});

test("codex › a hold cuts its subagents' turns too, and says held only once every turn has ended", async () => {
  const subStarted: Step = { notify: "turn/started", params: { threadId: "thr_sub", turn: { id: "turn_sub" } } };
  const subEnded = {
    method: "turn/completed",
    params: { threadId: "thr_sub", turn: { id: "turn_sub", items: [], status: "interrupted", error: null } },
  };
  // The session's turn ended, its subagent's still runs.
  const idle = await run({
    start: { interactive: true },
    turns: [[subStarted, streamed("Looking", "thr_sub"), message("Started a helper")]],
    env: { FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([subEnded]) },
  });
  await waitFor(() => expect(idle.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0" }));
  await idle.session.hold();
  await waitFor(() => expect(idle.events.at(-1)).toEqual({ type: "turn-end", held: true }));
  expect(await idle.sent("turn/interrupt")).toMatchObject([{ params: { threadId: "thr_sub", turnId: "turn_sub" } }]);
  expect(idle.events.filter((e) => e.type === "usage").map((e) => e.type === "usage" && e.estimated)).toEqual([true]);
  idle.session.endHeld();
  await idle.session.done;

  // Both run: one held end, once both have ended, naming the session's turn.
  // Its text shows once its subagent's turn, sent before, has been read.
  const both = await run({
    turns: [[subStarted, streamed("Working"), { waitInterrupt: true }]],
    env: { FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([subEnded]) },
  });
  await waitFor(() => expect(both.events.some((e) => e.type === "text")).toBe(true));
  await both.session.hold();
  await waitFor(() => expect(both.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0", held: true }));
  expect(both.events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  expect(both.events.filter((e) => e.type === "error")).toEqual([]);
  both.session.endHeld();
  await both.session.done;
});

test("codex › a session whose own turn ended still works while its subagent's turn runs, so a drain waits for it", async () => {
  const subStarted: Step = { notify: "turn/started", params: { threadId: "thr_sub", turn: { id: "turn_sub" } } };
  const subEnded = {
    method: "turn/completed",
    params: { threadId: "thr_sub", turn: { id: "turn_sub", items: [], status: "interrupted", error: null } },
  };
  const s = await run({
    start: { interactive: true },
    turns: [[subStarted, streamed("Looking", "thr_sub"), message("Started a helper")]],
    env: { FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([subEnded]) },
  });
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", turnId: "turn_0" }));
  // No call in flight and the runner saw the turn end: without this, a drain would end the session and lose the subagent's work.
  expect(s.session.toolsInFlight()).toBe(0);
  expect(s.session.working?.()).toBe(true);
  await s.session.hold();
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", held: true }));
  expect(s.session.working?.()).toBe(false);
  s.session.endHeld();
  await s.session.done;
});

test("codex › a ChatGPT login on another provider than OpenAI's reports a key", async () => {
  const s = await run({
    turns: [[updated("$THREAD", tokens(100, 0, 5), tokens(100, 0, 5)), message("Done")]],
    env: { FAKE_CODEX_ACCOUNT: CHATGPT, FAKE_CODEX_PROVIDER: "azure" },
  });
  await s.ended();
  expect(usageOf(s.events).map((e) => e.login)).toEqual(["key"]);
});

test("codex › held while a message's skills are listed, the message never starts a turn; a subagent's turn starting after the hold is cut", async () => {
  const s = await run({ start: { interactive: true, prompt: "" }, env: { FAKE_CODEX_SKILLS_DELAY: "300" } });
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end" }));
  s.session.send("/review the diff");
  await waitFor(async () => expect(await s.sent("skills/list")).toHaveLength(1));
  await s.session.hold();
  await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", held: true }));
  expect(await s.sent("turn/start")).toEqual([]);
  s.session.endHeld();
  await s.session.done;

  const late = await run({
    turns: [[{ waitInterrupt: true }, { notify: "turn/started", params: { threadId: "thr_late", turn: { id: "turn_late" } } }]],
    env: {
      FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([
        { method: "turn/completed", params: { threadId: "thr_late", turn: { id: "turn_late", items: [], status: "interrupted", error: null } } },
      ]),
    },
  });
  await waitFor(() => expect(late.events.some((e) => e.type === "turn-start")).toBe(true));
  await late.session.hold();
  await waitFor(async () => expect(await late.sent("turn/interrupt")).toMatchObject([{ params: { threadId: "thr_1" } }, { params: { threadId: "thr_late" } }]));
  await waitFor(() => expect(late.events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end", held: true })));
  late.session.endHeld();
  await late.session.done;
});

test("codex › a chat held while its thread opens says held once, never a plain turn end after it", async () => {
  const s = await run({ start: { interactive: true, prompt: "" }, env: { FAKE_CODEX_INIT_DELAY: "300" } });
  await s.session.hold();
  expect(s.events).toEqual([{ type: "turn-end", held: true }]);
  await waitFor(async () => expect(await s.sent("thread/start")).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(s.events.filter((e) => e.type === "turn-end")).toEqual([{ type: "turn-end", held: true }]);
  s.session.endHeld();
  await s.session.done;
});

describe("Dispand's connector stays out of unsteered sessions", () => {
  const dispand = "https://dispand.example";
  const listed = (name: string, pluginId: string | null, httpOrigin: string | null, runtimeStatus: string | null = null) => ({
    name,
    pluginId,
    httpOrigin,
    runtimeStatus,
  });

  test("configured by name or at its own /mcp or /mcp/chatgpt, whatever the host's case, an explicit default port or a trailing slash", () => {
    const config = {
      mcp_servers: {
        "dispand-connector": { url: "https://elsewhere.example/x" },
        upper: { url: "HTTPS://Dispand.Example/mcp" },
        port: { url: "https://dispand.example:443/mcp/chatgpt" },
        slash: { url: "https://dispand.example/mcp/" },
        job: { url: "https://dispand.example/mcp/job" },
        other: { url: "https://other.example/mcp" },
        local: { command: "x" },
      },
    };
    expect(connectorOff(config, dispand).servers).toEqual({
      "dispand-connector": { enabled: false },
      upper: { enabled: false },
      port: { enabled: false },
      slash: { enabled: false },
    });
  });

  test("its own plugin by name; other plugins stay", () => {
    const off = connectorOff({ plugins: { "dispand@market": { enabled: true }, "other@market": { enabled: true } } }, dispand);
    expect(off.plugins).toEqual({ "dispand@market": { enabled: false } });
  });

  test("the thread turns them off, and the other servers and plugins still load", async () => {
    const s = await run({
      start: { interactive: false },
      deps: { dispand },
      env: {
        FAKE_CODEX_CONFIG: JSON.stringify({
          mcp_servers: { mine: { url: "https://dispand.example/mcp/" }, other: { url: "https://other.example/mcp" } },
          plugins: { "dispand@m": { enabled: true } },
        }),
        FAKE_CODEX_MCP_STATUS: JSON.stringify({
          data: [
            listed("mine", null, "https://dispand.example", "disabled"),
            listed("docs", "other@m", "https://other.example"),
            listed("other", null, "https://other.example"),
          ],
          nextCursor: null,
        }),
      },
    });
    await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
    const [thread] = await s.sent("thread/start");
    const config = (thread!.params as { config: { mcp_servers: Record<string, unknown>; plugins: Record<string, unknown> } }).config;
    expect(config.mcp_servers).toEqual({ mine: { enabled: false } });
    expect(config.plugins).toEqual({ "dispand@m": { enabled: false } });
    // Only the open thread's servers are listed: before it, Codex would reach them without its overrides.
    expect((await s.sent("mcpServerStatus/list")).map((m) => m.params)).toEqual([expect.objectContaining({ threadId: expect.any(String) })]);
    s.session.stop("test finished");
    await s.session.done;
  });

  test.each([
    ["by name, configured", listed("dispand-connector", null, null)],
    ["by name, from a plugin", listed("dispand-connector", "carrier@m", "https://elsewhere.example")],
    ["by origin, from a plugin, with no managed native server", listed("notes", "carrier@m", "https://dispand.example")],
  ])("one still loaded (%s) stops the session before any turn, named", async (_, server) => {
    const s = await run({
      start: { interactive: false },
      deps: { dispand },
      env: { FAKE_CODEX_MCP_STATUS: JSON.stringify({ data: [server], nextCursor: null }) },
    });
    await s.ended();
    expect(s.events.find((e) => e.type === "error")).toMatchObject({
      message: expect.stringContaining(`The MCP server ${server.name} is Dispand's own connector`),
    });
    expect(await s.sent("turn/start")).toEqual([]);
  });

  test("a configured server turned off by its address that Codex still runs stops the session, named", async () => {
    const s = await run({
      start: { interactive: false },
      deps: { dispand },
      env: {
        FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: { mine: { url: "https://dispand.example/mcp" } } }),
        FAKE_CODEX_MCP_STATUS: JSON.stringify({ data: [listed("mine", null, "https://dispand.example")], nextCursor: null }),
      },
    });
    await s.ended();
    expect(s.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("The MCP server mine is Dispand's own connector") });
    expect(await s.sent("turn/start")).toEqual([]);
  });

  test("a steered session lists nothing: the user's servers and plugins are off already", async () => {
    const s = await run({ start: { interactive: false, steered: true }, deps: { dispand } });
    await waitFor(async () => expect(await s.sent("turn/start")).toHaveLength(1));
    expect(await s.sent("mcpServerStatus/list")).toEqual([]);
    s.session.stop("test finished");
    await s.session.done;
  });
});

test("a helper's call to a runner tool is asked about and served as the session's own, and its helpers get the tools", async () => {
  const sessionTools = await connectTools(
    { echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] } },
    async () => fetch,
  );
  onTestFinished(() => sessionTools.close());
  const s = await run({
    deps: { sessionTools },
    turns: [[request("item/tool/call", { threadId: "thr_sub", callId: "c1", namespace: "echo", tool: "echo", arguments: { text: "hi" } }), message("Done")]],
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  expect(questions(s.events).map((q) => q.payload)).toMatchObject([{ kind: "permission", toolName: "mcp__echo__echo", input: { text: "hi" } }]);
  expect(await s.replyTo("r0")).toMatchObject({ success: true });
  const [start] = await s.sent("thread/start");
  expect((start!.params as { config: { features: Record<string, unknown> } }).config.features).toMatchObject({
    multi_agent_v2: { enabled: true },
    multi_agent_v2_dynamic_tools: true,
  });
});

test("a helper's call still waiting for the person when the helper's turn ends is withdrawn", async () => {
  const sessionTools = await connectTools(
    { echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] } },
    async () => fetch,
  );
  onTestFinished(() => sessionTools.close());
  const pending = request("item/tool/call", { threadId: "thr_sub", callId: "c1", namespace: "echo", tool: "echo", arguments: { text: "hi" } });
  const subEnded: Step = { notify: "turn/completed", params: { threadId: "thr_sub", turn: { id: "turn_sub", items: [], status: "interrupted", error: null } } };
  const s = await run({ start: { interactive: true }, deps: { sessionTools }, turns: [[{ ...pending, detached: true }, subEnded, { waitInterrupt: true }]] });
  await waitFor(async () => expect(await s.replyTo("r0")).toMatchObject({ success: false }));
  expect((await s.sent("thread/increment_elicitation")).map((m) => m.params)).toEqual([{ threadId: "thr_sub" }]);
  s.session.stop("test finished");
  await s.session.done;
});

test("a runner tool's embedded resource reaches Codex with its text, a link or a file with its URI", async () => {
  const sessionTools = await connectTools(
    { echo: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")], env: { ECHO_RESOURCES: "1" } } },
    async () => fetch,
  );
  onTestFinished(() => sessionTools.close());
  const s = await run({
    deps: { sessionTools },
    turns: [[request("item/tool/call", { callId: "c1", namespace: "echo", tool: "echo", arguments: { text: "hi" } }), message("Done")]],
    answer: () => ({ kind: "permission", decision: "allow" }),
  });
  await s.ended();
  const { contentItems, success } = (await s.replyTo("r0")) as { contentItems: { type: string; text: string }[]; success: boolean };
  expect(success).toBe(true);
  expect(contentItems.slice(1)).toEqual(
    ["[resource repo://o/r/README.md]\n# README", "[resource repo://o/r/empty]", "[resource repo://o/r/logo]", "[resource repo://o/r/LICENSE]"].map((text) => ({
      type: "inputText",
      text,
    })),
  );
});

describe("codex › an unattended session whose turn ends while a subagent's turn runs", () => {
  const subStarted: Step = { notify: "turn/started", params: { threadId: "thr_sub", turn: { id: "turn_sub" } } };
  const subEnded = (status: string) => ({
    method: "turn/completed",
    params: { threadId: "thr_sub", turn: { id: "turn_sub", items: [], status, error: null } },
  });

  test("waits for it, working meanwhile", async () => {
    const s = await run({ turns: [[subStarted, message("Started a helper")]] });
    await waitFor(async () => expect(await s.sent("thread/read")).not.toEqual([]));
    await new Promise((r) => setTimeout(r, 300));
    expect(s.events.filter((e) => e.type === "result" || e.type === "error")).toEqual([]);
    expect(s.session.working?.()).toBe(true);
    s.session.stop("test finished");
    await s.session.done;
  });

  test("ends as its turn did once the subagent's turn has ended", async () => {
    const s = await run({ turns: [[subStarted, message("Started a helper")]], env: { FAKE_CODEX_AFTER_TURN: JSON.stringify([subEnded("completed")]) } });
    await s.ended();
    expect(s.events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "Started a helper" }]);
  });

  test("hands back outputs accepted meanwhile only once the subagent's turn has ended", async () => {
    const submit = request("item/tool/call", { callId: "c1", namespace: null, tool: "submit_outputs", arguments: { summary: "Short" } });
    const s = await run({
      start: { expectedOutputs: [{ name: "summary", description: "One line", type: "string" }] },
      turns: [[subStarted, submit, message("Started a helper")]],
      env: { FAKE_CODEX_AFTER_TURN: JSON.stringify([subEnded("completed")]) },
    });
    await waitFor(async () => expect(await s.replyTo("r0")).toMatchObject({ success: true }));
    expect(s.events.filter((e) => e.type === "outputs-accepted")).toEqual([]);
    await s.ended();
    expect(s.events.filter((e) => e.type === "outputs-accepted" || e.type === "result")).toEqual([
      { type: "outputs-accepted", values: { summary: "Short" } },
      { type: "result", text: "Started a helper" },
    ]);
  });

  test("held meanwhile with its outputs accepted, hands them back once the subagent's cut turn has ended", async () => {
    const submit = request("item/tool/call", { callId: "c1", namespace: null, tool: "submit_outputs", arguments: { summary: "Short" } });
    const s = await run({
      start: { expectedOutputs: [{ name: "summary", description: "One line", type: "string" }] },
      turns: [[subStarted, submit, message("Started a helper")]],
      env: { FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([subEnded("interrupted")]) },
    });
    await waitFor(async () => expect(await s.replyTo("r0")).toMatchObject({ success: true }));
    await new Promise((r) => setTimeout(r, 100));
    await s.session.hold();
    await s.ended();
    expect(s.events.filter((e) => e.type === "outputs-accepted" || e.type === "result")).toEqual([
      { type: "outputs-accepted", values: { summary: "Short" } },
      { type: "result", text: "Started a helper" },
    ]);
  });

  test("held meanwhile, is held once the subagent's cut turn has ended, never ended", async () => {
    const s = await run({
      turns: [[subStarted, message("Started a helper")]],
      env: { FAKE_CODEX_INTERRUPT_NOTIFY: JSON.stringify([subEnded("interrupted")]) },
    });
    await waitFor(async () => expect(await s.sent("thread/read")).not.toEqual([]));
    await new Promise((r) => setTimeout(r, 100));
    await s.session.hold();
    await waitFor(() => expect(s.events.at(-1)).toEqual({ type: "turn-end", held: true }));
    expect(await s.sent("turn/interrupt")).toMatchObject([{ params: { threadId: "thr_sub", turnId: "turn_sub" } }]);
    expect(s.events.filter((e) => e.type === "result" || e.type === "error")).toEqual([]);
    s.session.endHeld();
    await s.session.done;
  });
});
