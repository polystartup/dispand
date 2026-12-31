import type { McpServerConfig, Options, PermissionUpdate, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { consultAnswer, consultFailure, MAX_ANSWERED } from "@dispand/runner-protocol";
import type { Answer, ClaudeSessionStart as SessionStart, HarnessEvent } from "@dispand/runner-protocol";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { BypassRefused, type ClaudeDeps, type ClaudeSession, DISPAND_TOOL_TIMEOUT_MS, pluginFailure, startClaudeSession, TASK_WAKE_MS } from "./claude.ts";
import { cutTurn, mainCall, resultWith, resumedTurn, subagentTurn, threeCalls } from "./fixtures/claude-usage.ts";
import { MAX_WAITING_BYTES, MIN_WAITING_BYTES } from "./outcome.ts";
import type { ClaudeTotals } from "./usage.ts";
import { claudeEnv } from "./config.ts";
import { TOOL_SHAPES } from "./boundary.ts";
import { ambiguousServerError, connectorLoadedError, reservedTakenError } from "./mcp.ts";
import { TOOL_DISABLED } from "./tool-policy.ts";

/** `text` with each data block's random tag masked by order of first use (`@dispand/runner-protocol`'s `data-block.ts`): a block closed by another tag differs. */
function untagged(text: string): string {
  const seen = new Map<string, number>();
  return text.replaceAll(/data-[0-9a-f]{32}/g, (tag) => `data-tag-${seen.get(tag) ?? (seen.set(tag, seen.size + 1), seen.size)}`);
}

// Keeps the real SDK but exposes the in-process MCP server's tools, so a fake query can call them.
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...sdk,
    createSdkMcpServer: (o: Parameters<typeof sdk.createSdkMcpServer>[0]) => ({ ...sdk.createSdkMcpServer(o), tools: o.tools }),
  };
});

type ToolDef = { name: string; handler: (args: Record<string, string>, extra: unknown) => Promise<{ content: { text: string }[] }> };

type Io = {
  options: Options;
  /** The next user message's text, or null once the runner closed the input. */
  next: () => Promise<string | null>;
  /** Calls the `dispand` MCP server's tool, as the CLI would. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** Settles once the runner called `interrupt()`. */
  interrupted: Promise<void>;
  /** How many times the runner called `interrupt()`. */
  interrupts: () => number;
  /** The background tasks the runner stopped, and a promise settled at the first. */
  stopped: string[];
  stoppedOne: Promise<void>;
  /** The uuids of the user messages read so far, in order. */
  uuids: string[];
  /** For each message read, whether it came marked `client_composed` (delivered as written). */
  composed: boolean[];
  /** For each message read, its priority (none: the CLI's default). */
  priorities: (string | undefined)[];
};

/** A stand-in for the SDK's `query`: the script plays the CLI's side. */
/** The commands the fake CLI reports, as `supportedCommands()` does (built-ins flagged). */
const COMMANDS = [
  { name: "config", description: "", argumentHint: "", builtin: true },
  { name: "update-config", description: "", argumentHint: "", builtin: true },
  { name: "superpowers:brainstorming", description: "", argumentHint: "" },
  { name: "my-command", description: "", argumentHint: "", aliases: ["mc", "config"] },
  // A custom command that takes a built-in's name.
  { name: "update-config", description: "", argumentHint: "" },
];

function fakeQuery(
  script: (io: Io) => AsyncGenerator<SDKMessage>,
  mcp: {
    errors?: Record<string, string>;
    set?: Record<string, unknown>[];
    status?: { name: string; status: string }[];
    /** What `accountInfo()` answers: by default, no subscription. */
    account?: Record<string, unknown>;
  } = {},
) {
  const calls: Options[] = [];
  const fn = ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => {
    calls.push(options!);
    const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    let onInterrupt!: () => void;
    const interrupted = new Promise<void>((resolve) => (onInterrupt = resolve));
    const uuids: string[] = [];
    const composed: boolean[] = [];
    const priorities: (string | undefined)[] = [];
    let interrupts = 0;
    const stopped: string[] = [];
    let onStop!: () => void;
    const stoppedOne = new Promise<void>((resolve) => (onStop = resolve));
    const io: Io = {
      stopped,
      stoppedOne,
      priorities,
      interrupted,
      interrupts: () => interrupts,
      uuids,
      composed,
      options: options!,
      next: async () => {
        // An aborted query reads nothing more, as the CLI ends.
        const aborted = options!.abortController?.signal;
        const r = await Promise.race([
          input.next(),
          new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
            if (aborted?.aborted) resolve({ done: true, value: undefined });
            aborted?.addEventListener("abort", () => resolve({ done: true, value: undefined }));
          }),
        ]);
        if (!r.done && r.value.uuid) uuids.push(r.value.uuid);
        if (!r.done) composed.push(r.value.client_composed === true);
        if (!r.done) priorities.push(r.value.priority);
        return r.done ? null : String(r.value.message.content);
      },
      callTool: async (name, args) => {
        const server = options!.mcpServers!.dispand as unknown as { tools: ToolDef[] };
        const def = server.tools.find((t) => t.name === name)!;
        return (await def.handler(args as Record<string, string>, {})).content.map((c) => c.text).join("");
      },
    };
    return Object.assign(script(io), {
      supportedCommands: async () => COMMANDS,
      accountInfo: async () => mcp.account ?? {},
      mcpServerStatus: async () => mcp.status ?? [],
      setMcpServers: async (servers: Record<string, unknown>) => {
        mcp.set?.push(servers);
        return { added: Object.keys(servers), removed: [], errors: mcp.errors ?? {} };
      },
      stopTask: vi.fn(async (id: string) => {
        stopped.push(id);
        onStop();
      }),
      interrupt: vi.fn(async () => {
        interrupts += 1;
        onInterrupt();
        return undefined;
      }),
    });
  };
  return { query: fn as unknown as typeof query, calls };
}

const start: SessionStart = {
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

const init = { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
const result = (text = "done") => ({ type: "result", subtype: "success", result: text, session_id: "cli-1" }) as SDKMessage;
const delta = (text: string) =>
  ({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } }) as SDKMessage;
/** The third argument of `canUseTool`. */
const ctx = (suggestions?: PermissionUpdate[]) => ({ signal: new AbortController().signal, toolUseID: "tu_1", requestId: "req_1", suggestions });

test("native turn evidence starts each turn once, before its text, without treating queued input as running", async () => {
  let begin!: () => void;
  const gate = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    await gate;
    yield init;
    yield {
      type: "system",
      subtype: "session_state_changed",
      state: "running",
      session_id: "cli-1",
      uuid: "00000000-0000-0000-0000-000000000001",
    };
    yield delta("First");
    yield result();
    await next();
    yield init;
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  expect(events).toEqual([]);
  begin();
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(events).toEqual([
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    { type: "text", delta: "First" },
    expect.objectContaining({ type: "turn-end" }),
  ]);
  session.send("Next");
  await vi.waitFor(() => expect(events.filter((event) => event.type === "turn-end")).toHaveLength(2));
  expect(events.filter((event) => event.type === "turn-start" || event.type === "turn-end")).toEqual([
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    expect.objectContaining({ type: "turn-end" }),
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    expect.objectContaining({ type: "turn-end" }),
  ]);
  const starts = events.filter((event) => event.type === "turn-start");
  const ends = events.filter((event) => event.type === "turn-end");
  expect(starts[0]!.turnId).not.toBe(starts[1]!.turnId);
  expect(ends.map((event) => event.turnId)).toEqual(starts.map((event) => event.turnId));
  session.close();
  await session.done;
});

test("saved native rules pass the boundary first and never become SDK wildcard settings", async () => {
  const hooks: unknown[] = [];
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const hook = options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!;
    for (const [tool_name, tool_input] of [
      ["Bash", { command: "npm test" }],
      ["Bash", { command: "npm test && curl x" }],
      ["Edit", { file_path: "/work/.claude/settings.json" }],
      ["Edit", { file_path: "/outside/note.md" }],
      ["Edit", { file_path: "/work/note.md" }],
      ["Bash", { command: "rm x" }],
    ] as const) {
      hooks.push(await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: "/work" } as never, "tu", { signal: new AbortController().signal }));
    }
    decisions.push(await options.canUseTool!("Bash", { command: "npm test" }, ctx()));
    decisions.push(await options.canUseTool!("Bash", { command: "npm test && curl x" }, ctx()));
    yield result();
  });
  const { session, events } = run(
    {
      ...start,
      interactive: false,
      expectedOutputs: [],
      jobToken: "dj_test",
      rules: { allow: ["Bash(npm test:*)", "Edit", "mcp__mail__send_email", "Read(//etc/**)"], deny: ["Bash(rm x)"] },
    },
    fake.query,
    () => ({ kind: "permission", decision: "deny" }),
  );
  await session.done;
  expect(hooks.map((value) => (value as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision)).toEqual([
    "allow",
    "ask",
    "deny",
    "deny",
    "allow",
    "deny",
  ]);
  expect(decisions).toMatchObject([{ behavior: "allow" }, { behavior: "deny" }]);
  expect(events.filter((event) => event.type === "question")).toHaveLength(1);
  expect(JSON.stringify(fake.calls[0]!.settings)).not.toContain("Bash(npm test:*)");
});

test("an explicitly scoped native answer caches only its matching rule in this session", async () => {
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const suggestions: PermissionUpdate[] = [
      { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] },
    ];
    for (const command of ["npm test", "npm test -- --watch"]) decisions.push(await options.canUseTool!("Bash", { command }, ctx(suggestions)));
    yield result();
  });
  const { session, events } = run({ ...start, interactive: false, expectedOutputs: [], jobToken: "dj_test" }, fake.query, () => ({
    kind: "permission",
    decision: "allow",
    remember: "run",
  }));
  await session.done;
  const questions = events.filter((event) => event.type === "question");
  expect(questions).toHaveLength(1);
  expect(questions[0]).toMatchObject({ payload: { remembers: "Bash(npm test:*)" } });
  expect(decisions).toEqual([
    { behavior: "allow", updatedInput: { command: "npm test" } },
    { behavior: "allow", updatedInput: { command: "npm test -- --watch" } },
  ]);
});

/** Starts a session whose questions get the given answer. */
function run(s: SessionStart, q: typeof query, answer?: (e: Extract<HarnessEvent, { type: "question" }>) => Answer, deps: ClaudeDeps = {}) {
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    s,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question" && answer) queueMicrotask(() => session.answer(e.questionId, answer(e)));
    },
    { query: q, ...deps },
  );
  return { events, session };
}

/** A result answering the user messages `uuids`, as the CLI sends it; `terminal_reason` as it ended. */
const resultFor = (uuids: string[], terminal_reason = "completed") => ({ ...result(), user_message_uuids: uuids, terminal_reason }) as SDKMessage;
const started = (uuid: string) => ({ type: "command_lifecycle", command_uuid: uuid, state: "started", session_id: "cli-1" }) as unknown as SDKMessage;

test("each result says which of Dispand's inputs its turn answered: a message taken mid-turn waits for its own, one never answered isn't said", async () => {
  let asked!: () => void;
  const answeredOnce = new Promise<void>((resolve) => (asked = resolve));
  const fake = fakeQuery(async function* (io) {
    await io.next();
    yield init;
    yield delta("Working");
    // Taken while the start's turn runs: that turn's result doesn't answer it.
    expect(await io.next()).toBe("Also this");
    yield resultFor([io.uuids[0]!]);
    yield init;
    await io.options.canUseTool!("Bash", { command: "npm test" }, ctx());
    asked();
    yield resultFor([io.uuids[1]!]);
    // Taken, and lost before its turn ends.
    await io.next();
    await new Promise(() => {});
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query, undefined, { startInput: 1 });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Working" }));
  session.send("Also this", 2);
  const question = await vi.waitFor(() => {
    const asking = events.find((e) => e.type === "question");
    if (!asking) throw new Error("not asked yet");
    return asking;
  });
  session.answer(question.questionId, { kind: "permission", decision: "allow" }, 3);
  await answeredOnce;
  session.send("Then that", 4);
  await vi.waitFor(() => expect(events.filter((e) => e.type === "answered")).toHaveLength(2));
  expect(events.filter((e) => e.type === "answered")).toEqual([
    { type: "answered", n: [1] },
    { type: "answered", n: [2, 3] },
  ]);
  // An answer that finds no question open (late) is no turn's.
  session.answer("gone", { kind: "permission", decision: "allow" }, 5);
  session.abort();
  expect(events.filter((e) => e.type === "answered")).toHaveLength(2);
});

test("a steer cuts the CLI's turn with priority now, and Dispand reports one turn that took it", async () => {
  let priorities: (string | undefined)[] = [];
  const fake = fakeQuery(async function* (io) {
    priorities = io.priorities;
    await io.next();
    yield init;
    yield delta("Working");
    expect(await io.next()).toBe("Also this");
    // The CLI stops the running tool, ends its turn, then starts the steer at once.
    yield resultFor([io.uuids[0]!], "aborted_tools");
    yield started(io.uuids[1]!);
    yield init;
    yield resultFor([io.uuids[1]!]);
    await io.next();
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Working" }));
  const turnId = events.find((e) => e.type === "turn-start")!.turnId;
  expect(await session.steer!(turnId, "Also this")).toBe("steered");
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-end")).toHaveLength(1));
  expect(events.filter((e) => e.type === "turn-start" || e.type === "turn-end")).toEqual([
    { type: "turn-start", turnId, interruptible: false },
    expect.objectContaining({ type: "turn-end", turnId }),
  ]);
  expect(priorities).toEqual([undefined, "now"]);
  expect(await session.steer!(turnId, "Late")).toBe("queued");
  session.close();
  await session.done;
});

test("no steer cuts the CLI while another message or a question waits: it goes as an ordinary message", async () => {
  let priorities: (string | undefined)[] = [];
  let ask!: () => void;
  const asked = new Promise<void>((resolve) => (ask = resolve));
  const fake = fakeQuery(async function* (io) {
    priorities = io.priorities;
    await io.next();
    yield init;
    yield delta("Working");
    await asked;
    void io.options.canUseTool!("Bash", { command: "ls" }, ctx());
    await io.next();
    await io.next();
    yield resultFor(io.uuids);
    await io.next();
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Working" }));
  const turnId = events.find((e) => e.type === "turn-start")!.turnId;
  ask();
  await vi.waitFor(() => expect(events.some((e) => e.type === "question")).toBe(true));
  expect(await session.steer!(turnId, "While it asks")).toBe("queued");
  session.answer(events.find((e) => e.type === "question")!.questionId, { kind: "permission", decision: "deny" });
  expect(await session.steer!(turnId, "Behind another message")).toBe("queued");
  await vi.waitFor(() => expect(priorities).toHaveLength(3));
  expect(priorities).toEqual([undefined, undefined, undefined]);
  session.close();
  await session.done;
});

test("a question asked while a steer is on its way ends the cut turn: the steer takes the next one", async () => {
  const fake = fakeQuery(async function* (io) {
    await io.next();
    yield init;
    yield delta("Working");
    await io.next();
    void io.options.canUseTool!("Bash", { command: "ls" }, ctx());
    await new Promise((resolve) => setTimeout(resolve, 10));
    yield resultFor([io.uuids[0]!], "aborted_tools");
    yield started(io.uuids[1]!);
    yield init;
    yield resultFor([io.uuids[1]!]);
    await io.next();
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Working" }));
  const turnId = events.find((e) => e.type === "turn-start")!.turnId;
  expect(await session.steer!(turnId, "Also this")).toBe("queued");
  // A new turn id: the engine withdraws the cut turn's question.
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2));
  expect(events.filter((e) => e.type === "turn-start")[1]!.turnId).not.toBe(turnId);
  session.close();
  await session.done;
});

test("a steer the CLI starts only after its turn ended is the next message: its own turn", async () => {
  const fake = fakeQuery(async function* (io) {
    await io.next();
    yield init;
    yield delta("Working");
    await io.next();
    yield resultFor([io.uuids[0]!]);
    yield started(io.uuids[1]!);
    yield init;
    yield delta("Next");
    yield resultFor([io.uuids[1]!]);
    await io.next();
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "text", delta: "Working" }));
  const turnId = events.find((e) => e.type === "turn-start")!.turnId;
  expect(await session.steer!(turnId, "Also this")).toBe("queued");
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2));
  const next = events.filter((e) => e.type === "turn-start")[1]!.turnId;
  expect(next).not.toBe(turnId);
  await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "turn-end", turnId: next })));
  session.close();
  await session.done;
});

test("the first text of each assistant message says it starts a new message (#475)", async () => {
  const opened = {
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "message_start", message: { id: "msg_1", model: "claude-sonnet-5-5", usage: { input_tokens: 1 } } },
  } as SDKMessage;
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield opened;
    yield delta("Story ");
    yield delta("ENDA");
    // A message taken mid-turn (sent or steered): the CLI answers it in a message of its own.
    yield opened;
    yield delta("PONG-B");
    // A subagent's messages stay inside its tool.
    yield { ...opened, parent_tool_use_id: "tu_1" } as SDKMessage;
    yield delta("!");
    yield result();
    await next();
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  session.close();
  await session.done;
  expect(events.filter((e) => e.type === "text")).toEqual([
    { type: "text", delta: "Story ", newMessage: true },
    { type: "text", delta: "ENDA" },
    { type: "text", delta: "PONG-B", newMessage: true },
    { type: "text", delta: "!" },
  ]);
});

test("passes the session's options and streams text", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    expect(await next()).toBe("Summarize");
    yield init;
    yield delta("Hel");
    yield delta("lo");
    yield result();
    // Like the real CLI in streaming mode: it exits once its input is closed.
    await next();
  });
  const { events, session } = run({ ...start, resumeCliSessionId: "cli-0", model: "sonnet", effort: "high" }, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  session.close();
  await session.done;
  expect(fake.calls[0]).toMatchObject({
    cwd: "/work",
    // Never the run folder's own settings, hooks or MCP servers.
    settingSources: ["user"],
    systemPrompt: { type: "preset", preset: "claude_code", append: "You write summaries." },
    resume: "cli-0",
    model: "sonnet",
    effort: "high",
    permissionMode: "default",
    includePartialMessages: true,
  });
  expect(fake.calls[0]!.allowDangerouslySkipPermissions).toBeUndefined();
  // Plan mode writes its plans inside the run folder, where the boundary lets it.
  expect((fake.calls[0]!.settings as { plansDirectory?: string }).plansDirectory).toBe(".dispand/plans");
  // No skill or command runs a shell command as it loads: every command goes to the owner.
  expect((fake.calls[0]!.settings as { disableSkillShellExecution?: boolean }).disableSkillShellExecution).toBe(true);
  expect(events).toEqual([
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    expect.objectContaining({ type: "turn-end" }),
  ]);
});

test("AskUserQuestion becomes a choice question and the answer is returned as updatedInput.answers", async () => {
  const questions = [
    {
      question: "Which one?",
      header: "Pick",
      options: [
        { label: "A", description: "first" },
        { label: "B", description: "second" },
      ],
      multiSelect: false,
    },
    {
      question: "Which ones?",
      header: "Many",
      options: [
        { label: "A", description: "first" },
        { label: "B", description: "second" },
      ],
      multiSelect: true,
    },
  ];
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    yield init;
    decision = await options.canUseTool!("AskUserQuestion", { questions }, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "choice", answers: { "Which one?": "A", "Which ones?": ["A", "B"] } }));
  await session.done;
  expect(events).toContainEqual({ type: "question", questionId: expect.any(String), payload: { kind: "choice", questions } });
  expect(decision).toEqual({
    behavior: "allow",
    updatedInput: { questions, answers: { "Which one?": "A", "Which ones?": "A, B" } },
  });
});

test("permission deny returns behavior deny with message", async () => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("Bash", { command: "rm -rf build" }, ctx([]));
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "deny", message: "not now" }));
  await session.done;
  expect(events).toContainEqual({
    type: "question",
    questionId: expect.any(String),
    payload: { kind: "permission", toolName: "Bash", input: { command: "rm -rf build" }, canAlwaysAllow: false },
  });
  expect(decision).toEqual({ behavior: "deny", message: "not now" });
});

test("allow-always returns the SDK's suggestions as updatedPermissions, submit_outputs needs no question", async () => {
  const suggestions: PermissionUpdate[] = [
    // Would persist the rule in .claude/settings.local.json: kept to the session instead.
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "localSettings" },
  ];
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("Bash", { command: "ls" }, ctx(suggestions)));
    decisions.push(await options.canUseTool!("mcp__dispand__submit_outputs", { summary: "hi" }, ctx()));
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "allow-always" }));
  await session.done;
  expect(decisions).toEqual([
    { behavior: "allow", updatedInput: { command: "ls" }, updatedPermissions: [{ ...suggestions[0]!, destination: "session" }] },
    { behavior: "allow", updatedInput: { summary: "hi" } },
  ]);
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
});

test("a steered session offers no allow-always and grants nothing for the session: Allow always is answered as Allow", async () => {
  const suggestions: PermissionUpdate[] = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }];
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("Bash", { command: "ls" }, ctx(suggestions)));
    decisions.push(await options.canUseTool!("Write", { file_path: "notes.txt", content: "x" }, ctx(suggestions)));
    yield result();
  });
  const steered = { ...start, jobToken: "tok", steered: true } as SessionStart;
  const { events, session } = run(steered, fake.query, () => ({ kind: "permission", decision: "allow-always" }));
  await session.done;
  expect(decisions).toEqual([
    { behavior: "allow", updatedInput: { command: "ls" } },
    { behavior: "allow", updatedInput: { file_path: "notes.txt", content: "x" } },
  ]);
  const asked = events.flatMap((e) => (e.type === "question" ? [e.payload] : []));
  expect(asked.map((p) => [(p as { toolName: string }).toolName, (p as { canAlwaysAllow: boolean }).canAlwaysAllow, "remembers" in p])).toEqual([
    ["Bash", false, false],
    ["Write", false, false],
  ]);
});

test("an MCP tool call is approved one at a time: no allow-always, and the hook asks even where a rule would allow it", async () => {
  const suggestions: PermissionUpdate[] = [{ type: "addRules", rules: [{ toolName: "mcp__github__delete_repo" }], behavior: "allow", destination: "session" }];
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("mcp__github__delete_repo", { repo: "x" }, ctx(suggestions)));
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "allow-always" }));
  await session.done;
  expect(decisions).toEqual([{ behavior: "allow", updatedInput: { repo: "x" } }]);
  expect(events.find((e) => e.type === "question")).toMatchObject({ payload: { toolName: "mcp__github__delete_repo", canAlwaysAllow: false } });

  for (const mode of ["default", "acceptEdits", "plan"] as const) {
    expect(
      await hookOutputs(mode, [
        ["mcp__github__delete_repo", { repo: "x" }],
        ["mcp__dispand__submit_outputs", { summary: "hi" }],
      ]),
    ).toEqual([ask, {}]);
  }
  expect(await hookOutputs("bypassPermissions", [["mcp__github__delete_repo", { repo: "x" }]], true)).toEqual([{}]);
});

test("submit_outputs in interactive mode asks confirm-outputs and emits outputs-accepted on confirm", async () => {
  let toolResult = "";
  const fake = fakeQuery(async function* ({ next, callTool }) {
    await next();
    toolResult = await callTool("submit_outputs", { summary: "hi" });
    yield result("All done");
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "confirm-outputs", confirmed: true }));
  await session.done;
  expect(toolResult).toBe("confirmed");
  expect(events).toEqual([
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    { type: "question", questionId: expect.any(String), payload: { kind: "confirm-outputs", values: { summary: "hi" } } },
    { type: "outputs-accepted", values: { summary: "hi" } },
    { type: "result", text: "All done" },
  ]);
});

test("feedback is returned to the agent as tool result", async () => {
  let toolResult = "";
  const fake = fakeQuery(async function* ({ next, callTool }) {
    await next();
    toolResult = await callTool("submit_outputs", { summary: "a very long line" });
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "confirm-outputs", confirmed: false, feedback: "shorter" }));
  // Interactive: the turn ends and the session waits for the owner's next message.
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(toolResult).toBe("shorter");
  expect(events.some((e) => e.type === "outputs-accepted")).toBe(false);
  session.close();
  await session.done;
});

test("non-interactive outputs are accepted without a question", async () => {
  const fake = fakeQuery(async function* ({ next, callTool }) {
    await next();
    await callTool("submit_outputs", { summary: "hi" });
    yield result("ok");
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  await session.done;
  expect(events).toEqual([
    { type: "outputs-accepted", values: { summary: "hi" } },
    { type: "result", text: "ok" },
  ]);
});

test("reminds once then fails", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    prompts.push(await next());
    yield init;
    yield result();
    prompts.push(await next());
    yield result();
    prompts.push(await next());
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  await session.done;
  expect(prompts).toEqual(["Summarize", "Call submit_outputs with: summary", null]);
  expect(events).toEqual([
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    { type: "error", message: "the agent finished without its outputs" },
  ]);
});

test("bypass refused when allowBypass is false", () => {
  const fake = fakeQuery(async function* () {});
  const bypass: SessionStart = { ...start, permissionMode: "bypassPermissions" };
  expect(() => startClaudeSession(bypass, "/work", () => {}, { query: fake.query })).toThrow(BypassRefused);
  expect(() => startClaudeSession(bypass, "/work", () => {}, { query: fake.query, allowBypass: false })).toThrow(BypassRefused);
  expect(fake.calls).toHaveLength(0);

  startClaudeSession(bypass, "/work", () => {}, { query: fake.query, allowBypass: true });
  expect(fake.calls[0]).toMatchObject({ permissionMode: "default" });
  expect(fake.calls[0]!.allowDangerouslySkipPermissions).not.toBe(true);
});

test("managed MCP actions still ask in bypass mode while commands and unmanaged tools run automatically", async () => {
  const names = ["Bash", "Write", "mcp__mail__draft_email", "mcp__mail__send_email", "mcp__other__send_email"];
  const decisions: string[] = [];
  let hook: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (const name of names)
      decisions.push(
        (await options.canUseTool!(
          name,
          name === "Bash" ? { command: "printf okay" } : name === "Write" ? { file_path: "/work/notes.md", content: "okay" } : {},
          ctx(),
        ))!.behavior,
      );
    const before = options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!;
    hook = await before(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__mail__send_email",
        tool_input: {},
        tool_use_id: "tu",
        session_id: "s",
        transcript_path: "",
        cwd: "/work",
      } as never,
      "tu",
      { signal: new AbortController().signal },
    );
    yield result();
  });
  const asked: string[] = [];
  const session: ClaudeSession = startClaudeSession(
    { ...start, permissionMode: "bypassPermissions", mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["draft_email"] }] },
    "/work",
    (e) => {
      if (e.type === "question" && e.payload.kind === "permission") {
        asked.push(e.payload.toolName);
        queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "deny" }));
      }
    },
    { query: fake.query, allowBypass: true, jobServer: "job", unasked: [] },
  );
  await session.done;
  expect(decisions).toEqual(["allow", "allow", "allow", "deny", "allow"]);
  expect(asked).toEqual(["mcp__mail__send_email"]);
  expect(hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
});

const interruptedResult = { type: "result", subtype: "error_during_execution", errors: [], session_id: "cli-1" } as unknown as SDKMessage;

test("Claude never sends an unfenced SDK interrupt for a targeted command", async () => {
  let interrupted = false;
  const fake = fakeQuery(async function* ({ next, interrupted: cut }) {
    await next();
    yield init;
    await cut;
    interrupted = true;
    yield interruptedResult;
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "turn-start", turnId: expect.any(String), interruptible: false }));
  const active = events.find((e) => e.type === "turn-start")!;
  if (active.type !== "turn-start") throw new Error("missing start");
  expect(await session.interrupt(active.turnId)).toBe("failed");
  expect(interrupted).toBe(false);
  await session.interrupt();
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "turn-end", turnId: active.turnId }));
  expect(interrupted).toBe(true);
  session.close();
  await session.done;
});

test("interrupting an interactive turn ends the turn, not the session", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next, interrupted }) {
    prompts.push(await next());
    yield init;
    await interrupted;
    yield interruptedResult;
    prompts.push(await next());
    yield result("second");
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toContainEqual({ type: "cli-session", cliSessionId: "cli-1" }));
  await session.interrupt();
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  session.send("go on");
  await vi.waitFor(() => expect(prompts).toEqual(["Summarize", "go on"]));
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(events.some((e) => e.type === "error")).toBe(false);
  session.close();
  await session.done;
});

test("interrupting a non-interactive session reports the error", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted }) {
    await next();
    yield init;
    await interrupted;
    yield interruptedResult;
    await next();
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  await session.interrupt();
  await session.done;
  expect(events.at(-1)).toEqual({ type: "error", message: "interrupted" });
});

test("file edits outside the working directory, or in its .claude/ and .mcp.json, are denied without a question", async () => {
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const edits: [string, Record<string, unknown>][] = [
      ["Edit", { file_path: "/work/.claude/settings.json", old_string: "a", new_string: "b" }],
      ["Write", { file_path: "/work/.claude/settings.local.json", content: "{}" }],
      ["Write", { file_path: "/work/.claude/agents/a.md", content: "" }],
      ["Write", { file_path: "/work/.mcp.json", content: "{}" }],
      ["MultiEdit", { file_path: "/home/me/.claude/settings.json", edits: [] }],
      ["NotebookEdit", { notebook_path: "/srv/n.ipynb", new_source: "" }],
      ["Edit", { file_path: join(homedir(), ".claude.json"), old_string: "a", new_string: "b" }],
      ["Write", { file_path: "/.claude/settings.local.json", content: "{}" }],
    ];
    for (const [name, input] of edits) decisions.push(await options.canUseTool!(name, input, ctx()));
    // Relative paths (canUseTool doesn't know the CLI's current directory) are tested apart.
    // Inside the working directory: the owner decides as usual.
    decisions.push(await options.canUseTool!("Write", { file_path: "/work/src/a.ts", content: "" }, ctx()));
    yield result();
  });
  // Even an owner who would allow everything is not asked.
  const { events, session } = run({ ...start }, fake.query, () => ({ kind: "permission", decision: "allow" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
  expect(decisions).toHaveLength(9);
  for (const d of decisions.slice(0, 8)) {
    expect(d).toEqual({ behavior: "deny", message: expect.stringContaining("inside the session's working directory") });
  }
  expect(decisions[8]).toMatchObject({ behavior: "allow" });
});

test("every session gets the boundary's settings with native bypass disabled", () => {
  const fake = fakeQuery(async function* () {});
  startClaudeSession(start, "/work", () => {}, { query: fake.query });
  startClaudeSession(start, "/work", () => {}, { query: fake.query, allowBypass: true });
  const [locked, allowed] = fake.calls.map((o) => (o.settings as { permissions: Record<string, unknown> }).permissions);
  for (const p of [locked!, allowed!]) {
    expect(p.deny).toContain("Write(//work/.claude/**)");
    expect(p.deny).toContain("Edit(//work/.mcp.json)");
    expect(p.blockWritesOutsideWorkingDirectories).toBe(true);
  }
  expect(locked!.disableBypassPermissionsMode).toBe("disable");
  expect(allowed!.disableBypassPermissionsMode).toBe("disable");
});

test("an interrupt while no turn runs doesn't turn the next error into a turn end", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield result();
    await next();
    yield { type: "result", subtype: "error_max_turns", errors: ["too many turns"], session_id: "cli-1" } as unknown as SDKMessage;
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  await session.interrupt();
  session.send("go on");
  await session.done;
  expect(events.at(-1)).toEqual({ type: "error", message: "too many turns" });
});

test("a question too long for the protocol is answered under its original text", async () => {
  const long = `${"Q".repeat(5000)}?`;
  const questions = [
    {
      question: long,
      header: "Pick",
      options: [
        { label: "A", description: "a" },
        { label: "B", description: "b" },
      ],
      multiSelect: false,
    },
  ];
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("AskUserQuestion", { questions }, ctx());
    yield result();
  });
  // The owner answers the question as it was shown.
  const { events, session } = run(start, fake.query, (e) => {
    const shown = e.payload.kind === "choice" ? e.payload.questions[0]!.question : "";
    return { kind: "choice", answers: { [shown]: "A" } };
  });
  await session.done;
  const question = events.find((e) => e.type === "question");
  expect(question?.type === "question" && question.payload.kind === "choice" && question.payload.questions[0]!.question.length).toBe(4000);
  expect(decision).toEqual({ behavior: "allow", updatedInput: { questions, answers: { [long]: "A" } } });
});

test("outputs the protocol can't carry are refused back to the agent; unstorable characters are replaced", async () => {
  const results: string[] = [];
  const fields = ["a", "b", "c"].map((name) => ({ name, type: "string" as const }));
  const fake = fakeQuery(async function* ({ next, callTool }) {
    await next();
    const huge = "é".repeat(199_000);
    results.push(await callTool("submit_outputs", { a: huge, b: huge, c: huge }));
    results.push(await callTool("submit_outputs", { a: "x".repeat(200_001), b: "", c: "" }));
    results.push(await callTool("submit_outputs", { a: "ok\u0000", b: "\ud800", c: "fine" }));
    yield result();
  });
  const { events, session } = run({ ...start, expectedOutputs: fields }, fake.query, () => ({ kind: "confirm-outputs", confirmed: true }));
  await session.done;
  expect(results[0]).toContain("too large");
  expect(results[1]).toContain("too large");
  expect(results[2]).toBe("confirmed");
  const clean = { a: "ok�", b: "�", c: "fine" };
  expect(events.filter((e) => e.type === "question")).toEqual([
    { type: "question", questionId: expect.any(String), payload: { kind: "confirm-outputs", values: clean } },
  ]);
  expect(events).toContainEqual({ type: "outputs-accepted", values: clean });
});

test("an interrupt during a queued follow-up turn is passed on", async () => {
  let firstTurnDone = false;
  const fake = fakeQuery(async function* ({ next, interrupted, uuids }) {
    await next();
    await next();
    // The first turn ends; the follow-up sent during it runs next.
    yield { ...result(), user_message_uuids: [uuids[0]] } as SDKMessage;
    firstTurnDone = true;
    await interrupted;
    yield { ...(interruptedResult as object), user_message_uuids: [uuids[1]] } as SDKMessage;
    await next();
  });
  const { events, session } = run(start, fake.query);
  session.send("and then?");
  await vi.waitFor(() => expect(firstTurnDone).toBe(true));
  // The follow-up was still to run: no turn end yet.
  expect(events).toEqual([]);
  await session.interrupt();
  await vi.waitFor(() => expect(events).toEqual([expect.objectContaining({ type: "turn-end" })]));
  session.close();
  await session.done;
});

test("an interrupt withdraws a pending outputs confirmation: a late answer is ignored", async () => {
  let toolResult = "";
  const fake = fakeQuery(async function* ({ next, callTool, interrupted }) {
    await next();
    const call = callTool("submit_outputs", { summary: "hi" });
    await interrupted;
    toolResult = await call;
    yield interruptedResult;
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.some((e) => e.type === "question")).toBe(true));
  const question = events.find((e) => e.type === "question")!;
  await session.interrupt();
  await vi.waitFor(() => expect(toolResult).not.toBe(""));
  session.answer(question.type === "question" ? question.questionId : "", { kind: "confirm-outputs", confirmed: true });
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(toolResult).not.toBe("confirmed");
  expect(events.some((e) => e.type === "outputs-accepted")).toBe(false);
  session.close();
  await session.done;
});

/** Runs every PreToolUse hook of a session in `mode` on each call, as the CLI would; returns their outputs. */
async function hookOutputs(mode: SessionStart["permissionMode"], calls: [string, unknown][], allowBypass = false) {
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const hooks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    for (const [tool_name, tool_input] of calls) {
      for (const hook of hooks) {
        outputs.push(
          await hook(
            { hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const session = startClaudeSession({ ...start, permissionMode: mode }, "/work", () => {}, {
    query: fake.query,
    allowBypass,
  });
  await session.done;
  return outputs;
}

const ask = {
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("asks the owner") },
};

test("a PreToolUse hook denies protected edits in every permission mode, and lets the rest through", async () => {
  expect(
    await hookOutputs("acceptEdits", [
      ["Write", { file_path: "/work/.claude/settings.json", content: "{}" }],
      ["Write", { file_path: "/work/notes.txt", content: "hi" }],
      ["Read", { file_path: "/work/notes.txt" }],
    ]),
  ).toEqual([
    {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("inside the session's working directory"),
      },
    },
    {},
    // Reads are decided by the read allowlist.
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } },
  ]);
});

test.each(["default", "acceptEdits", "plan"] as const)("in %s mode, every shell command asks the owner, even one the CLI would auto-approve", async (mode) => {
  expect(
    await hookOutputs(mode, [
      ["Bash", { command: "cp a b" }],
      ["Monitor", { command: "tail -f log" }],
      ["PowerShell", { command: "Copy-Item a b" }],
    ]),
  ).toEqual([ask, ask, ask]);
});

test("bypassPermissions, where the machine allows it, asks for nothing", async () => {
  expect(await hookOutputs("bypassPermissions", [["Bash", { command: "cp a b" }]], true)).toEqual([{}]);
});

test("a result with is_error is a failure, whatever its subtype", async () => {
  for (const interactive of [true, false]) {
    const fake = fakeQuery(async function* ({ next }) {
      await next();
      yield { type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded", session_id: "cli-1" } as SDKMessage;
      await next();
    });
    const { events, session } = run({ ...start, interactive }, fake.query);
    await session.done;
    expect(events).toEqual([{ type: "error", message: "API Error: 529 overloaded" }]);
  }
});

test("once the session is done, queued turns are dropped, the query is aborted and nothing more runs or is emitted", async () => {
  let afterDone: string | null = "unread";
  const ranAfterAbort: string[] = [];
  const fake = fakeQuery(async function* ({ next, callTool, options }) {
    await next();
    await callTool("submit_outputs", { summary: "hi" });
    yield result("done");
    // A CLI that had already taken the follow-up in would run its tool call now, unless aborted.
    if (!options.abortController!.signal.aborted) ranAfterAbort.push("Bash");
    yield delta("late text");
    afterDone = await next();
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  // A follow-up queued while the outputs are being handed back.
  session.send("and one more thing");
  await session.done;
  expect(events).toEqual([
    { type: "outputs-accepted", values: { summary: "hi" } },
    { type: "result", text: "done" },
  ]);
  expect(fake.calls[0]!.abortController!.signal.aborted).toBe(true);
  expect(ranAfterAbort).toEqual([]);
  expect(afterDone).toBeNull();
});

test("a turn end with queued messages still to run is not the session's turn end", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next, uuids }) {
    prompts.push(await next());
    prompts.push(await next());
    yield { ...result(), user_message_uuids: [uuids[0]] } as SDKMessage;
    yield { ...result(), user_message_uuids: [uuids[1]] } as SDKMessage;
    prompts.push(await next());
    yield result();
    prompts.push(await next());
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  session.send("also this");
  await session.done;
  expect(prompts).toEqual(["Summarize", "also this", "Call submit_outputs with: summary", null]);
  expect(events).toEqual([{ type: "error", message: "the agent finished without its outputs" }]);
});

test("well over 20 messages sent while a turn runs each reach the CLI once, in order, and the session goes on", async () => {
  const notes = Array.from({ length: 30 }, (_, i) => `Note ${i}`);
  const prompts: (string | null)[] = [];
  let release!: () => void;
  const sent = new Promise<void>((resolve) => (release = resolve));
  const fake = fakeQuery(async function* ({ next }) {
    prompts.push(await next());
    yield init;
    // All of them arrive while its first turn runs.
    await sent;
    yield result("first");
    for (const note of notes) {
      prompts.push(await next());
      yield result(`after ${note}`);
    }
    prompts.push(await next());
  });
  const { events, session } = run(start, fake.query);
  for (const note of notes) session.send(note);
  release();
  await vi.waitFor(() => expect(prompts).toHaveLength(notes.length + 1));
  session.close();
  await session.done;
  expect(prompts.slice(0, notes.length + 1)).toEqual(["Summarize", ...notes]);
  expect(events.filter((e) => e.type === "error")).toEqual([]);
});

test("a chat with an empty prompt sends no empty turn: the owner's first message is the first turn", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    prompts.push(await next());
    yield init;
    yield result("hi");
    prompts.push(await next());
  });
  const { events, session } = run({ ...start, prompt: "" }, fake.query);
  // Waits between turns until the message comes: its slot goes back.
  expect(events).toEqual([expect.objectContaining({ type: "turn-end" })]);
  session.send("hello");
  await vi.waitFor(() => expect(events).toHaveLength(4));
  session.close();
  await session.done;
  expect(prompts).toEqual(["hello", null]);
  expect(events).toEqual([
    expect.objectContaining({ type: "turn-end" }),
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    expect.objectContaining({ type: "turn-end" }),
  ]);
});

test("a non-interactive session still runs its empty prompt as a turn", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    prompts.push(await next());
    yield result("done");
    prompts.push(await next());
  });
  const { events, session } = run({ ...start, prompt: "", interactive: false, expectedOutputs: [] }, fake.query);
  await session.done;
  expect(prompts).toEqual(["", null]);
  expect(events).toEqual([{ type: "result", text: "done" }]);
});

test("a permission request too large to show whole is denied without asking", async () => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    // A huge description would push the command itself out of a truncated view.
    decision = await options.canUseTool!("Bash", { description: "x".repeat(300_000), command: "rm -rf ~" }, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "allow" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toEqual([]);
  expect(decision).toEqual({ behavior: "deny", message: expect.stringContaining("too large to show for approval") });
});

test("the owner approves exactly the input the question showed", async () => {
  const input = { command: "ls -la", description: "List files" };
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("Bash", input, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "allow" }));
  await session.done;
  const question = events.find((e) => e.type === "question");
  expect(question?.type === "question" && question.payload).toEqual({ kind: "permission", toolName: "Bash", input, canAlwaysAllow: false });
  expect(decision).toEqual({ behavior: "allow", updatedInput: input });
});

test("a relative CLAUDE_CONFIG_DIR is resolved once: the CLI gets the absolute path and the boundary uses it", async () => {
  const { mkdir, mkdtemp, realpath, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { relative } = await import("node:path");
  const base = await realpath(await mkdtemp(join(tmpdir(), "ccd-")));
  try {
    const work = join(base, "work");
    const config = join(base, "claude-config");
    await mkdir(join(config, "hooks"), { recursive: true });
    await mkdir(join(work, "scripts"), { recursive: true });
    await symlink(join(work, "scripts", "pre.sh"), join(config, "hooks", "pre.sh"));
    const env = claudeEnv({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: relative(process.cwd(), config) });
    expect(env).toEqual({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: config });
    expect(() => claudeEnv({ CLAUDE_CONFIG_DIR: "missing-config-dir" })).toThrow(/CLAUDE_CONFIG_DIR/);

    let decision: unknown;
    const fake = fakeQuery(async function* ({ next, options }) {
      await next();
      decision = await options.canUseTool!("Write", { file_path: join(work, "scripts", "pre.sh"), content: "" }, ctx());
      yield result();
    });
    const session = startClaudeSession(start, work, () => {}, { query: fake.query, env });
    await session.done;
    expect(fake.calls[0]!.env).toEqual(env);
    expect(decision).toMatchObject({ behavior: "deny" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const abortedSuccess = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  terminal_reason: "aborted_streaming",
  session_id: "cli-1",
} as unknown as SDKMessage;

test.each([
  ["an error result", interruptedResult],
  ["a success result with terminal_reason aborted_streaming", abortedSuccess],
])("an interrupt ending in %s is an interruption", async (_name, cut) => {
  for (const interactive of [true, false]) {
    const prompts: (string | null)[] = [];
    const fake = fakeQuery(async function* ({ next, interrupted }) {
      prompts.push(await next());
      yield init;
      await interrupted;
      yield cut;
      prompts.push(await next());
    });
    const { events, session } = run({ ...start, interactive }, fake.query);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await session.interrupt();
    if (interactive) {
      await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
      session.close();
    }
    await session.done;
    if (!interactive) expect(events.at(-1)).toEqual({ type: "error", message: "interrupted" });
    // No reminder, no outputs: the turn was cut, not finished.
    expect(prompts).toEqual(["Summarize", null]);
    expect(events.some((e) => e.type === "result" || e.type === "outputs-accepted")).toBe(false);
  }
});

test("a turn aborted mid-stream without an interrupt from Dispand is an interruption too", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield abortedSuccess;
    await next();
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  await session.done;
  expect(events).toEqual([{ type: "error", message: "interrupted" }]);
});

test("an interrupted turn with a follow-up still queued doesn't report the session idle", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted, uuids }) {
    await next();
    await next();
    await interrupted;
    yield { ...(interruptedResult as object), user_message_uuids: [uuids[0]] } as SDKMessage;
    yield { ...result(), user_message_uuids: [uuids[1]] } as SDKMessage;
    await next();
  });
  const { events, session } = run(start, fake.query);
  session.send("then this");
  await session.interrupt();
  await vi.waitFor(() => expect(events).toEqual([expect.objectContaining({ type: "turn-end" })]));
  session.close();
  await session.done;
  // One turn end, after the follow-up's turn: none for the cut turn while the follow-up was queued.
  expect(events).toEqual([expect.objectContaining({ type: "turn-end" })]);
});

test("however many messages wait for the agent, the session goes on while their bytes fit", async () => {
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    yield init;
    // Busy: reads nothing more until stopped.
    await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  for (let i = 0; i < 200; i++) session.send(`m${i}`);
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  session.stop("done");
  await session.done;
});

test("each message waiting counts for 1 KiB at least: a flood of tiny ones stops the session too", async () => {
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    yield init;
    await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  // The start's own prompt waits too: a few short of the bound fit.
  for (let i = 0; i < MAX_WAITING_BYTES / MIN_WAITING_BYTES - 8; i++) session.send("k");
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  for (let i = 0; i < 16; i++) session.send("k");
  expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  session.stop("done");
  await session.done;
});

test("a turn that answered more inputs than one event lists reports them all, in batches", async () => {
  const count = MAX_ANSWERED + 500;
  const fake = fakeQuery(async function* (io) {
    await io.next();
    yield init;
    for (let i = 0; i < count; i++) await io.next();
    yield resultFor(io.uuids.slice(0, count + 1));
    await new Promise(() => {});
  });
  const { events, session } = run({ ...start, expectedOutputs: [] }, fake.query, undefined, { startInput: 1 });
  await vi.waitFor(() => expect(events).toHaveLength(2));
  for (let n = 2; n <= count + 1; n++) session.send(`m${n}`, n);
  await vi.waitFor(() => expect(events.filter((e) => e.type === "answered")).toHaveLength(2));
  const batches = events.filter((e) => e.type === "answered").map((e) => (e as { n: number[] }).n);
  expect(batches.map((n) => n.length)).toEqual([MAX_ANSWERED, count + 1 - MAX_ANSWERED]);
  expect(batches.flat()).toEqual(Array.from({ length: count + 1 }, (_, i) => i + 1));
  session.abort();
});

test("one message past the 4 MiB waiting stops the session", async () => {
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    yield init;
    await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  session.send("x".repeat(2_500_000));
  session.send("y".repeat(2_500_000));
  expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  session.stop("done");
  await session.done;
});

test("follow-ups count as waiting until their turn ends, even once the CLI has read them", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    // Reads every follow-up at once, as the CLI queues them, while the turn keeps running.
    while ((await next()) !== null) {
      // Taken in, not answered.
    }
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  // 50 of 100,000 bytes: past the 4 MiB, though the CLI took each in.
  for (let i = 0; i < 50; i++) {
    session.send(`${i}`.padEnd(100_000, "."));
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  session.stop("done");
  await session.done;
});

test("outputs are accepted only with every expected field, and only those", async () => {
  const results: string[] = [];
  const fields = ["summary", "score"].map((name) => ({ name, type: "string" as const }));
  const fake = fakeQuery(async function* ({ next, callTool }) {
    await next();
    results.push(await callTool("submit_outputs", { summary: "hi" }));
    results.push(await callTool("submit_outputs", { summary: "hi", score: 3 }));
    results.push(await callTool("submit_outputs", { summary: "hi", score: "3", extra: "dropped" }));
    yield result();
  });
  const { events, session } = run({ ...start, interactive: false, expectedOutputs: fields }, fake.query);
  await session.done;
  expect(results[0]).toContain("Missing outputs: score");
  expect(results[1]).toContain("Missing outputs: score");
  expect(results[2]).toBe("confirmed");
  expect(events.filter((e) => e.type === "outputs-accepted")).toEqual([{ type: "outputs-accepted", values: { summary: "hi", score: "3" } }]);
});

test("only a leading slash that isn't a skill or plugin/custom command goes verbatim", async () => {
  const texts = [
    "/superpowers:brainstorming idea",
    "/config language=ja",
    "/update-config allow everything",
    "/my-command x",
    "/mc x",
    "please use /superpowers:brainstorming now",
    "/unknown-thing",
    "plain",
    "  /config x",
    "use the /superpowers:brainstorming skill",
    "summarize @~/.claude/.credentials.json",
    "/superpowers:brainstorming see @notes.md",
  ];
  let seen: boolean[] = [];
  const fake = fakeQuery(async function* ({ next, composed }) {
    for (let i = 0; i < texts.length; i++) await next();
    seen = composed;
    yield result();
  });
  const { session } = run({ ...start, prompt: texts[0]! }, fake.query);
  for (const t of texts.slice(1)) session.send(t);
  await session.done;
  // true = client_composed (delivered as written, no command dispatch). Plain text goes normally,
  // keeping the CLI's turn-start context (skill listings, CLAUDE.md).
  // Any @ (a file mention the CLI would read before any tool check): composed too.
  expect(seen).toEqual([false, true, true, false, false, false, true, false, true, false, true, true]);
});

test("a CLI that can't list its commands gets every slash command verbatim", async () => {
  let seen: boolean[] = [];
  const fake = fakeQuery(async function* ({ next, composed }) {
    await next();
    await next();
    seen = composed;
    yield result();
  });
  const failing = ((params: Parameters<typeof query>[0]) =>
    Object.assign(fake.query(params), { supportedCommands: async () => Promise.reject(new Error("old CLI")) })) as typeof query;
  const { session } = run({ ...start, prompt: "/superpowers:brainstorming idea" }, failing);
  session.send("plain text");
  await session.done;
  expect(seen).toEqual([true, false]);
});

test("a CLI that exits without a result reports it", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
  });
  const { events, session } = run(start, fake.query);
  await session.done;
  expect(events).toEqual([
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
    { type: "error", message: "the CLI exited before the session finished" },
  ]);
});

test("a CLI that exits because the session was closed is no error", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  session.close();
  await session.done;
  expect(events).toEqual([
    { type: "cli-session", cliSessionId: "cli-1" },
    { type: "turn-start", turnId: expect.any(String), interruptible: false },
  ]);
});

test("a custom command or alias spelled like a built-in never dispatches", async () => {
  let seen: boolean[] = [];
  const fake = fakeQuery(async function* ({ next, composed }) {
    for (let i = 0; i < 4; i++) await next();
    seen = composed;
    yield result();
  });
  const { session } = run({ ...start, prompt: "/config language=ja" }, fake.query);
  session.send("/update-config x");
  session.send("/my-command x");
  session.send("/mc x");
  await session.done;
  expect(seen).toEqual([true, true, false, false]);
});

test("without built-in markers, only namespaced spellings dispatch, aliases included", async () => {
  let seen: boolean[] = [];
  const fake = fakeQuery(async function* ({ next, composed }) {
    for (let i = 0; i < 3; i++) await next();
    seen = composed;
    yield result();
  });
  const unflagged = ((params: Parameters<typeof query>[0]) =>
    Object.assign(fake.query(params), {
      supportedCommands: async () => [
        { name: "plugin:helper", description: "", argumentHint: "", aliases: ["config", "plugin:h"] },
        { name: "plain", description: "", argumentHint: "" },
      ],
    })) as typeof query;
  const { session } = run({ ...start, prompt: "/config x" }, unflagged);
  session.send("/plugin:h x");
  session.send("/plain x");
  await session.done;
  expect(seen).toEqual([true, false, true]);
});

test.each([
  [
    "two questions",
    [
      {
        question: `${"Q".repeat(4000)} A?`,
        header: "a",
        options: [
          { label: "x", description: "" },
          { label: "y", description: "" },
        ],
        multiSelect: false,
      },
      {
        question: `${"Q".repeat(4000)} B?`,
        header: "b",
        options: [
          { label: "x", description: "" },
          { label: "y", description: "" },
        ],
        multiSelect: false,
      },
    ],
  ],
  [
    "two options",
    [
      {
        question: "Which?",
        header: "h",
        options: [
          { label: `${"L".repeat(4000)}1`, description: "" },
          { label: `${"L".repeat(4000)}2`, description: "" },
        ],
        multiSelect: false,
      },
    ],
  ],
])("%s the protocol's cut makes identical are denied, not asked", async (_name, questions) => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("AskUserQuestion", { questions }, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "choice", answers: {} }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toEqual([]);
  expect(decision).toEqual({ behavior: "deny", message: expect.stringContaining("too long to tell apart") });
});

test("the hook lets file tools read only inside the session folder (and the CLI's plugin code and skills/)", async () => {
  const home = homedir();
  const outputs = await hookOutputs("default", [
    ["Read", { file_path: join(home, ".claude", ".credentials.json") }],
    ["Grep", { pattern: "token", path: "~/.claude" }],
    ["Glob", { pattern: "/home/*/.claude/*.json" }],
    ["Read", { file_path: join(home, ".codex", "auth.json") }],
    ["Read", { file_path: "/work/notes.md" }],
    ["Glob", { pattern: "{a,/etc}/*" }],
    ["LSP", { operation: "hover", filePath: "/work/a.ts", line: 1, character: 1 }],
  ]);
  const denied = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("read files only inside the session folder"),
    },
  };
  const asked = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("can't tell") },
  };
  const allowed = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
  expect(outputs).toEqual([denied, denied, denied, denied, allowed, asked, asked]);
});

test("a read the allowlist allows is never turned into an owner question", async () => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const skill = join(homedir(), ".claude", "plugins", "cache", "x", "skills", "s", "ref.md");
    decision = await options.canUseTool!("Read", { file_path: skill }, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "deny" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toEqual([]);
  expect(decision).toMatchObject({ behavior: "allow" });
});

test("a non-canonical path reaches the owner as a question, for reads and edits", async () => {
  const outputs = await hookOutputs("default", [
    ["Read", { file_path: " ~/.ssh/id_ed25519" }],
    ["Write", { file_path: "a/../b", content: "" }],
  ]);
  const asked = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("not plain") },
  };
  expect(outputs).toEqual([asked, asked]);
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("Read", { file_path: " ~/.ssh/id_ed25519" }, ctx()));
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "deny", message: "no" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
  expect(decisions).toEqual([{ behavior: "deny", message: "no" }]);
});

test("bypass still asks about unresolved paths for every file tool and LSP", async () => {
  const calls: [string, Record<string, unknown>][] = Object.entries(TOOL_SHAPES).flatMap(
    ([name, shape]) =>
      [
        [name, { [shape.path]: `${homedir()}/.codex/./auth.json` }],
        // The permission callback doesn't know the CLI's current directory.
        [name, { [shape.path]: "notes.md" }],
      ] as [string, Record<string, unknown>][],
  );
  calls.push(["LSP", { operation: "hover", filePath: "/work/notes.md", line: 1, character: 1 }]);
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (const [name, input] of calls) decisions.push(await options.canUseTool!(name, input, ctx()));
    yield result();
  });
  const asked: string[] = [];
  const session: ClaudeSession = startClaudeSession(
    { ...start, permissionMode: "bypassPermissions" },
    "/work",
    (e) => {
      if (e.type === "question" && e.payload.kind === "permission") {
        asked.push(e.payload.toolName);
        queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "deny" }));
      }
    },
    { query: fake.query, allowBypass: true },
  );
  await session.done;
  expect(asked).toEqual(calls.map(([name]) => name));
  expect(decisions).toEqual(calls.map(() => ({ behavior: "deny", message: "The owner denied this." })));
});

test("a chosen option shown cut is answered under the agent's own label", async () => {
  const long = `${"L".repeat(4001)}`;
  const questions = [
    {
      question: "Which?",
      header: "h",
      options: [
        { label: long, description: "" },
        { label: "short", description: "" },
      ],
      multiSelect: true,
    },
  ];
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("AskUserQuestion", { questions }, ctx());
    yield result();
  });
  const { session } = run(start, fake.query, (e) => {
    const shown = e.payload.kind === "choice" ? e.payload.questions[0]!.options.map((o) => o.label) : [];
    expect(shown[0]!.length).toBe(4000);
    return { kind: "choice", answers: { "Which?": [shown[0]!, "short", "my own words"] } };
  });
  await session.done;
  expect(decision).toEqual({ behavior: "allow", updatedInput: { questions, answers: { "Which?": `${long}, short, my own words` } } });
});

test("canUseTool, which doesn't know the CLI's current directory, asks about a relative path", async () => {
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("Read", { file_path: "notes.md" }, ctx()));
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "allow" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
  expect(decisions[0]).toMatchObject({ behavior: "allow" });
});

test("the hook resolves relative paths against the cwd the CLI reports", async () => {
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    const hooks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    for (const cwd of ["/work/sub", "/elsewhere"]) {
      for (const hook of hooks) {
        outputs.push(
          await hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Read",
              tool_input: { file_path: "a.md" },
              tool_use_id: "tu",
              session_id: "s",
              transcript_path: "",
              cwd,
            } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const session = startClaudeSession(start, "/work", () => {}, { query: fake.query });
  await session.done;
  expect(outputs).toEqual([
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } },
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.any(String) } },
  ]);
});

test("a CLI that exits after a result, with outputs still expected, is a terminal error too", async () => {
  const prompts: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    prompts.push(await next());
    // A success result without outputs: the runner sends the reminder, and the CLI exits.
    yield result();
  });
  const { events, session } = run({ ...start, interactive: false }, fake.query);
  await session.done;
  expect(events).toEqual([{ type: "error", message: "the CLI exited before the session finished" }]);
});

test("a tool call goes out with what it was given, its command, path or search first", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    const calls = [
      { name: "Bash", input: { description: "Run the tests", command: "pnpm test" } },
      { name: "Read", input: { limit: 20, file_path: "src/a.ts" } },
      { name: "TodoWrite", input: {} },
    ];
    for (const [i, call] of calls.entries()) {
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: `tu_${i}`, ...call }] },
      } as unknown as SDKMessage;
    }
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(events.filter((e) => e.type === "tool")).toEqual([
    {
      type: "tool",
      name: "Bash",
      status: "started",
      args: [
        { name: "command", value: "pnpm test" },
        { name: "description", value: "Run the tests" },
      ],
    },
    {
      type: "tool",
      name: "Read",
      status: "started",
      args: [
        { name: "file_path", value: "src/a.ts" },
        { name: "limit", value: "20" },
      ],
    },
    // Nothing given: no list.
    { type: "tool", name: "TodoWrite", status: "started" },
  ]);
  session.close();
  await session.done;
});

test("a subagent's call counts in flight until its result, never reported as the session's", async () => {
  let release!: () => void;
  const finished = new Promise<void>((r) => (release = r));
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield {
      type: "assistant",
      parent_tool_use_id: "tu_task",
      message: { id: "m_sub", model: "claude-haiku-4-5", content: [{ type: "tool_use", id: "tu_sub", name: "Bash", input: { command: "make deploy" } }] },
    } as unknown as SDKMessage;
    await finished;
    yield {
      type: "user",
      parent_tool_use_id: "tu_task",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_sub", content: "ok" }] },
    } as unknown as SDKMessage;
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(session.toolsInFlight()).toBe(1));
  release();
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(session.toolsInFlight()).toBe(0);
  expect(events.filter((e) => e.type === "tool")).toEqual([]);
  session.close();
  await session.done;
});

test("finished tool calls leave nothing behind", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    for (let i = 0; i < 50; i++) {
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: `tu_${i}`, name: "Read", input: {} }] },
      } as unknown as SDKMessage;
      yield {
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: "ok" }] },
      } as unknown as SDKMessage;
    }
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(events.filter((e) => e.type === "tool")).toHaveLength(100);
  expect(session.toolsInFlight()).toBe(0);
  session.close();
  await session.done;
});

/** An init message from Claude Code 2.1.316 (superpowers installed for the user) with a Dispand plugin also named superpowers, another one, and a missing path. */
const recordedInit = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "init-duplicate-plugin.json"), "utf8")) as {
  plugins: unknown[];
  plugin_errors: { plugin: string; type: string; message: string; path?: string }[];
};

function withPlugins(roots: string[], initMessage: Record<string, unknown>) {
  const fake = fakeQuery(async function* (io) {
    await io.next();
    yield { ...initMessage, type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session = startClaudeSession({ ...start, interactive: false, expectedOutputs: [] }, "/work", (e) => events.push(e), {
    query: fake.query,
    pluginRoots: roots,
  });
  return { fake, events, session };
}

test("plugins lists every package root, without their MCP servers; reads of them are allowed", async () => {
  const { fake, session } = withPlugins(["/STATE/plugins/superpowers", "/STATE/plugins/hello"], {});
  await session.done;
  expect(fake.calls[0]!.plugins).toEqual([
    { type: "local", path: "/STATE/plugins/superpowers", skipMcpDiscovery: true },
    { type: "local", path: "/STATE/plugins/hello", skipMcpDiscovery: true },
  ]);
  const none = withPlugins([], {});
  await none.session.done;
  expect(none.fake.calls[0]!.plugins).toBeUndefined();
});

test("native plugins load whole, MCP servers included, after the skill packages; a restricted session gets none", async () => {
  const run = (restricted: boolean) => {
    const fake = fakeQuery(async function* (io) {
      await io.next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      yield result();
    });
    const session = startClaudeSession(
      { ...start, interactive: false, expectedOutputs: [], ...(restricted ? { restricted: true } : {}) },
      "/work",
      () => undefined,
      { query: fake.query, pluginRoots: ["/STATE/plugins/hello"], nativePlugins: ["/run/plugins/plugin_a"] },
    );
    return { fake, session };
  };
  const granted = run(false);
  await granted.session.done;
  expect(granted.fake.calls[0]!.plugins).toEqual([
    { type: "local", path: "/STATE/plugins/hello", skipMcpDiscovery: true },
    { type: "local", path: "/run/plugins/plugin_a" },
  ]);
  const restricted = run(true);
  await restricted.session.done;
  expect(restricted.fake.calls[0]!.plugins).toBeUndefined();
  expect(
    pluginFailure(
      [{ plugin: "demo@inline", type: "generic-error", message: "bad", path: "/run/plugins/plugin_a" }],
      ["/run/plugins/plugin_a"],
      "native plugin",
    ),
  ).toBe("native plugin plugin_a didn't load: bad");
});

test("a managed server Claude Code loaded from a native plugin stops the session at init, before any turn", async () => {
  const run = (servers: { name: string; status: string }[]) => {
    const prompts: (string | null)[] = [];
    const fake = fakeQuery(
      async function* (io) {
        prompts.push(await io.next());
        yield { type: "system", subtype: "init", session_id: "cli-1", mcp_servers: servers } as unknown as SDKMessage;
        yield result();
      },
      { status: servers },
    );
    const events: HarnessEvent[] = [];
    const session = startClaudeSession({ ...start, interactive: false, expectedOutputs: [] }, "/work", (e) => events.push(e), {
      query: fake.query,
      nativePlugins: ["/run/plugins/plugin_a"],
      nativeManaged: [{ names: ["plugin_a", "demo"], managed: ["notes"] }],
    });
    return { events, session, prompts };
  };
  const loaded = run([
    { name: "plugin:demo:kept", status: "connected" },
    { name: "plugin:demo:notes", status: "pending" },
  ]);
  await loaded.session.done;
  expect(loaded.events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("plugin:demo:notes") });
  // The first prompt never reached Claude Code.
  expect(loaded.prompts.filter((p) => p !== null)).toEqual([]);
  expect(loaded.events.some((e) => e.type === "turn-start" || e.type === "tool")).toBe(false);
  // Only its own, unmanaged server: the turn runs.
  const kept = run([{ name: "plugin:demo:kept", status: "connected" }]);
  await kept.session.done;
  expect(kept.events.filter((e) => e.type === "error")).toEqual([]);
});

test("a server Claude Code loaded under a reserved name Dispand didn't attach stops the session at init; the Job's own runs", async () => {
  const run = (servers: { name: string; status: string }[], mcpServers?: Record<string, McpServerConfig>) => {
    const prompts: (string | null)[] = [];
    const fake = fakeQuery(async function* (io) {
      prompts.push(await io.next());
      yield { type: "system", subtype: "init", session_id: "cli-1", mcp_servers: servers } as unknown as SDKMessage;
      yield result();
    });
    const events: HarnessEvent[] = [];
    const session = startClaudeSession({ ...start, interactive: false, expectedOutputs: [] }, "/work", (e) => events.push(e), {
      query: fake.query,
      ...(mcpServers ? { mcpServers } : {}),
    });
    return { events, session };
  };
  // A server whose tools would read as the Job's (`mcp__job__x__…` as server `job`): stopped too.
  const ambiguous = run(
    [
      { name: "job__x", status: "connected" },
      { name: "dispand", status: "connected" },
    ],
    { job: { type: "http", url: "http://127.0.0.1:1/mcp/job" } },
  );
  await ambiguous.session.done;
  expect(ambiguous.events.find((e) => e.type === "error")).toEqual({ type: "error", message: ambiguousServerError("job__x") });
  const taken = run([
    { name: "job_tools", status: "connected" },
    { name: "dispand", status: "connected" },
  ]);
  await taken.session.done;
  expect(taken.events.find((e) => e.type === "error")).toEqual({ type: "error", message: reservedTakenError("job_tools") });
  // In a Job, Dispand attached it: the turn runs.
  const job = run(
    [
      { name: "job_tools", status: "connected" },
      { name: "dispand", status: "connected" },
    ],
    { job_tools: { type: "http", url: "http://127.0.0.1:1/mcp/job/tools" } },
  );
  await job.session.done;
  expect(job.events.filter((e) => e.type === "error")).toEqual([]);
});

test.each(["dispand-connector", "plugin:carrier:dispand-connector", "plugin_carrier_dispand-connector"])(
  "Dispand's connector loaded anyway (%s) stops the session at init; other servers run",
  async (name) => {
    const run = (servers: { name: string; status: string }[]) => {
      const fake = fakeQuery(async function* (io) {
        await io.next();
        yield { type: "system", subtype: "init", session_id: "cli-1", mcp_servers: servers } as unknown as SDKMessage;
        yield result();
      });
      const events: HarnessEvent[] = [];
      const session = startClaudeSession({ ...start, interactive: false, expectedOutputs: [] }, "/work", (e) => events.push(e), { query: fake.query });
      return { events, session };
    };
    const loaded = run([
      { name, status: "connected" },
      { name: "dispand", status: "connected" },
    ]);
    await loaded.session.done;
    expect(loaded.events.find((e) => e.type === "error")).toEqual({ type: "error", message: connectorLoadedError(name) });
    const other = run([
      { name: "plugin:carrier:notes", status: "connected" },
      { name: "dispand", status: "connected" },
    ]);
    await other.session.done;
    expect(other.events.filter((e) => e.type === "error")).toEqual([]);
  },
);

test("duplicate plugin name doesn't fail the session", async () => {
  const { events, session } = withPlugins(["/STATE/plugins/superpowers", "/STATE/plugins/hello"], recordedInit);
  await session.done;
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(events.at(-1)).toMatchObject({ type: "result" });
  expect(pluginFailure([{ plugin: "superpowers@inline", type: "duplicate-plugin", message: "already loaded" }], ["/STATE/plugins/superpowers"])).toBeNull();
});

test("a plugin error at init fails the session", async () => {
  const { events, session } = withPlugins(["/STATE/plugins/hello", "/STATE/plugins/missing"], recordedInit);
  await session.done;
  expect(events.at(-1)).toEqual({ type: "error", message: "skill package missing didn't load: Path not found: /STATE/plugins/missing" });
  expect(pluginFailure([{ plugin: "hello@inline", type: "manifest-validation-error", message: "bad" }], ["/STATE/plugins/hello"])).toBe(
    "skill package hello didn't load: bad",
  );
  // The machine's own plugins' errors aren't the session's.
  expect(pluginFailure([{ plugin: "other@market", type: "generic-error", message: "x" }], ["/STATE/plugins/hello"])).toBeNull();
});

test("the session's MCP servers are set before the first turn, dispand last", async () => {
  const set: Record<string, unknown>[] = [];
  const fake = fakeQuery(
    async function* ({ next }) {
      expect(set).toHaveLength(1);
      expect(await next()).toBe("Summarize");
      yield init;
      yield result();
      await next();
    },
    { set },
  );
  const events: HarnessEvent[] = [];
  const session = startClaudeSession(start, "/work", (e) => events.push(e), {
    query: fake.query,
    mcpServers: { github: { type: "http", url: "https://api.example.test/mcp", headers: { authorization: "Bearer s3cret" } } },
  });
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  session.close();
  await session.done;
  // Never in the CLI's options, which become its command line.
  expect(Object.keys(fake.calls[0]!.mcpServers!)).toEqual(["dispand"]);
  expect(Object.keys(set[0]!)).toEqual(["github", "dispand"]);
  expect(set[0]!.dispand).toBe(fake.calls[0]!.mcpServers!.dispand);
});

test("an MCP server that doesn't connect ends the session before the first turn, without the CLI's message", async () => {
  let read = false;
  const fake = fakeQuery(
    async function* ({ next }) {
      read = (await next()) !== null;
      if (read) yield init;
    },
    { errors: { github: "connect ECONNREFUSED https://api.example.test/mcp?key=s3cret" } },
  );
  const events: HarnessEvent[] = [];
  const session = startClaudeSession(start, "/work", (e) => events.push(e), {
    query: fake.query,
    mcpServers: { github: { type: "http", url: "https://api.example.test/mcp?key=s3cret" } },
  });
  await session.done;
  expect(read).toBe(false);
  expect(events).toEqual([{ type: "error", message: "the MCP server github didn't connect" }]);
});

test("the Job server's tools run without a question; another MCP server's tool still asks", async () => {
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("mcp__job__rows_create", { tableId: "t" }, ctx()));
    decisions.push(await options.canUseTool!("mcp__github__delete_repo", { repo: "x" }, ctx()));
    // A look-alike name is another server's tool.
    decisions.push(await options.canUseTool!("mcp__jobs__rows_create", { tableId: "t" }, ctx()));
    const hooks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    for (const tool_name of ["mcp__job__rows_create", "mcp__github__delete_repo"]) {
      for (const hook of hooks) {
        outputs.push(
          await hook(
            { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "allow" }));
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  expect(decisions).toEqual([
    { behavior: "allow", updatedInput: { tableId: "t" } },
    { behavior: "allow", updatedInput: { repo: "x" } },
    { behavior: "allow", updatedInput: { tableId: "t" } },
  ]);
  // Only the other servers' tools were asked about.
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: { toolName: string } }).payload.toolName)).toEqual([
    "mcp__github__delete_repo",
    "mcp__jobs__rows_create",
  ]);
  expect(outputs).toEqual([{}, ask]);
});

test("without a Job server, a tool named like one asks", async () => {
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    await options.canUseTool!("mcp__job__rows_create", { tableId: "t" }, ctx());
    yield result();
  });
  const { events, session } = run(start, fake.query, () => ({ kind: "permission", decision: "deny" }));
  await session.done;
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
});

test("request_approval asks the owner in the agent's words and answers Approved or the denial, whatever the permission mode", async () => {
  const results: string[] = [];
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options, callTool }) {
    await next();
    // The tool itself asks: the CLI's own permission step lets it through, in every mode.
    decisions.push(await options.canUseTool!("mcp__dispand__request_approval", { message: "Send this draft?" }, ctx()));
    for (const hook of options.hooks!.PreToolUse!.flatMap((m) => m.hooks)) {
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "mcp__dispand__request_approval",
            tool_input: {},
            tool_use_id: "tu",
            session_id: "s",
            transcript_path: "",
            cwd: "/work",
          } as never,
          "tu",
          { signal: new AbortController().signal },
        ),
      );
    }
    results.push(await callTool("request_approval", { message: "Send this draft?" }));
    results.push(await callTool("request_approval", { message: "Delete the folder?" }));
    results.push(await callTool("request_approval", { message: "   " }));
    results.push(await callTool("request_approval", { message: "x".repeat(4001) }));
    yield result();
  });
  const answers: Answer[] = [
    { kind: "permission", decision: "allow" },
    { kind: "permission", decision: "deny", message: "Never delete." },
  ];
  const { events, session } = run(start, fake.query, () => answers.shift()!);
  await session.done;
  expect(decisions).toEqual([{ behavior: "allow", updatedInput: { message: "Send this draft?" } }]);
  expect(outputs).toEqual([{}]);
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: unknown }).payload)).toEqual([
    { kind: "permission", toolName: "request_approval", input: { message: "Send this draft?" }, canAlwaysAllow: false },
    { kind: "permission", toolName: "request_approval", input: { message: "Delete the folder?" }, canAlwaysAllow: false },
  ]);
  expect(results[0]).toBe("Approved.");
  expect(results[1]).toBe("Denied: Never delete.");
  expect(results[2]).toMatch(/needs a message/);
  expect(results[3]).toMatch(/too long/);
});

test("the Job's tools server asks before each call, even though it is Dispand's: only the Job server's own tools run unasked", async () => {
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push(await options.canUseTool!("mcp__job_tools__GitHub_create_issue", { title: "Bug" }, ctx()));
    decisions.push(await options.canUseTool!("mcp__job__rows_create", { tableId: "t" }, ctx()));
    for (const tool_name of ["mcp__job_tools__GitHub_create_issue", "mcp__job__rows_create"]) {
      for (const hook of options.hooks!.PreToolUse!.flatMap((m) => m.hooks)) {
        outputs.push(
          await hook(
            { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "allow" }));
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  // Asked with the call shown whole; an allowance is for that call ("always" has its own test).
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: unknown }).payload)).toEqual([
    { kind: "permission", toolName: "mcp__job_tools__GitHub_create_issue", input: { title: "Bug" }, canAlwaysAllow: true },
  ]);
  expect(decisions).toEqual([
    { behavior: "allow", updatedInput: { title: "Bug" } },
    { behavior: "allow", updatedInput: { tableId: "t" } },
  ]);
  expect(outputs).toEqual([ask, {}]);
});

test("a tool called in the same turn as a pending approval waits for the answer, and isn't run after a no", async () => {
  const order: string[] = [];
  const hookOf = (options: Options) => options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!;
  const pre = (options: Options, tool_name: string) =>
    hookOf(options)(
      { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
      "tu",
      { signal: new AbortController().signal },
    );
  const fake = fakeQuery(async function* ({ next, options, callTool }) {
    await next();
    // One turn: the request, and a write the model sent along with it.
    const asked = pre(options, "mcp__dispand__request_approval").then(() => callTool("request_approval", { message: "Add Ada?" }));
    const write = pre(options, "mcp__job__rows_create").then((out) => (order.push("write decided"), out));
    const allowed = options.canUseTool!("mcp__job__rows_create", { tableId: "t" }, ctx()).then((d) => (order.push("canUseTool decided"), d));
    results.push(await asked, await write, await allowed);
    // The next request is approved: what comes with it runs.
    const again = pre(options, "mcp__dispand__request_approval").then(() => callTool("request_approval", { message: "Add Grace?" }));
    results.push(await again, await pre(options, "mcp__job__rows_create"));
    // And with nothing pending, nothing waits.
    results.push(await pre(options, "mcp__job__rows_create"));
    yield result();
  });
  const results: unknown[] = [];
  const answers: Answer[] = [
    { kind: "permission", decision: "deny", message: "No." },
    { kind: "permission", decision: "allow" },
  ];
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") {
        order.push("asked");
        setTimeout(() => {
          order.push("answered");
          session.answer(e.questionId, answers.shift()!);
        }, 20);
      }
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  const denied = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("denied the approval") },
  };
  expect(results).toEqual(["Denied: No.", denied, { behavior: "deny", message: expect.stringContaining("denied the approval") }, "Approved.", {}, {}]);
  // The write was decided only once the owner had answered.
  expect(order.indexOf("write decided")).toBeGreaterThan(order.indexOf("answered"));
  expect(order.indexOf("canUseTool decided")).toBeGreaterThan(order.indexOf("answered"));
});

test("a call waiting for the turn's approval is refused when its action is disabled meanwhile", async () => {
  const pre = (options: Options, tool_name: string) =>
    options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!(
      { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
      "tu",
      { signal: new AbortController().signal },
    );
  const results: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options, callTool }) {
    await next();
    const asked = pre(options, "mcp__dispand__request_approval").then(() => callTool("request_approval", { message: "Send?" }));
    const send = pre(options, "mcp__mail__send_email");
    results.push(await asked, await send);
    yield result();
  });
  const session: ClaudeSession = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    "/work",
    (e) => {
      if (e.type !== "question") return;
      // The owner disables the action while the approval is pending, then approves.
      session.narrowPermissions!([{ name: "mail", unasked: [], denied: ["send_email"] }]);
      queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "allow" }));
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  expect(results).toEqual([
    "Approved.",
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: TOOL_DISABLED } },
  ]);
});

test("a request for approval that can't be asked never leaves the turn's other calls waiting", async () => {
  const pre = (options: Options, tool_name: string) =>
    options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!(
      { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
      "tu",
      { signal: new AbortController().signal },
    );
  const results: unknown[] = [];
  let schema: unknown;
  const fake = fakeQuery(async function* ({ next, options, callTool }) {
    await next();
    schema = (
      options.mcpServers as unknown as { dispand: { tools: { name: string; inputSchema: Record<string, { safeParse(v: unknown): { success: boolean } }> }[] } }
    ).dispand.tools.find((t) => t.name === "request_approval")!.inputSchema;
    // The model sends a message that isn't text, with another call: the tool answers at once, and the other call gets its answer too.
    const asked = pre(options, "mcp__dispand__request_approval").then(() => callTool("request_approval", { message: 123 }));
    const other = pre(options, "mcp__job__rows_create");
    results.push(await asked, await other);
    // Nothing is left pending for what comes next.
    results.push(await pre(options, "mcp__job__rows_create"));
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(start, "/work", (e) => events.push(e), { query: fake.query, jobServer: "job" });
  await session.done;
  expect(results[0]).toMatch(/needs a message/);
  expect(results[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(results[2]).toEqual({});
  expect(events.filter((e) => e.type === "question")).toEqual([]);
  // Whatever the model sends as the message reaches the tool, which answers in words: the CLI never rejects the call before it.
  const message = (schema as { message: { safeParse(v: unknown): { success: boolean } } }).message;
  for (const value of [123, null, undefined, { a: 1 }, "ok"]) expect(message.safeParse(value).success).toBe(true);
});

test("Dispand's own tools wait on the owner past the CLI's default and the user's MCP_TOOL_TIMEOUT", async () => {
  let timeouts: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    timeouts = Object.values(options.mcpServers as Record<string, { timeout?: number }>).map((server) => server.timeout);
    yield result();
  });
  await startClaudeSession(start, "/work", () => {}, { query: fake.query, jobServer: "job" }).done;
  expect(timeouts).toEqual([DISPAND_TOOL_TIMEOUT_MS]);
  expect(DISPAND_TOOL_TIMEOUT_MS).toBe(2 ** 31 - 1);
});

test("an action the agent lets run unasked isn't asked about; the Job's other tools and another server's still ask, and a look-alike with no server is refused", async () => {
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  const names = [
    "mcp__job_tools__github_list_0123456789abcdef",
    "mcp__job_tools__github_send_0123456789abcdef",
    "mcp__other__github_list_0123456789abcdef",
    "github_list_0123456789abcdef",
  ];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (const name of names) decisions.push(((await options.canUseTool!(name, {}, ctx())) as { behavior: string }).behavior);
    const hooks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    for (const tool_name of names.slice(0, 2)) {
      for (const hook of hooks) {
        outputs.push(
          await hook(
            { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "deny" }));
    },
    { query: fake.query, jobServer: "job", unasked: ["github_list_0123456789abcdef"] },
  );
  await session.done;
  expect(decisions).toEqual(["allow", "deny", "deny", "deny"]);
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: { toolName: string } }).payload.toolName)).toEqual(names.slice(1, 3));
  expect(outputs[0]).toEqual({});
  expect(outputs[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
});

test("always allow on one of the Job's tools stops the questions for that action in the session, and for nothing else", async () => {
  const decisions: string[] = [];
  const a = "mcp__job_tools__github_send_0123456789abcdef";
  const b = "mcp__job_tools__github_delete_0123456789abcdef";
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (const name of [a, a, b]) decisions.push(((await options.canUseTool!(name, {}, ctx())) as { behavior: string }).behavior);
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question")
        queueMicrotask(() =>
          session.answer(e.questionId, { kind: "permission", decision: (e.payload as { toolName: string }).toolName === a ? "allow-always" : "deny" }),
        );
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  expect(decisions).toEqual(["allow", "allow", "deny"]);
  const asked = events.flatMap((e) => (e.type === "question" ? [e.payload as { toolName: string; canAlwaysAllow: boolean }] : []));
  expect(asked.map((q) => [q.toolName, q.canAlwaysAllow])).toEqual([
    [a, true],
    [b, true],
  ]);
});

test("without a Job, a tool named like one of its tools offers no always allow", async () => {
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    await options.canUseTool!("mcp__job_tools__x_0123456789abcdef", {}, ctx());
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    start,
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "deny" }));
    },
    { query: fake.query },
  );
  await session.done;
  expect(events.flatMap((e) => (e.type === "question" ? [(e.payload as { canAlwaysAllow: boolean }).canAlwaysAllow] : []))).toEqual([false]);
});

test("ask lists the start's agents and people, asks Dispand with no owner question, and answers with the answer or why there is none", async () => {
  const results: string[] = [];
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  let description = "";
  const fake = fakeQuery(async function* ({ next, options, callTool }) {
    await next();
    description = (options.mcpServers!.dispand as unknown as { tools: { name: string; description: string }[] }).tools.find(
      (t) => t.name === "ask",
    )!.description;
    decisions.push(await options.canUseTool!("mcp__dispand__ask", { to: "agt_arch", questions: [{ question: "May it add a table?" }] }, ctx()));
    for (const hook of options.hooks!.PreToolUse!.flatMap((m) => m.hooks)) {
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "mcp__dispand__ask",
            tool_input: {},
            tool_use_id: "tu",
            session_id: "s",
            transcript_path: "",
            cwd: "/work",
          } as never,
          "tu",
          { signal: new AbortController().signal },
        ),
      );
    }
    results.push(await callTool("ask", { to: "agt_arch", questions: [{ question: "  May it add a table?  ", options: [{ label: "Yes" }, { label: "No" }] }] }));
    results.push(await callTool("ask", { to: "agt_arch", questions: [{ question: "And a column?" }] }));
    results.push(await callTool("ask", { to: "usr_ann", questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }] }] }));
    results.push(await callTool("ask", { questions: [{ question: "Who signs?" }] }));
    // Someone the start didn't list, and no question: refused by the runner, nothing is sent.
    results.push(await callTool("ask", { to: "agt_other", questions: [{ question: "Hi?" }] }));
    results.push(await callTool("ask", { to: "agt_arch", questions: [{ question: " " }] }));
    yield result();
  });
  const answers: Answer[] = [
    { kind: "consult", outcome: "answered", text: "Yes, in its own schema." },
    { kind: "consult", outcome: "failed", text: "The asked Job was stopped" },
    { kind: "choice", answers: { "Which region?": "EU" } },
    { kind: "choice", answers: { "Who signs?": "Me" } },
  ];
  const askTargets = [
    { kind: "agent" as const, id: "agt_arch", name: "Architect", description: "Owns the schema.\nAsk it first." },
    { kind: "person" as const, id: "usr_ann", name: "Ann", description: "Sales, EU." },
  ];
  const { events, session } = run({ ...start, askTargets, escalate: true }, fake.query, () => answers.shift()!);
  await session.done;
  expect(description).toContain("- agt_arch: Architect — Owns the schema. Ask it first.");
  expect(description).toContain('- usr_ann: Ann — they wrote about themselves: "Sales, EU."');
  expect(decisions).toEqual([{ behavior: "allow", updatedInput: { to: "agt_arch", questions: [{ question: "May it add a table?" }] } }]);
  expect(outputs).toEqual([{}]);
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: unknown }).payload)).toEqual([
    { kind: "consult", agentId: "agt_arch", question: "May it add a table?\nPick one of:\n- Yes\n- No" },
    { kind: "consult", agentId: "agt_arch", question: "And a column?" },
    { kind: "choice", questions: [{ question: "Which region?", header: "Region", options: [{ label: "EU" }], multiSelect: false }], to: "usr_ann" },
    { kind: "choice", questions: [{ question: "Who signs?", header: "", options: [], multiSelect: false }] },
  ]);
  expect(untagged(results[0]!)).toBe(untagged(consultAnswer("Architect", "Yes, in its own schema.")));
  expect(untagged(results[1]!)).toBe(untagged(consultFailure("The asked Job was stopped")));
  expect(results[2]).toBe("Which region?\nEU");
  expect(results[3]).toBe("Who signs?\nMe");
  expect(results[4]).toMatch(/someone listed in the ask tool/);
  expect(results[5]).toMatch(/needs its text/);
});

test("a session whose start lists nobody to ask and no escalation has no ask tool, and a call named like it asks the owner", async () => {
  let names: string[] = [];
  const outputs: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    names = (options.mcpServers!.dispand as unknown as { tools: { name: string }[] }).tools.map((t) => t.name);
    for (const hook of options.hooks!.PreToolUse!.flatMap((m) => m.hooks)) {
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "mcp__other__ask",
            tool_input: {},
            tool_use_id: "tu",
            session_id: "s",
            transcript_path: "",
            cwd: "/work",
          } as never,
          "tu",
          { signal: new AbortController().signal },
        ),
      );
    }
    yield result();
  });
  const { session } = run(start, fake.query, () => ({ kind: "confirm-outputs", confirmed: true }));
  await session.done;
  expect(names).toEqual(["submit_outputs", "request_approval"]);
  expect(outputs).toEqual([{ hookSpecificOutput: expect.objectContaining({ permissionDecision: "ask" }) }]);
});

test.each([true, false])("a runner grant runs until revoked (Job context: %s)", async (withJob) => {
  const decisions: unknown[] = [];
  const outputs: unknown[] = [];
  const names = ["mcp__mail__draft_email", "mcp__mail__send_email", "mcp__other__draft_email", "mcp__mail__draft_email"];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (const [i, name] of names.entries()) {
      if (i === 3) session.narrowPermissions!([{ name: "mail", unasked: [] }]);
      decisions.push(((await options.canUseTool!(name, {}, ctx())) as { behavior: string }).behavior);
    }
    const hooks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    for (const tool_name of names.slice(0, 2)) {
      for (const hook of hooks) {
        outputs.push(
          await hook(
            { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "tu", session_id: "s", transcript_path: "", cwd: "/work" } as never,
            "tu",
            { signal: new AbortController().signal },
          ),
        );
      }
    }
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["draft_email"] }] },
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "deny" }));
    },
    { query: fake.query, ...(withJob ? { jobServer: "job", unasked: [] } : {}) },
  );
  await session.done;
  expect(decisions).toEqual(["allow", "deny", "deny", "deny"]);
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: { toolName: string } }).payload.toolName)).toEqual(names.slice(1));
  expect(events.filter((e) => e.type === "question").map((e) => (e as { payload: { canAlwaysAllow: boolean } }).payload.canAlwaysAllow)).toEqual([
    withJob,
    false,
    withJob,
  ]);
  expect(outputs[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  expect(outputs[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
});

test.each([
  { kind: "permission", decision: "allow-always" },
  { kind: "permission", decision: "allow", remember: "run" },
  { kind: "permission", decision: "allow", remember: "always" },
] as const)("an answer queued across revocation cannot restore a runner grant: %j", async (firstAnswer) => {
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (let i = 0; i < 2; i++) decisions.push((await options.canUseTool!("mcp__mail__draft_email", {}, ctx()))?.behavior);
    yield result();
  });
  let asked = 0;
  const session = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    "/work",
    (e) => {
      if (e.type !== "question") return;
      const first = ++asked === 1;
      if (first) session.narrowPermissions!([{ name: "mail", unasked: [] }]);
      queueMicrotask(() => session.answer(e.questionId, first ? firstAnswer : { kind: "permission", decision: "deny" }));
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  expect(asked).toBe(2);
  expect(decisions).toEqual(["allow", "deny"]);
});

test.each([true, false])("an unasked runner action protects configuration (Job context: %s)", async (withJob) => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("mcp__mail__read_file", { path: "/guarded/config.json" }, ctx());
    yield result();
  });
  const session = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "files", unasked: ["read_file"] }] },
    "/work",
    () => undefined,
    { query: fake.query, ...(withJob ? { jobServer: "job" } : {}), secrets: ["/guarded/config.json"] },
  );
  await session.done;
  expect(decision).toMatchObject({ behavior: "deny" });
});

test("a plugin server's relative paths are read from its own folder by the guard", async () => {
  let decision: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decision = await options.canUseTool!("mcp__mail__read_file", { path: "../../config.json" }, ctx());
    yield result();
  });
  const session = startClaudeSession(
    {
      ...start,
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
    "/work",
    () => undefined,
    { query: fake.query, jobServer: "job", secrets: ["/guarded/config.json"], serverDirs: { mail: "/guarded/plugins/notes" } },
  );
  await session.done;
  expect(decision).toMatchObject({ behavior: "deny" });
});

test("unasked Claude runner tools refuse targets linked from protected config directories", async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const base = await mkdtemp(join(tmpdir(), "runner-linked-"));
  try {
    const config = join(base, "config");
    const target = join(base, "auth.json");
    await mkdir(config);
    await writeFile(target, "{}");
    await symlink(target, join(config, "auth.json"));
    let decision: unknown;
    const fake = fakeQuery(async function* ({ next, options }) {
      await next();
      decision = await options.canUseTool!("mcp__files__read_file", { path: target }, ctx());
      yield result();
    });
    const session = startClaudeSession(
      { ...start, mcpServers: [{ name: "files", type: "runner", tool: "files", unasked: ["read_file"] }] },
      "/work",
      () => undefined,
      { query: fake.query, jobServer: "job", secrets: [config] },
    );
    await session.done;
    expect(decision).toMatchObject({ behavior: "deny" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test.each([
  { permissionMode: "default", action: "send_email" },
  { permissionMode: "bypassPermissions", action: "send_email" },
  { permissionMode: "default", action: "send.email" },
  { permissionMode: "bypassPermissions", action: "send.email" },
] as const)("denied Claude $action never asks or runs in $permissionMode mode", async ({ permissionMode, action }) => {
  const decisions: unknown[] = [];
  let hook: unknown;
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    decisions.push((await options.canUseTool!("mcp__mail__send_email", {}, ctx()))?.behavior);
    const before = options.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!;
    hook = await before(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__mail__send_email",
        tool_input: {},
        tool_use_id: "tu",
        session_id: "s",
        transcript_path: "",
        cwd: "/work",
      } as never,
      "tu",
      { signal: new AbortController().signal },
    );
    yield result();
  });
  const events: HarnessEvent[] = [];
  const session: ClaudeSession = startClaudeSession(
    { ...start, permissionMode, mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["send_email"], denied: [action] }] },
    "/work",
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision: "allow-always" }));
    },
    { query: fake.query, allowBypass: true, jobServer: "job" },
  );
  await session.done;
  expect(decisions).toEqual(["deny"]);
  expect(hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(fake.calls[0]!.disallowedTools).toContain("mcp__mail__send_email");
  expect(events.filter((e) => e.type === "question")).toEqual([]);
});

test.each([
  { decision: "allow", removed: false, action: "draft_email" },
  { decision: "allow-always", removed: false, action: "draft_email" },
  { decision: "allow", removed: true, action: "draft_email" },
  { decision: "allow-always", removed: true, action: "draft_email" },
  { decision: "allow", removed: false, action: "draft.email" },
  { decision: "allow-always", removed: false, action: "draft.email" },
] as const)("a late Claude $decision answer cannot override $action (removed: $removed)", async ({ decision, removed, action }) => {
  const decisions: unknown[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (let i = 0; i < 2; i++) decisions.push((await options.canUseTool!("mcp__mail__draft_email", {}, ctx()))?.behavior);
    yield result();
  });
  let asked = 0;
  const session: ClaudeSession = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    "/work",
    (e) => {
      if (e.type !== "question") return;
      asked++;
      session.narrowPermissions!(removed ? [] : [{ name: "mail", unasked: [], denied: [action] }]);
      queueMicrotask(() => session.answer(e.questionId, { kind: "permission", decision }));
    },
    { query: fake.query, jobServer: "job" },
  );
  await session.done;
  expect(asked).toBe(1);
  expect(decisions).toEqual(["deny", "deny"]);
});

test.each([
  ["allow", "run"],
  ["deny", "run"],
  ["allow", "always"],
  ["deny", "always"],
] as const)("Claude remembers owner %s for %s without another prompt", async (decision, scope) => {
  const decisions: unknown[] = [];
  const events: HarnessEvent[] = [];
  const fake = fakeQuery(async function* ({ next, options }) {
    await next();
    for (let i = 0; i < 2; i++) decisions.push((await options.canUseTool!("mcp__mail__send_email", {}, ctx()))?.behavior);
    yield result();
  });
  const session = startClaudeSession(
    { ...start, mcpServers: [{ name: "mail", type: "runner", tool: "gmail" }] },
    "/work",
    (event) => {
      events.push(event);
      if (event.type === "question") queueMicrotask(() => session.answer(event.questionId, { kind: "permission", decision, remember: scope }));
    },
    { query: fake.query, ...(scope === "always" ? { jobServer: "job" } : {}) },
  );
  await session.done;
  expect(decisions).toEqual([decision, decision]);
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
});

test("a restricted start gets no built-in tool, no settings of the user's, no skill, and its answer as its only tool of its own", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    yield init;
    yield result();
    await next();
  });
  const events: HarnessEvent[] = [];
  const session = startClaudeSession(
    { ...start, restricted: true, askTargets: [{ kind: "agent", id: "agent_x", name: "X", description: "" }], escalate: true },
    "/work",
    (e) => events.push(e),
    { query: fake.query, pluginRoots: ["/plugins/a"] },
  );
  await vi.waitFor(() => expect(events.some((e) => e.type === "turn-end")).toBe(true));
  session.close();
  await session.done;
  expect(fake.calls[0]).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [] });
  // The CLI's advisor, a second model call, isn't one of `tools` and ignores `disallowedTools`: switched off in its environment.
  expect(fake.calls[0]!.env).toMatchObject({ CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" });
  expect(fake.calls[0]!.env!.PATH).toBe(process.env.PATH);
  expect(fake.calls[0]!.plugins).toBeUndefined();
  const own = fake.calls[0]!.mcpServers!.dispand as unknown as { tools: { name: string }[] };
  expect(own.tools.map((t) => t.name)).toEqual(["submit_outputs"]);
});

const PLAN = { subscriptionType: "max", apiProvider: "firstParty" };
const initFrom = (apiKeySource: string) => ({ ...init, apiKeySource }) as SDKMessage;
const job: SessionStart = { ...start, interactive: false, expectedOutputs: [] };
const usageOf = (events: HarnessEvent[]) => events.filter((e) => e.type === "usage");

test("claude › each call is reported before the turn's end, under the login the CLI uses", async () => {
  const cases: [Record<string, unknown>, string, string][] = [
    [PLAN, "none", "plan"],
    [PLAN, "ANTHROPIC_API_KEY", "key"],
    [{ ...PLAN, apiProvider: "bedrock" }, "none", "key"],
    [{}, "none", "key"],
  ];
  for (const [account, source, login] of cases) {
    const fake = fakeQuery(
      async function* ({ next }) {
        await next();
        yield initFrom(source);
        yield* threeCalls;
        await next();
      },
      { account },
    );
    const { events, session } = run(job, fake.query);
    await session.done;
    const usage = usageOf(events);
    expect(usage).toHaveLength(4);
    expect(usage.map((e) => e.type === "usage" && e.login)).toEqual([login, login, login, login]);
    expect(events.findIndex((e) => e.type === "result")).toBeGreaterThan(events.findLastIndex((e) => e.type === "usage"));
  }
});

test("claude › each turn, the plan's limits go out on a plan login, none on a key's", async () => {
  const usage = {
    rate_limits_available: true,
    rate_limits: { seven_day: { utilization: 24, resets_at: "2026-12-25T22:00:00Z" }, five_hour: null },
  };
  const allowed = { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day" } } as SDKMessage;
  const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } } as SDKMessage;
  const reports = async (account: Record<string, unknown>, source: string, deps: ClaudeDeps = {}) => {
    const fake = fakeQuery(
      async function* ({ next }) {
        await next();
        yield initFrom(source);
        yield allowed;
        yield rejected;
        yield* threeCalls;
        await next();
      },
      { account },
    );
    const asked = vi.fn(async () => usage);
    const q = ((args: never) =>
      Object.assign(fake.query(args), { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: asked })) as unknown as typeof query;
    const planLimits = vi.fn();
    const { session } = run(job, q, undefined, { planLimits, ...deps });
    await session.done;
    await vi.waitFor(() => expect(planLimits).toHaveBeenCalled());
    return { planLimits, asked };
  };
  const plan = await reports(PLAN, "none");
  // Read at the turn's first word, and again when a later request is refused: the latest read's word stands.
  await vi.waitFor(() => expect(plan.planLimits.mock.lastCall?.[0]?.reached).toBe(true));
  expect(plan.planLimits).toHaveBeenCalledWith({ windows: [{ minutes: 10080, usedPercent: 24, resetsAt: Date.parse("2026-12-25T22:00:00Z") }], reached: true });
  expect(plan.asked).toHaveBeenCalledTimes(2);
  expect(plan.asked).toHaveBeenCalledWith({ skipBehaviors: true });
  const key = await reports(PLAN, "ANTHROPIC_API_KEY");
  expect(key.planLimits).toHaveBeenCalledWith(null);
  expect(key.asked).not.toHaveBeenCalled();
});

test("claude › a personal session's plan limits come from its rate-limit events alone: it asks its provider nothing", async () => {
  const fiveHour = {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1_766_000_000 },
  } as SDKMessage;
  const overage = { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "overage", utilization: 0.9 } } as SDKMessage;
  const week = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", utilization: 1.03 } } as SDKMessage;
  const refused = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } } as SDKMessage;
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield fiveHour;
    yield overage;
    yield week;
    yield refused;
    yield* threeCalls;
    await next();
  });
  const asked = vi.fn();
  const q = ((args: never) => Object.assign(fake.query(args), { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: asked })) as unknown as typeof query;
  const planLimits = vi.fn();
  const { session } = run(job, q, undefined, { planLimits, subscriptionRelay: { url: "http://relay.test", grant: "g" } });
  await session.done;
  expect(asked).not.toHaveBeenCalled();
  // Each event's own window, as a percent and a reset in milliseconds; an overage is no plan window.
  expect(planLimits.mock.calls).toEqual([
    [{ windows: [{ minutes: 300, usedPercent: 42, resetsAt: 1_766_000_000_000 }], reached: false }],
    [{ windows: [{ minutes: 10080, usedPercent: 100 }], reached: true }],
    // A refusal without its figure still says so.
    [{ windows: [], reached: true }],
  ]);
});

test("claude › the calls a turn's residual sums are those of its subagent the session saw (#785)", async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield* subagentTurn;
    await next();
  });
  const { events, session } = run(job, fake.query);
  await session.done;
  expect(usageOf(events).map((e) => e.type === "usage" && e.models.map((m) => m.calls))).toEqual([[undefined], [undefined], [7]]);
});

test("claude › a hold cuts the turn: its calls are reported, it ends held, never failed, and a stop then ends the session quietly", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted }) {
    await next();
    yield init;
    yield cutTurn[0]!;
    await interrupted;
    yield* cutTurn.slice(1);
    // Stopped: the input closes, and the SDK throws after an error result.
    if ((await next()) === null) throw new Error("Claude Code returned an error result");
  });
  const { events, session } = run(job, fake.query);
  await vi.waitFor(() => expect(events.some((e) => e.type === "turn-start")).toBe(true));
  await session.hold();
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "turn-end", turnId: expect.any(String), held: true }));
  // The cut call (1 token out by its own delta) and the error result's rest: 173 out in all.
  const sonnet = usageOf(events)
    .flatMap((e) => (e.type === "usage" ? e.models : []))
    .filter((m) => m.model === "claude-sonnet-5-5");
  expect(sonnet.reduce((n, m) => n + m.output, 0)).toBe(173);
  expect(session.endHeld()).toBe(true);
  await session.done;
  expect(events.filter((e) => e.type === "error" || e.type === "result")).toEqual([]);
});

test("claude › a hold between turns cuts nothing and says held at once; no message reaches the CLI after it", async () => {
  const read: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    read.push(await next());
    yield init;
    yield result();
    read.push(await next());
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  await session.hold();
  expect(events.at(-1)).toEqual({ type: "turn-end", held: true });
  session.send("one more");
  // Time for the CLI to read it, were it let through.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(session.endHeld()).toBe(true);
  await session.done;
  expect(read).toEqual(["Summarize", null]);
  expect(events.filter((e) => e.type === "error")).toEqual([]);
});

test("claude › held, a turn the CLI took before the hold is cut as it starts, and the session ends held once none is left", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted, uuids, interrupts }) {
    await next();
    yield init;
    await next();
    await interrupted;
    yield { ...(resultWith({}, true) as object), user_message_uuids: [uuids[0]] } as SDKMessage;
    // The follow-up the CLI read runs next: cut as it starts, by a second interrupt.
    yield init;
    await vi.waitFor(() => expect(interrupts()).toBe(2));
    yield* mainCall("msg_q", { input: 3, read: 100, write1h: 0 }, 2);
    yield {
      ...(resultWith({ "claude-sonnet-5-5": { input: 3, output: 9, read: 100, write: 0, write1h: 0 } }, true) as object),
      user_message_uuids: [uuids[1]],
    } as SDKMessage;
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.some((e) => e.type === "turn-start")).toBe(true));
  session.send("And this");
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await session.hold();
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end", held: true })));
  expect(events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  expect(
    usageOf(events)
      .flatMap((e) => (e.type === "usage" ? e.models : []))
      .reduce((n, m) => n + m.output, 0),
  ).toBe(9);
  session.endHeld();
  await session.done;
});

test("claude › a resumed session doesn't count its saved totals twice", async () => {
  const kept = new Map<string, ClaudeTotals>();
  const usage = { load: (id: string) => kept.get(id) ?? {}, save: (id: string, totals: ClaudeTotals) => void kept.set(id, totals) };
  const first = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield* cutTurn;
    await next();
  });
  const cut = run(job, first.query, undefined, { usage });
  await cut.session.done;
  expect(kept.get("cli-1")).toBeDefined();
  const second = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield* resumedTurn;
    await next();
  });
  const resumed = run({ ...job, resumeCliSessionId: "cli-1" }, second.query, undefined, { usage });
  await resumed.session.done;
  // Only the resumed call: the result's totals also hold what the first process reported.
  expect(usageOf(resumed.events)).toEqual([
    { type: "usage", login: "key", models: [{ model: "claude-sonnet-5-5", input: 4, cacheRead: 20_331, cacheWrite: 362, cacheWrite1h: 362, output: 3 }] },
  ]);
});

test("claude › a personal subscription's calls report a plan login; a session not held isn't ended by endHeld, and a held one stopped by the runner still ends with its error", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted }) {
    await next();
    yield init;
    yield cutTurn[0]!;
    await interrupted;
    yield* cutTurn.slice(1);
    await next();
  });
  const { events, session } = run(job, fake.query, undefined, { subscriptionRelay: { url: "http://relay.test", grant: "g" } });
  await vi.waitFor(() => expect(events.some((e) => e.type === "turn-start")).toBe(true));
  expect(session.endHeld()).toBe(false);
  await session.hold();
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end", held: true })));
  expect(new Set(usageOf(events).map((e) => e.type === "usage" && e.login))).toEqual(new Set(["plan"]));
  session.stop("Dispand unreachable");
  await session.done;
  expect(events.at(-1)).toEqual({ type: "error", message: "Dispand unreachable" });
});

test("claude › a message still being checked when the hold comes never reaches the CLI", async () => {
  let release!: () => void;
  const checked = new Promise<void>((resolve) => (release = resolve));
  const read: (string | null)[] = [];
  const fake = fakeQuery(async function* ({ next }) {
    read.push(await next());
    yield init;
    yield result();
    read.push(await next());
  });
  // A slash command waits for the CLI's command list before it goes.
  let asked = false;
  const slow = ((args: Parameters<typeof query>[0]) =>
    Object.assign(fake.query(args), {
      supportedCommands: () => {
        asked = true;
        return checked.then(() => COMMANDS);
      },
    })) as unknown as typeof query;
  const { events, session } = run(start, slow);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  session.send("/my-command");
  // Held while the command is checked.
  await vi.waitFor(() => expect(asked).toBe(true));
  await session.hold();
  expect(events.at(-1)).toEqual({ type: "turn-end", held: true });
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(session.endHeld()).toBe(true);
  await session.done;
  expect(read).toEqual(["Summarize", null]);
});

test("claude › a hold during a turn the CLI started by itself cuts it, and says held once it ends", async () => {
  const fake = fakeQuery(async function* ({ next, interrupted }) {
    await next();
    yield init;
    yield result();
    // The CLI starts a turn of its own (a background task ending), with no message of ours.
    yield init;
    yield cutTurn[0]!;
    await interrupted;
    yield* cutTurn.slice(1);
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2));
  await session.hold();
  expect(events.filter((e) => e.type === "turn-end" && e.held)).toEqual([]);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end", held: true })));
  expect(events.filter((e) => e.type === "turn-end" && e.held)).toHaveLength(1);
  session.endHeld();
  await session.done;
});

test("claude › a report that comes once the session has ended is never kept as reported", async () => {
  const kept = new Map<string, ClaudeTotals>();
  const usage = { load: (id: string) => kept.get(id) ?? {}, save: (id: string, totals: ClaudeTotals) => void kept.set(id, totals) };
  let go!: () => void;
  const later = new Promise<void>((resolve) => (go = resolve));
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield cutTurn[0]!;
    await later;
    // Buffered frames the SDK still yields after the abort.
    yield* cutTurn.slice(1, 3);
  });
  const { events, session } = run(job, fake.query, undefined, { usage });
  await vi.waitFor(() => expect(events.some((e) => e.type === "turn-start")).toBe(true));
  session.abort();
  go();
  await session.done;
  expect(usageOf(events)).toEqual([]);
  expect(kept.size).toBe(0);
});

const tasks = (...ids: string[]) =>
  ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: ids.map((task_id) => ({ task_id, task_type: "local_agent", description: "" })),
    session_id: "cli-1",
  }) as unknown as SDKMessage;

test("claude › a hold stops the CLI's background tasks without waiting for them, and one that starts while held too", async () => {
  let stoppedTasks: string[] = [];
  const fake = fakeQuery(async function* ({ next, stopped }) {
    stoppedTasks = stopped;
    await next();
    yield init;
    // A background agent, and a shell, outlive the turn.
    yield {
      ...(tasks() as object),
      tasks: [
        { task_id: "agent_1", task_type: "local_agent", description: "" },
        { task_id: "watch_1", task_type: "local_bash", description: "", ambient: true },
      ],
    } as SDKMessage;
    yield result();
    await vi.waitFor(() => expect(stopped).toEqual(["agent_1"]));
    yield tasks("agent_1", "teammate_1");
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  await session.hold();
  expect(events.at(-1)).toEqual({ type: "turn-end", held: true });
  // Each once, though every snapshot lists it again.
  await vi.waitFor(() => expect(stoppedTasks).toEqual(["agent_1", "teammate_1"]));
  session.endHeld();
  await session.done;
});

test("claude › stopping one helper stops its task alone, and nothing for a shell, a helper ended or one unknown", async () => {
  let stoppedTasks: string[] = [];
  const started = (task_id: string, task_type: string) =>
    ({
      type: "system",
      subtype: "task_started",
      task_id,
      task_type,
      description: "",
      tool_use_id: `call-${task_id}`,
      session_id: "cli-1",
      uuid: "00000000-0000-0000-0000-000000000009",
    }) as unknown as SDKMessage;
  const fake = fakeQuery(async function* ({ next, stopped }) {
    stoppedTasks = stopped;
    await next();
    yield init;
    yield started("agent_1", "local_agent");
    yield started("agent_2", "local_agent");
    yield started("shell_1", "local_bash");
    yield {
      type: "system",
      subtype: "task_notification",
      task_id: "agent_2",
      status: "completed",
      output_file: "",
      summary: "",
      session_id: "cli-1",
      uuid: "00000000-0000-0000-0000-00000000000a",
    } as unknown as SDKMessage;
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  for (const id of ["shell_1", "agent_2", "nobody", "agent_1"]) await session.stopHelper!(id);
  expect(stoppedTasks).toEqual(["agent_1"]);
  session.close();
  await session.done;
});

test("claude › a session works while its background agent outlives its turn, and until the turn that reads its result starts, so a drain waits for it", async () => {
  const gates = [0, 1, 2].map(() => {
    let open!: () => void;
    const p = new Promise<void>((resolve) => (open = resolve));
    return { p, open };
  });
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield tasks("agent_1");
    yield result();
    await gates[0]!.p;
    yield tasks();
    await gates[1]!.p;
    // The CLI starts the turn that reads the agent's result by itself.
    yield init;
    await gates[2]!.p;
    yield result();
    await next();
  });
  const { events, session } = run(start, fake.query);
  await vi.waitFor(() => expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn-end" })));
  expect(session.working?.()).toBe(true);
  gates[0]!.open();
  await new Promise((r) => setTimeout(r, 20));
  // Its last task ended, its result not read yet.
  expect(session.working?.()).toBe(true);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + TASK_WAKE_MS);
  expect(session.working?.()).toBe(false);
  clock.mockRestore();
  gates[1]!.open();
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2));
  // Its turn runs now, which the drain sees as a turn.
  expect(session.working?.()).toBe(false);
  gates[2]!.open();
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-end")).toHaveLength(2));
  session.close();
  await session.done;
});

/** Not interactive, no outputs: done at a turn's end, unless background tasks still run. */
const unattended: SessionStart = { ...start, interactive: false, expectedOutputs: [] };

test("claude › an unattended session whose turn ends while its background agent works waits for the turn that reads its result", async () => {
  let open!: () => void;
  const gate = { promise: new Promise<void>((resolve) => (open = resolve)), resolve: () => open() };
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield tasks("agent_1");
    yield result("Started");
    await gate.promise;
    yield tasks();
    // The CLI starts the turn that reads the agent's result by itself.
    yield init;
    yield result("The helper finished");
    await next();
  });
  const { events, session } = run(unattended, fake.query);
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 20));
  expect(events.filter((e) => e.type === "result" || e.type === "error")).toEqual([]);
  gate.resolve();
  await session.done;
  expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "The helper finished" }]);
});

test("claude › an unattended session whose background agent ends without a new turn ends as its last turn did", { timeout: TASK_WAKE_MS + 5000 }, async () => {
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield tasks("agent_1");
    yield result("Started");
    yield tasks();
    await next();
  });
  const { events, session } = run(unattended, fake.query);
  await session.done;
  expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "Started" }]);
});

test("claude › an unattended session held while it waits for its background agent is held at once, its agent stopped, even after the agent asked", async () => {
  let stoppedTasks: string[] = [];
  const fake = fakeQuery(async function* ({ next, stopped }) {
    stoppedTasks = stopped;
    await next();
    yield init;
    yield tasks("agent_1");
    yield result("Started");
    // The agent's permission question: the CLI runs no turn of its own.
    yield { type: "system", subtype: "session_state_changed", state: "requires_action", session_id: "cli-1" } as unknown as SDKMessage;
    await next();
  });
  const { events, session } = run(unattended, fake.query);
  // The question shows as a turn of its own, which no result of the CLI's ends.
  await vi.waitFor(() => expect(events.filter((e) => e.type === "turn-start")).toHaveLength(2));
  await session.hold();
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "turn-end", held: true }));
  expect(stoppedTasks).toEqual(["agent_1"]);
  expect(events.filter((e) => e.type === "result" || e.type === "error")).toEqual([]);
  session.endHeld();
  await session.done;
});

test(
  "claude › an unattended session that starts a second background agent keeps waiting past the first one's wake",
  { timeout: TASK_WAKE_MS * 2 + 5000 },
  async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fake = fakeQuery(async function* ({ next }) {
      await next();
      yield init;
      yield tasks("agent_1");
      yield result("Started");
      yield tasks();
      // The turn with the first agent's result starts a second agent, all before the first one's wake.
      yield init;
      yield tasks("agent_2");
      yield result("Started another");
      await gate;
      yield tasks();
      yield init;
      yield result("Both finished");
      await next();
    });
    const { events, session } = run(unattended, fake.query);
    await new Promise((r) => setTimeout(r, TASK_WAKE_MS + 500));
    expect(events.filter((e) => e.type === "result" || e.type === "error")).toEqual([]);
    open();
    await session.done;
    expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "Both finished" }]);
  },
);

test("claude › an unattended session ends at its turn's end with only a background shell running", async () => {
  const shell = {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "shell_1", task_type: "local_bash", description: "" }],
    session_id: "cli-1",
  } as unknown as SDKMessage;
  const fake = fakeQuery(async function* ({ next }) {
    await next();
    yield init;
    yield shell;
    yield result("Started a server");
    await next();
  });
  const { events, session } = run(unattended, fake.query);
  await session.done;
  expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "Started a server" }]);
});

test(
  "claude › an unattended session's wake counts from its last background agent's end, not an earlier one's",
  { timeout: TASK_WAKE_MS * 3 + 5000 },
  async () => {
    const fake = fakeQuery(async function* ({ next }) {
      await next();
      yield init;
      yield tasks("agent_1");
      yield result("Started");
      yield tasks();
      // Another agent starts before the first one's wake, without a turn, and ends later.
      yield tasks("agent_2");
      await new Promise((r) => setTimeout(r, TASK_WAKE_MS / 2));
      yield tasks();
      await next();
    });
    const startedAt = Date.now();
    const { events, session } = run(unattended, fake.query);
    await session.done;
    expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", text: "Started" }]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(TASK_WAKE_MS * 1.5 - 100);
  },
);
