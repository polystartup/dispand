import { AbortError, type CanUseTool, type HookCallback, type McpServerConfig, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSessionStart } from "@dispand/runner-protocol";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { permissionBoundary } from "./boundary.ts";
import { type ClaudeDeps, type ClaudeState, CLI_TOOLS, claudeOptions, readToEnd, turnEnded } from "./claude.ts";
import { asRun } from "./native-permissions.ts";
import { toolPolicy } from "./tool-policy.ts";
import { PLANS_DIR } from "./workdir.ts";

const start: ClaudeSessionStart = {
  sessionId: "ses_1",
  harness: "claude-code",
  cwd: { mode: "per-run", runKey: "run_1" },
  systemPrompt: "You write summaries.",
  prompt: "Summarize",
  expectedOutputs: [{ name: "summary", description: "One line", type: "string" }],
  interactive: true,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
};
const cwd = "/runs/run_1";

/** The options a session with `over` and `deps` hands the SDK, with what it passed in to compare against. */
function optionsFor(over: Partial<ClaudeSessionStart> = {}, deps: ClaudeDeps = {}, roots: { pluginRoots?: string[]; nativePlugins?: string[] } = {}) {
  const s = { ...start, ...over } as ClaudeSessionStart;
  const tools = toolPolicy(s, { harness: "claude-code", bypass: s.permissionMode === "bypassPermissions", forbidden: [] });
  const given = {
    queryAbort: new AbortController(),
    sdkServers: { dispand: { type: "stdio", command: "true" } } as Record<string, McpServerConfig>,
    canUseTool: vi.fn() as unknown as CanUseTool,
    hook: vi.fn() as unknown as HookCallback,
  };
  const options = claudeOptions({
    start: s,
    cwd,
    deps,
    pluginRoots: roots.pluginRoots ?? [],
    nativePlugins: roots.nativePlugins ?? [],
    boundary: permissionBoundary(cwd, "/nowhere", {}, []),
    tools,
    ...given,
  });
  return { options, given, tools };
}

test.each([
  ["default", "default"],
  ["acceptEdits", "acceptEdits"],
  ["plan", "plan"],
  // Dispand's broker implements bypass itself: the CLI's own would skip the managed MCP checks.
  ["bypassPermissions", "default"],
] as const)("in %s mode the CLI gets permission mode %s, the user's settings and the session's callbacks", (mode, cliMode) => {
  const { options, given, tools } = optionsFor({ permissionMode: mode });
  expect(options.permissionMode).toBe(cliMode);
  expect(options.cwd).toBe(cwd);
  expect(options.abortController).toBe(given.queryAbort);
  expect(options.settingSources).toEqual(["user"]);
  expect(options.tools).toEqual(CLI_TOOLS);
  expect(options).not.toHaveProperty("strictMcpConfig");
  expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: start.systemPrompt });
  expect(options.includePartialMessages).toBe(true);
  expect(options.forwardSubagentText).toBe(true);
  expect(options.mcpServers).toBe(given.sdkServers);
  expect(options.canUseTool).toBe(given.canUseTool);
  expect(options.hooks).toEqual({ PreToolUse: [{ hooks: [given.hook] }] });
  expect(options.disallowedTools).toEqual(tools.disabled());
  expect(options.settings).toMatchObject({
    plansDirectory: PLANS_DIR,
    disableSkillShellExecution: true,
    disableClaudeAiConnectors: true,
    disableRemoteControl: true,
    crossSessionInbound: "refuse",
    autoMemoryEnabled: false,
  });
  expect(options.extraArgs).toEqual({ "no-chrome": null });
  for (const absent of ["resume", "model", "plugins", "env", "pathToClaudeCodeExecutable"]) expect(options).not.toHaveProperty(absent);
});

test.each(["acceptEdits", "plan", "bypassPermissions"] as const)(
  "a steered start in %s mode runs in default mode, with no settings of the user's and only its servers, its tools kept",
  (mode) => {
    const steered = asRun({ ...start, permissionMode: mode, steered: true }) as ClaudeSessionStart;
    const { options } = optionsFor(steered);
    expect(options.permissionMode).toBe("default");
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.tools).toEqual(CLI_TOOLS);
    expect(options).not.toHaveProperty("plugins");
  },
);

test.each(["default", "bypassPermissions"] as const)(
  "a restricted start in %s mode gets no settings of the user's, no built-in tool, only its servers and no advisor",
  (mode) => {
    const { options } = optionsFor({ permissionMode: mode, restricted: true }, { env: { PATH: "/bin" } });
    expect(options.permissionMode).toBe("default");
    expect(options.settingSources).toEqual([]);
    expect(options.tools).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.env).toEqual({ PATH: "/bin", CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" });
  },
);

test("a container worker's session gets SendMessage and Workflow with as many workflow agents at once as it starts; a personal or restricted one doesn't", () => {
  const launch = (() => {
    throw new Error("not launched here");
  }) as unknown as NonNullable<ClaudeDeps["launch"]>;
  const env = { PATH: "/bin" };
  const { options } = optionsFor({}, { env, launch });
  expect(options.tools).toEqual([...CLI_TOOLS, "SendMessage", "Workflow"]);
  expect(options.settings).not.toHaveProperty("workflowSizeGuideline");
  expect(options.env).toEqual({ ...env, CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "100" });
  for (const over of [{ grant: { id: "grant_1", enrollmentId: "enr_1", ttlMs: 60_000 } }, { restricted: true }] as Partial<ClaudeSessionStart>[]) {
    const other = optionsFor(over, { env, launch }).options;
    expect(other.tools).not.toContain("Workflow");
    expect(other.tools).not.toContain("SendMessage");
    expect(other.env ?? {}).not.toHaveProperty("CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS");
  }
  // On the machine itself: neither.
  expect(optionsFor({}, { env }).options.tools).toEqual(CLI_TOOLS);
});

test("a resumed session gets its CLI session and model, the environment given, and the signed-in binary", () => {
  const env = { PATH: "/bin" };
  const { options } = optionsFor({ resumeCliSessionId: "cli-0", model: "claude-model" }, { env, claudePath: "/opt/claude" });
  expect(options.resume).toBe("cli-0");
  expect(options.model).toBe("claude-model");
  expect(options.env).toBe(env);
  expect(options.pathToClaudeCodeExecutable).toBe("/opt/claude");
  // An agent left on the CLI's default sends no model: the CLI's own default, whichever version it is, applies.
  expect(optionsFor({}).options).not.toHaveProperty("model");
});

test("skill packages load without their MCP servers, then native plugins whole", () => {
  const { options } = optionsFor({}, {}, { pluginRoots: ["/p/skills"], nativePlugins: ["/p/native"] });
  expect(options.plugins).toEqual([
    { type: "local", path: "/p/skills", skipMcpDiscovery: true },
    { type: "local", path: "/p/native" },
  ]);
});

type Result = Extract<SDKMessage, { type: "result" }>;
const result = (fields: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", result: "done", session_id: "cli-1", ...fields }) as Result;

/** A turn's end with the session in `state`, `waiting` messages unanswered and a steer on its way or not. */
function ending(over: { state?: Partial<ClaudeState>; waiting?: number; steering?: boolean } = {}) {
  const state: ClaudeState = {
    finished: false,
    reportedTurnId: "turn_1",
    interrupted: false,
    turnAbort: new AbortController(),
    held: false,
    tasks: new Set(),
    tasksEndedAt: undefined,
    awaited: new Set(),
    drains: 0,
    deferredEnd: undefined,
    cliTurn: false,
    askedWhileSteering: false,
    approval: null,
    ...over.state,
  };
  const input = {
    answered: vi.fn(),
    steersTaken: vi.fn(),
    steering: () => over.steering ?? false,
    steersQueued: vi.fn(),
    waiting: () => over.waiting ?? 0,
    inCli: () => over.waiting ?? 0,
  };
  const outcome = { turnEnded: vi.fn() };
  return { state, input, outcome, ctx: { state, input, outcome } };
}

test.each([
  ["a result", result(), {}, { interrupted: false, text: "done", queued: false }],
  [
    "a success with is_error",
    result({ is_error: true, result: "API error" }),
    {},
    { interrupted: false, error: "API error", text: "API error", queued: false },
  ],
  [
    "an error result",
    result({ subtype: "error_during_execution", errors: ["one", "two"] }),
    {},
    { interrupted: false, error: "one; two", text: "", queued: false },
  ],
  [
    "an error result without errors",
    result({ subtype: "error_max_turns", errors: [] }),
    {},
    { interrupted: false, error: "error_max_turns", text: "", queued: false },
  ],
  ["a turn interrupted from here", result(), { state: { interrupted: true } }, { interrupted: true, text: "done", queued: false }],
  ["a turn aborted mid-stream", result({ terminal_reason: "aborted_streaming" }), {}, { interrupted: true, text: "done", queued: false }],
  ["a turn with messages still waiting", result(), { waiting: 2 }, { interrupted: false, text: "done", queued: true }],
  [
    "an interrupted turn a steer was on its way to",
    result({ terminal_reason: "aborted_tools" }),
    { state: { interrupted: true }, steering: true },
    { interrupted: true, text: "done", queued: false },
  ],
  [
    "a turn a steer cut after a question",
    result({ terminal_reason: "aborted_tools" }),
    { state: { askedWhileSteering: true }, steering: true },
    { interrupted: true, text: "done", queued: false },
  ],
] as const)("%s ends the turn as the outcome's turn end", (_name, msg, over, expected) => {
  const { state, input, outcome, ctx } = ending(over);
  turnEnded(msg, ctx);
  expect(outcome.turnEnded).toHaveBeenCalledExactlyOnceWith(expected);
  expect(input.answered).toHaveBeenCalledWith(msg);
  expect(input.steersQueued).toHaveBeenCalledOnce();
  expect(state).toMatchObject({ reportedTurnId: undefined, interrupted: false, askedWhileSteering: false });
});

test("a turn a steer cut, with no question asked meanwhile, goes on: no turn end, its questions withdrawn", () => {
  const { state, input, outcome, ctx } = ending({ steering: true, waiting: 1 });
  const cut = state.turnAbort;
  turnEnded(result({ terminal_reason: "aborted_tools", user_message_uuids: ["u1"] }), ctx);
  expect(outcome.turnEnded).not.toHaveBeenCalled();
  expect(input.steersQueued).not.toHaveBeenCalled();
  expect(input.steersTaken).toHaveBeenCalledWith(["u1"]);
  expect(cut.signal.aborted).toBe(true);
  expect(state.turnAbort).not.toBe(cut);
  expect(state.turnAbort.signal.aborted).toBe(false);
  expect(state.reportedTurnId).toBe("turn_1");
});

test("a turn's end settles a pending approval as not approved and leaves none for the next turn", async () => {
  const settle = vi.fn();
  const { state, ctx } = ending({ state: { approval: { answered: new Promise<boolean>(() => {}), settle } } });
  turnEnded(result(), ctx);
  expect(settle).toHaveBeenCalledWith(false);
  expect(state.approval).toBeNull();
});

const WHY_SUFFIX = ": the runner's log says why";

/** Yields `messages`, then throws `end.thrown` if given: an Error or not, as the SDK may. */
async function* stream(messages: SDKMessage[], end?: { thrown: unknown }): AsyncGenerator<SDKMessage> {
  for (const msg of messages) yield msg;
  if (end) throw end.thrown;
}

test.each([
  ["once the input is closed, is no error", { closed: true }, null],
  ["with the input still open, is the CLI exiting early", { closed: false }, "the CLI exited before the session finished"],
  [
    "with an error, ends the session with its kind's sentence, never its words",
    { closed: false, end: new Error("Claude Code process exited with code 1: /srv/dispand-state/cli/run_a/.claude: permission denied") },
    "Claude Code stopped with an error: the runner's log says why",
  ],
  [
    "killed (as by its worker's memory limit), says so",
    { closed: false, end: new Error("Claude Code process exited with code 137") },
    "Claude Code was stopped by its worker, most likely past the runner's memory limit for a session (workerLimits)",
  ],
  [
    "with something thrown that isn't an error, ends the session too",
    { closed: true, end: "gone" },
    "Claude Code stopped with an error: the runner's log says why",
  ],
] as const)("the CLI's stream ending %s", async (_name, how, message) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const read = vi.fn();
  const finish = vi.fn();
  const input = { isClosed: () => how.closed, close: vi.fn() };
  const questions = { endAll: vi.fn() };
  const messages = [result(), result({ result: "again" })];
  await readToEnd({
    q: stream(messages, "end" in how ? { thrown: how.end } : undefined),
    read,
    input,
    questions,
    finish,
    sessionId: "ses_1",
    state: { held: false, finished: false },
  });
  expect(read.mock.calls).toEqual(messages.map((msg) => [msg]));
  if (message === null) expect(finish).not.toHaveBeenCalled();
  else expect(finish).toHaveBeenCalledExactlyOnceWith({ type: "error", message });
  expect(input.close).toHaveBeenCalledOnce();
  expect(questions.endAll).toHaveBeenCalledOnce();
  // What it threw stays in the runner's log.
  if ("end" in how)
    expect(logged).toHaveBeenCalledWith(
      `dispand-runner: session ses_1: ${message?.endsWith(WHY_SUFFIX) ? message.slice(0, -WHY_SUFFIX.length) : message}:`,
      how.end instanceof Error ? how.end.message : how.end,
    );
});

test("held and stopped, the SDK's throw once the input closes after the cut turn's error result fails nothing", async () => {
  const finish = vi.fn();
  const input = { isClosed: () => true, close: vi.fn() };
  const run = (held: boolean) =>
    readToEnd({
      q: stream([result({ subtype: "error_during_execution" })], { thrown: new Error("returned an error result") }),
      read: vi.fn(),
      input,
      questions: { endAll: vi.fn() },
      finish,
      sessionId: "ses_1",
      state: { held, finished: false },
    });
  await run(true);
  expect(finish).not.toHaveBeenCalled();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  await run(false);
  expect(finish).toHaveBeenCalledOnce();
});

test("once the session has its last event, the SDK's abort is no failure and is not logged; any other error still is", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const run = (thrown: unknown) => {
    const finish = vi.fn();
    const done = readToEnd({
      q: stream([result()], { thrown }),
      read: vi.fn(),
      input: { isClosed: () => false, close: vi.fn() },
      questions: { endAll: vi.fn() },
      finish,
      sessionId: "ses_1",
      state: { held: false, finished: true },
    });
    return done.then(() => finish);
  };
  expect(await run(new AbortError("Operation aborted"))).not.toHaveBeenCalled();
  expect(logged).not.toHaveBeenCalled();
  // A terminal write that failed (a full disk) is an error of its own: it stays in the log.
  expect(await run(new Error("ENOSPC"))).toHaveBeenCalledOnce();
  expect(logged).toHaveBeenCalledWith("dispand-runner: session ses_1: Claude Code stopped with an error:", "ENOSPC");
});

test("Dispand's connector is denied by name, by its own addresses and as the user's plugins bring it, and its plugin is off by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-config-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "settings.json"), JSON.stringify({ enabledPlugins: { "dispand@market": true, "other@market": true, "other@second": true } }));
  const deps = { env: { CLAUDE_CONFIG_DIR: dir }, dispand: "https://dispand.example" };
  const { options } = optionsFor({}, deps);
  expect(options.settings).toMatchObject({
    deniedMcpServers: [
      { serverName: "dispand-connector" },
      { serverName: "plugin:dispand:dispand-connector" },
      { serverName: "plugin:other:dispand-connector" },
      { serverUrl: "https://dispand.example/mcp" },
      { serverUrl: "https://dispand.example/mcp/chatgpt" },
    ],
    // Only Dispand's: the other plugins still load.
    enabledPlugins: { "dispand@market": false },
  });
  // Steered: no user settings load, so none are read.
  const { options: steered } = optionsFor({ steered: true }, deps);
  expect(steered.settings).toMatchObject({
    deniedMcpServers: [{ serverName: "dispand-connector" }, { serverUrl: "https://dispand.example/mcp" }, { serverUrl: "https://dispand.example/mcp/chatgpt" }],
    enabledPlugins: {},
  });
});
