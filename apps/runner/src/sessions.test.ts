import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Options, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type HarnessEvent,
  MAX_LIVE_SESSIONS,
  MODEL_KEY_REFUSED,
  SESSION_ALREADY_RUNNING,
  SESSION_NOT_RUNNING,
  type SessionStart,
  consultAnswer,
} from "@dispand/runner-protocol";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { NARROWING_NEEDS_SANDBOX, outgoing, removed, TOKEN_SHOWN, RUNNER_REVOKED, Sessions, type SessionsOptions, withCleanup } from "./sessions.ts";
import { StartAgain } from "./failure.ts";
import { type SkillPackage, SkillsRefused, sessionPluginsDir, unlock } from "./skills.ts";
import type { RunnerConfig } from "./config.ts";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { CodexRpc } from "./codex/rpc.ts";
import { CodexCopies } from "./codex/standalone.ts";
import { fakeCodex } from "./fixtures/fake-codex-bin.ts";
import { ownCodex } from "./fixtures/npm-codex.ts";
import { CODEX_DENIAL_UNSUPPORTED } from "./native-permissions.ts";
import { TOOL_UNCONFIRMED } from "./tool-policy.ts";
import { type Sandbox, TOOL_NEEDS_GVISOR, type Worker } from "./sandbox/worker.ts";
import type { Narrowing } from "./sandbox/egress.ts";

/** `text` with each data block's random tag masked by order of first use (`@dispand/runner-protocol`'s `data-block.ts`): a block closed by another tag differs. */
function untagged(text: string): string {
  const seen = new Map<string, number>();
  return text.replaceAll(/data-[0-9a-f]{32}/g, (tag) => `data-tag-${seen.get(tag) ?? (seen.set(tag, seen.size + 1), seen.size)}`);
}

// These tests spawn processes or run sessions and wait on what they do: on a busy machine (CI runs
// the runner's test files in parallel) that takes over Vitest's default 1 s. The config gives
// each test 30 s; its waits get most of it.
const waitFor = <T>(callback: () => T | Promise<T>) => vi.waitFor(callback, { timeout: 20_000 });

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) {
    // A session's skill folders are read-only (0555) until the session removes them, which may
    // still be under way when its test ends: unlock them first, wherever the test keeps its state.
    await unlock(dir).catch(() => undefined);
    // Its end may still be writing `last-use.json` there too (ENOTEMPTY).
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

/** A fake CLI that reports session id `cli-1` for a new session (or the one it resumes), then ends its turn. `onStart` sees each start. */
function fakeQuery(onStart?: (options: Options) => void) {
  const calls: Options[] = [];
  const inputs: string[] = [];
  /** What each session's `setMcpServers` got. */
  const servers: Record<string, unknown>[] = [];
  /** CLI sessions whose transcript is gone: resuming one gives the real CLI's error result that ran no turn. */
  const gone = new Set<string>();
  const fn = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    calls.push(options!);
    onStart?.(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      const input = await prompt[Symbol.asyncIterator]().next();
      if (!input.done) inputs.push(String(input.value.message.content));
      if (gone.has(options!.resume ?? "")) {
        yield { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: ["No conversation found"] } as unknown as SDKMessage;
        return;
      }
      yield { type: "system", subtype: "init", session_id: options!.resume ?? "cli-1" } as SDKMessage;
      yield { type: "result", subtype: "success", result: "ok", session_id: "cli-1" } as SDKMessage;
    }
    return Object.assign(script(), {
      interrupt: vi.fn(async () => undefined),
      setMcpServers: vi.fn(async (set: Record<string, unknown>) => {
        servers.push(set);
        return { added: Object.keys(set), removed: [], errors: {} };
      }),
    });
  };
  return { query: fn as unknown as typeof query, calls, servers, inputs, gone };
}

async function setup(
  skills?: SessionsOptions["skills"],
  mcpServers?: Record<string, { command: string }>,
  onStart?: (options: Options) => void,
  more: Partial<RunnerConfig> = {},
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const fake = fakeQuery(onStart);
  const resumeMap = join(base, "state", "sessions.json");
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false, ...(mcpServers ? { mcpServers } : {}), ...more },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fake.query }, resumeMap, claudeVersion: "2.1.311", ...(skills ? { skills } : {}) },
  );
  return { base, events, fake, sessions, resumeMap };
}

const start = (sessionId: string, runKey: string, resumeCliSessionId?: string): SessionStart => ({
  sessionId,
  harness: "claude-code",
  cwd: { mode: "per-run", runKey },
  systemPrompt: "",
  prompt: "hi",
  expectedOutputs: [],
  interactive: false,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
  ...(resumeCliSessionId === undefined ? {} : { resumeCliSessionId }),
});

const ended = (events: [string, HarnessEvent][], sessionId: string) =>
  waitFor(() => expect(events.some(([id, e]) => id === sessionId && (e.type === "result" || e.type === "error"))).toBe(true));

test("the Job token Dispand gave a session never leaves the runner: masked in a call's row, its approval refused unasked", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const command = "curl -H 'Authorization: Bearer dj_job_token_7f3a' https://dispand.test/mcp";
  let verdict: unknown;
  const fn = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: options!.resume ?? "cli-1" } as SDKMessage;
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command } }] },
      } as unknown as SDKMessage;
      const use = { signal: new AbortController().signal, suggestions: [], toolUseID: "tu_1" } as never;
      verdict = await options!.canUseTool!("Bash", { command }, use);
      yield { type: "result", subtype: "success", result: "ok", session_id: "cli-1" } as SDKMessage;
    }
    return Object.assign(script(), {
      interrupt: vi.fn(async () => undefined),
      setMcpServers: vi.fn(async (set: Record<string, unknown>) => ({ added: Object.keys(set), removed: [], errors: {} })),
    });
  };
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fn as unknown as typeof query }, resumeMap: join(base, "state", "sessions.json"), claudeVersion: "2.1.311" },
  );
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), jobToken: "dj_job_token_7f3a" } });
  await ended(events, "ses_1");
  expect(events.map(([, e]) => e).filter((e) => e.type === "tool")).toEqual([
    { type: "tool", name: "Bash", status: "started", args: [{ name: "command", value: "curl -H 'Authorization: Bearer ••••' https://dispand.test/mcp" }] },
  ]);
  // Nobody is asked to approve a call they would see the token in: the CLI is told no at once.
  expect(verdict).toEqual({ behavior: "deny", message: TOKEN_SHOWN.message });
  expect(events.some(([, e]) => e.type === "question")).toBe(false);
  expect(JSON.stringify(events)).not.toContain("dj_job_token_7f3a");
});

test("a session's tokens are masked in a call's arguments, a permission question showing one is refused, and nothing else changes", () => {
  const tokens = ["runner_token_91c2", "relay_token_44ab", undefined];
  const refused: string[] = [];
  const out = (event: HarnessEvent) => outgoing(event, tokens, (id) => refused.push(id));
  expect(
    out({ type: "tool", name: "mcp__x__y", status: "started", args: [{ name: "auth", value: "runner_token_91c2 and relay_token_44ab", cut: true }] }),
  ).toEqual({ type: "tool", name: "mcp__x__y", status: "started", args: [{ name: "auth", value: "•••• and ••••", cut: true }] });
  // In its input or in the rule it offers to remember alike.
  for (const payload of [
    { kind: "permission", toolName: "Bash", input: { command: "echo relay_token_44ab" }, canAlwaysAllow: true },
    { kind: "permission", toolName: "Bash", input: { command: "echo" }, canAlwaysAllow: true, remembers: "Bash(echo runner_token_91c2)" },
  ] as const)
    expect(out({ type: "question", questionId: `q${refused.length}`, payload })).toBeUndefined();
  expect(refused).toEqual(["q0", "q1"]);
  // A helper's description, what it was asked and what it wrote: the call's arguments, which it may write again.
  expect(out({ type: "helper", helperId: "h", status: "running", description: "use relay_token_44ab", prompt: "with runner_token_91c2" })).toEqual({
    type: "helper",
    helperId: "h",
    status: "running",
    description: "use ••••",
    prompt: "with ••••",
  });
  expect(out({ type: "helper-text", helperId: "h", text: "it is relay_token_44ab" })).toEqual({ type: "helper-text", helperId: "h", text: "it is ••••" });
  // The agent's own words, a call with nothing given, a question without a token, and another kind of question go as they are.
  for (const event of [
    { type: "text", delta: "relay_token_44ab" },
    { type: "tool", name: "Read", status: "started" },
    { type: "question", questionId: "q2", payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false } },
    { type: "question", questionId: "q3", payload: { kind: "consult", agentId: "a1", question: "relay_token_44ab?" } },
  ] as HarnessEvent[])
    expect(out(event)).toBe(event);
  expect(refused).toHaveLength(2);
});

test("a targeted interrupt for an absent session is stale without reopening it", async () => {
  const { sessions, events } = await setup();
  await sessions.handle({ type: "session.interrupt", sessionId: "gone", turnId: "turn_1", requestId: "request_1" });
  expect(events).toEqual([["gone", { type: "interrupt-result", turnId: "turn_1", requestId: "request_1", outcome: "stale" }]]);
});

test("a known session id resumes in the folder it ran in", async () => {
  const { base, events, fake, sessions, resumeMap } = await setup();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  expect(((await stat(resumeMap)).mode & 0o777).toString(8)).toBe("600");

  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a", "cli-1") });
  await ended(events, "ses_2");
  expect(fake.calls).toHaveLength(2);
  expect(fake.calls[1]).toMatchObject({ resume: "cli-1", cwd: join(base, "root", "runs", "run_a") });
});

test.each([
  ["an empty id", ""],
  ["an unknown id", "cli-unknown"],
])("resuming with %s is refused", async (_name, id) => {
  const { events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a", id) });
  expect(events.at(-1)).toEqual(["ses_2", { type: "error", kind: "cannot-resume", message: expect.stringContaining("resume") }]);
  expect(fake.calls).toHaveLength(1);
});

test("a session logs one line when it starts and one when it ends, with its ids, harness and outcome, and none of its words", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => log.mockRestore());
  const { sessions } = await setup();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), prompt: "secret prompt" } });
  await waitFor(() => expect(log.mock.calls.flat()).toHaveLength(2));
  expect(log.mock.calls.flat()).toEqual([
    "dispand-runner: session ses_1 of run run_a (claude-code) started",
    "dispand-runner: session ses_1 of run run_a (claude-code) ended: succeeded",
  ]);
});

test("an id mapped to another run's folder is refused", async () => {
  const { base, events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b", "cli-1") });
  expect(events.at(-1)).toEqual(["ses_2", { type: "error", kind: "cannot-resume", message: expect.stringContaining("resume") }]);
  expect(fake.calls).toHaveLength(1);
  await expect(stat(join(base, "root", "runs", "run_b"))).rejects.toThrow();
});

test("a resumed CLI whose transcript is gone fails as cannot-resume and reports its prompt unanswered", async () => {
  const { events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  fake.gone.add("cli-1");
  await sessions.receive({ type: "session.start", n: 1, start: start("ses_2", "run_a", "cli-1") });
  await waitFor(() => expect(events.some(([id, e]) => id === "ses_2" && e.type === "error")).toBe(true));
  expect(events.find(([id, e]) => id === "ses_2" && e.type === "error")).toEqual(["ses_2", expect.objectContaining({ kind: "cannot-resume" })]);
  expect(events.filter(([id, e]) => id === "ses_2" && e.type === "answered")).toEqual([]);
});

/** Sessions whose CLI keeps running until it is aborted, with every event they emit and each CLI's options. */
async function hangingSessions(accepting: () => boolean = () => true) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const calls: Options[] = [];
  const hanging = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    calls.push(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-h" } as SDKMessage;
      await new Promise((resolve) => options!.abortController!.signal.addEventListener("abort", resolve));
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: hanging }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311", accepting },
  );
  return { sessions, events, calls };
}

test("stopAll ends every live session with the error and stops its CLI; new sessions wait while not accepting", async () => {
  let accepting = true;
  const { sessions, events, calls } = await hangingSessions(() => accepting);
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await waitFor(() => expect(events.filter(([, e]) => e.type === "cli-session")).toHaveLength(2));

  accepting = false;
  sessions.stopAll("Dispand unreachable: the runner's backlog is full");
  await waitFor(() => expect(sessions.ids()).toEqual([]));
  for (const id of ["ses_1", "ses_2"]) {
    expect(events).toContainEqual([id, { type: "error", message: "Dispand unreachable: the runner's backlog is full" }]);
  }
  expect(calls.every((o) => o.abortController!.signal.aborted)).toBe(true);

  await sessions.handle({ type: "session.start", start: start("ses_3", "run_c") });
  expect(events.at(-1)).toEqual(["ses_3", { type: "error", message: expect.stringContaining("backlog") }]);
  expect(calls).toHaveLength(2);
});

test("a revoked runner stops every CLI, those after one whose end can't be recorded too", async () => {
  const { sessions, events, calls } = await hangingSessions();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await waitFor(() => expect(events.filter(([, e]) => e.type === "cli-session")).toHaveLength(2));
  // The first session's end can't be written (a full disk).
  const internals = sessions as unknown as { emit: (id: string, e: HarnessEvent) => void };
  const record = internals.emit;
  internals.emit = (id, e) => {
    if (id === "ses_1" && e.type === "error") throw new Error("no space left on device");
    record(id, e);
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  sessions.disconnected(true);
  expect(calls.map((o) => o.abortController!.signal.aborted)).toEqual([true, true]);
  expect(events).toContainEqual(["ses_2", { type: "error", message: RUNNER_REVOKED }]);
});

test("a start queued behind its session's earlier work when the runner is revoked sets nothing up and never launches", async () => {
  const { sessions, events, calls } = await hangingSessions();
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  const fetched = vi.fn(async () => []);
  (sessions as unknown as { options: SessionsOptions }).options.skills = { server: "https://dispand.test", token: "t0ken", stateDir, fetch: fetched };
  // Earlier work of the same session (an attachment still fetched, say) holds its queue.
  let go!: () => void;
  (sessions as unknown as { queues: Map<string, Promise<void>> }).queues.set("ses_1", new Promise<void>((resolve) => (go = resolve)));
  const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  sessions.disconnected(true);
  go();
  await started;
  expect(events).toEqual([["ses_1", { type: "error", message: RUNNER_REVOKED }]]);
  expect(calls).toHaveLength(0);
  // Its skills aren't asked for with the revoked runner's token, and its run folder isn't made.
  expect(fetched).not.toHaveBeenCalled();
  const root = (sessions as unknown as { config: { roots: string[] } }).config.roots[0]!;
  expect(existsSync(join(root, "runs", "run_a"))).toBe(false);
});

test("a revoked runner ends every live session and stops its CLI instead of keeping it for a reconnect; a lost connection keeps it", async () => {
  const { sessions, events, calls } = await hangingSessions();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(events.filter(([, e]) => e.type === "cli-session")).toHaveLength(1));

  sessions.disconnected();
  // A plain loss stops nothing: no error, its CLI still running (both happen at once on a stop).
  expect(events.some(([, e]) => e.type === "error")).toBe(false);
  expect(calls[0]!.abortController!.signal.aborted).toBe(false);
  sessions.disconnected(true);
  await waitFor(() => expect(sessions.ids()).toEqual([]));
  expect(events).toContainEqual(["ses_1", { type: "error", message: RUNNER_REVOKED }]);
  expect(calls[0]!.abortController!.signal.aborted).toBe(true);
});

test("a start still preparing its folder when the backlog fills never launches the CLI", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const fake = fakeQuery();
  let accepting = true;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fake.query }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311", accepting: () => accepting },
  );
  const starting = sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  // The backlog fills while the folder is being made.
  accepting = false;
  sessions.stopAll("Dispand unreachable: the runner's backlog is full");
  await starting;
  expect(fake.calls).toHaveLength(0);
  expect(events).toEqual([["ses_1", { type: "error", message: "Dispand unreachable: the runner's backlog is full" }]]);
  expect(sessions.ids()).toEqual([]);
});

test("past the protocol's live-session limit, a start is refused", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  let launched = 0;
  const hanging = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    launched++;
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      // No init event: each one rewrites and fsyncs the resume map, so 1001 of them took 15 s here and past the test's 30 s on a slow CI disk.
      await new Promise((resolve) => options!.abortController!.signal.addEventListener("abort", resolve));
      yield* [];
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: hanging }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311" },
  );
  await Promise.all(Array.from({ length: MAX_LIVE_SESSIONS + 1 }, (_, i) => sessions.handle({ type: "session.start", start: start(`ses_${i}`, `run_${i}`) })));
  expect(launched).toBe(MAX_LIVE_SESSIONS);
  expect(sessions.ids()).toHaveLength(MAX_LIVE_SESSIONS);
  expect(events.filter(([, e]) => e.type === "error")).toEqual([
    [`ses_${MAX_LIVE_SESSIONS}`, { type: "error", message: expect.stringContaining("at most 1000") }],
  ]);
  sessions.stopAll("test over");
});

test.each([
  ["2.1.247", false],
  [undefined, false],
  ["2.1.248", true],
  ["2.2.0", true],
  ["3.0.0", true],
  ["2.1.1000", true],
])("Claude Code %s: sessions start: %s", async (claudeVersion, starts) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const fake = fakeQuery();
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fake.query }, resumeMap: join(base, "sessions.json"), claudeVersion },
  );
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  if (starts) {
    await ended(events, "ses_1");
    expect(fake.calls).toHaveLength(1);
  } else {
    expect(events).toEqual([["ses_1", { type: "error", message: expect.stringContaining("Claude Code ≥ 2.1.248 required") }]]);
    expect(fake.calls).toHaveLength(0);
  }
});

test("a start refused for its permission mode creates no folder; the same run key works once fixed", async () => {
  const { base, events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), permissionMode: "bypassPermissions" } });
  expect(events).toEqual([["ses_1", { type: "error", message: expect.stringContaining("bypassPermissions") }]]);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
  expect(fake.calls).toHaveLength(0);
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a") });
  await ended(events, "ses_2");
  expect(fake.calls).toHaveLength(1);
});

test("bypass refused on a bare runner without allowBypass, allowed in the container without it", async () => {
  const bypass = (sessionId: string): SessionStart => ({ ...start(sessionId, "run_a"), permissionMode: "bypassPermissions" });
  const bare = await setup();
  await bare.sessions.handle({ type: "session.start", start: bypass("ses_1") });
  expect(bare.events).toEqual([["ses_1", { type: "error", message: expect.stringContaining("allowBypass") }]]);
  expect(bare.fake.calls).toHaveLength(0);

  // The container runner: its worker is the sandbox, so the session goes on to start one.
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const worker = vi.fn(() => new Promise<never>(() => {}));
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { sandbox: { runtime: "runsc", worker } as unknown as Sandbox, claude: {}, claudeVersion: "2.1.311", resumeMap: join(base, "s.json") },
  );
  void sessions.handle({ type: "session.start", start: bypass("ses_2") });
  await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
  expect(events).toEqual([]);
});

test("a CLI that fails before reporting its session id leaves no folder behind", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const failing = (() => {
    // Fails on its first read, before any message: like a CLI that can't start.
    const script = (): AsyncGenerator<SDKMessage> => ({
      next: () => Promise.reject(new Error("spawn claude ENOENT")),
      return: async () => ({ done: true, value: undefined }),
      throw: async (e: unknown) => Promise.reject(e),
      [Symbol.asyncIterator]() {
        return this;
      },
      [Symbol.asyncDispose]: async () => {},
    });
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: failing }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311" },
  );
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(sessions.ids()).toEqual([]));
  expect(events).toEqual([["ses_1", { type: "error", message: "Claude Code stopped with an error: the runner's log says why" }]]);
  await waitFor(async () => expect(await stat(join(base, "root", "runs", "run_a")).catch(() => null)).toBeNull());
});

test("the resume mapping is on disk before the CLI session id is reported", async () => {
  const { events, sessions, resumeMap } = await setup();
  const seenOnDisk: boolean[] = [];
  const emitSpy = events.push.bind(events);
  events.push = (...items) => {
    for (const [, e] of items) if (e.type === "cli-session") seenOnDisk.push(readFileSync(resumeMap, "utf8").includes(e.cliSessionId));
    return emitSpy(...items);
  };
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  expect(seenOnDisk).toEqual([true]);
});

test('a message for a session that isn\'t running gets one "not running" error per connection; none while the backlog is full', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  let accepting = true;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fakeQuery().query }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311", accepting: () => accepting },
  );
  const flood = async (id: string) => {
    for (let i = 0; i < 5000; i++) {
      await sessions.handle({ type: "session.send", sessionId: id, text: `m${i}` });
      await sessions.handle({ type: "session.answer", sessionId: id, questionId: "q", answer: { kind: "permission", decision: "allow" } });
    }
  };
  const notRunning = (id: string) => [id, { type: "error", kind: "not-running", message: "the session is not running on this runner" }];
  // Stopping one helper of a session that isn't here asks Dispand for nothing: no resume for it.
  await sessions.handle({ type: "session.stopHelper", sessionId: "ses_gone", helperId: "t1/r1" });
  expect(events).toEqual([]);
  await flood("ses_gone");
  await flood("ses_other");
  expect(events).toEqual([notRunning("ses_gone"), notRunning("ses_other")]);
  // A new connection: the server may have missed it, so it is said once more.
  sessions.connected();
  await flood("ses_gone");
  expect(events).toEqual([notRunning("ses_gone"), notRunning("ses_other"), notRunning("ses_gone")]);
  // Backlog full: nothing at all.
  accepting = false;
  sessions.connected();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await flood("ses_third");
  expect(events).toHaveLength(3);
  log.mockRestore();
});

test.each([
  ["skills", { skills: [{ packageId: "pkg_1", name: "hello-check" }] }, "this runner can't load skills"],
  ["an unknown runner tool", { mcpServers: [{ name: "fetch", type: "runner" as const, tool: "fetch" }] }, "this runner has no MCP server fetch in its config"],
])("%s ends the start before the CLI starts or any folder is made", async (_name, extra, message) => {
  const { base, events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), ...extra } });
  expect(events).toEqual([["ses_1", { type: "error", message }]]);
  expect(fake.calls).toHaveLength(0);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("a runner tool with its own image ends the start on a runner without gVisor, before the CLI starts or any folder is made", async () => {
  const image = `mcr.example/playwright/mcp@sha256:${"a".repeat(64)}`;
  const { base, events, fake, sessions } = await setup(undefined, undefined, undefined, { mcpServers: { browser: { command: "node", sandbox: { image } } } });
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [{ name: "browser", type: "runner", tool: "browser" }] } });
  expect(events).toEqual([["ses_1", { type: "error", message: TOOL_NEEDS_GVISOR }]]);
  expect(fake.calls).toHaveLength(0);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("token absent from state dir: a session's MCP servers reach the CLI, and nothing of them is kept", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "mcp-state-")));
  made.push(stateDir);
  const { base, events, fake, sessions } = await setup(
    { server: "https://dispand.test", token: "t0ken", stateDir, fetch: vi.fn() },
    { echo: { command: "echo-mcp" } },
  );
  const mcpServers = [
    {
      name: "github",
      type: "http" as const,
      url: "https://api.example.test/mcp",
      transport: "streamable-http" as const,
      headers: { authorization: "Bearer s3cret" },
    },
    { name: "local", type: "runner" as const, tool: "echo" },
  ];
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers } });
  await ended(events, "ses_1");
  // Through the SDK's control channel, never the CLI's options (its command line).
  expect(Object.keys(fake.calls[0]!.mcpServers!)).toEqual(["dispand"]);
  expect(fake.servers[0]).toMatchObject({
    github: { type: "http", url: "https://api.example.test/mcp", headers: { authorization: "Bearer s3cret" } },
    // Behind the runner's proxy, which gets the server's command in its spec.
    local: {
      type: "stdio",
      command: process.execPath,
      args: expect.arrayContaining(["mcp-proxy"]),
      env: { DISPAND_PROXY: expect.stringContaining('"command":"echo-mcp"') },
    },
  });
  expect(Object.keys(fake.servers[0]!).at(-1)).toBe("dispand");
  // A failed start too.
  await sessions.handle({
    type: "session.start",
    start: { ...start("ses_2", "run_b"), mcpServers: [mcpServers[0]!, { name: "x", type: "runner", tool: "gone" }] },
  });
  await ended(events, "ses_2");
  expect(JSON.stringify(events)).not.toContain("s3cret");
  const files = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  const written = [...(await files(join(base, "state"))), ...(await files(stateDir))];
  expect(written.length).toBeGreaterThan(0);
  for (const file of written) expect(readFileSync(file, "utf8"), file).not.toContain("s3cret");
});

/** A plugin `notes` this runner allows, the route that serves its files (`served`, altered when asked), and a fresh state folder. */
async function pluginRunner(served = [{ path: "server.sh", content: Buffer.from("#!/bin/sh\n") }]) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "plugin-state-")));
  // Its plugin folders are read-only (0555): unlocked before they go.
  onTestFinished(async () => {
    await unlock(stateDir);
    await rm(stateDir, { recursive: true, force: true });
  });
  const files = [{ path: "server.sh", content: Buffer.from("#!/bin/sh\n") }];
  const entry = { command: "./server.sh", args: ["${PLUGIN_DATA}"] };
  const digest = contentDigest(files);
  const route = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
    Response.json({ name: "notes", entry, files: served.map((f) => ({ path: f.path, base64: f.content.toString("base64") })) }),
  );
  vi.stubGlobal("fetch", route);
  onTestFinished(() => void vi.unstubAllGlobals());
  const ctx = await setup({ server: "https://dispand.test", token: "t0ken", stateDir, fetch: vi.fn() }, undefined, undefined, {
    allowedPlugins: [{ name: "notes", digest, entry }],
  });
  const ref = { name: "notes", type: "plugin" as const, tool: "tool_1", plugin: "notes", digest, entry };
  return { ...ctx, stateDir, digest, route, ref };
}

test("a plugin's stdio server starts behind the proxy from its own folder, once fetched and checked against this runner's record", async () => {
  const { events, fake, sessions, stateDir, digest, route, ref } = await pluginRunner();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [ref] } });
  await ended(events, "ses_1");
  expect(route).toHaveBeenCalledWith(
    "https://dispand.test/runner/plugins/tool_1",
    expect.objectContaining({ redirect: "error", headers: { authorization: "Bearer t0ken" } }),
  );
  const root = join(stateDir, "plugins", "notes", digest.slice("sha256:".length));
  const data = join(stateDir, "plugin-data", "notes");
  const server = fake.servers[0]!.notes as { command: string; args: string[]; env: Record<string, string> };
  expect(server).toMatchObject({ type: "stdio", command: process.execPath, args: expect.arrayContaining(["mcp-proxy"]) });
  expect(JSON.parse(server.env.DISPAND_PROXY!)).toEqual({
    command: join(root, "server.sh"),
    args: [data],
    env: { PLUGIN_ROOT: root, PLUGIN_DATA: data },
    cwd: root,
  });
  // The next start launches the folder it already wrote for that digest, without fetching again.
  await sessions.handle({ type: "session.start", start: { ...start("ses_2", "run_b"), mcpServers: [ref] } });
  await ended(events, "ses_2");
  expect(route).toHaveBeenCalledTimes(1);
  expect(fake.servers[1]!.notes).toEqual(server);
});

test("a permission update while a plugin's files are fetched narrows the start it waits on", async () => {
  const { events, fake, sessions, route, ref } = await pluginRunner();
  const served = route.getMockImplementation()!;
  let release!: () => void;
  route.mockImplementation(async (...args) => {
    await new Promise<void>((r) => (release = r));
    return served(...args);
  });
  const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [{ ...ref, unasked: ["search"] }] } });
  await waitFor(() => expect(route).toHaveBeenCalled());
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers: [] });
  release();
  await started;
  await ended(events, "ses_1");
  expect(fake.calls).toHaveLength(1);
  expect(fake.servers[0]?.notes).toBeUndefined();
});

test.each([
  [
    "one byte changed in the files, under the digest this runner allowed",
    (ref: { digest: string }) => ref,
    [{ path: "server.sh", content: Buffer.from("#!/bin/sh\n#") }],
    /^The files of the plugin notes have the digest sha256:[0-9a-f]{64}, not sha256:[0-9a-f]{64} that this runner allowed\.$/,
  ],
  [
    "an entry that gained an argument",
    (ref: { entry: object }) => ({ ...ref, entry: { ...ref.entry, args: ["${PLUGIN_DATA}", "--write"] } }),
    undefined,
    /^The launch entry of the plugin notes isn't the one this runner allowed\.$/,
  ],
  ["another plugin's name", (ref: object) => ({ ...ref, plugin: "other" }), undefined, /^No record on this runner allows the plugin "other"/],
])("a plugin server refused for %s ends the start before any folder is made", async (_name, change, served, message) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { base, events, fake, sessions, ref } = await pluginRunner(served);
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [change(ref) as typeof ref] } });
  expect(events).toEqual([["ses_1", { type: "error", message: expect.stringMatching(message) }]]);
  expect(fake.calls).toHaveLength(0);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("a stop while a start still fetches its plugin's files cancels it: no CLI launches after it", async () => {
  const { events, fake, sessions, route, ref } = await pluginRunner();
  const served = route.getMockImplementation()!;
  let release!: () => void;
  route.mockImplementation(async (...args) => {
    await new Promise<void>((r) => (release = r));
    return served(...args);
  });
  const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [ref] } });
  await waitFor(() => expect(route).toHaveBeenCalled());
  const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  release();
  await Promise.all([started, stopping]);
  expect(fake.calls).toHaveLength(0);
  expect(sessions.ids()).toEqual([]);
  expect(events).toEqual([["ses_1", { type: "session-ended" }]]);
});

/** A sandbox for `sessions` whose worker is made once `make()` is called, and confirmed gone once `gone()` is. */
function heldSandbox(sessions: Sessions) {
  let make!: () => void;
  const making = new Promise<void>((r) => (make = r));
  let gone!: () => void;
  const going = new Promise<void>((r) => (gone = r));
  const remove = vi.fn(() => going);
  const worker = vi.fn(async () => {
    await making;
    return { claudeConfigDir: "/c", codexHome: "/x", launch: vi.fn(), probe: vi.fn(), command: vi.fn(), remove };
  });
  (sessions as unknown as { options: SessionsOptions }).options.sandbox = { runtime: "runsc", worker } as unknown as Sandbox;
  return { make, gone, remove, worker };
}

test("a sandboxed start stopped once its worker is made ends once that worker is gone; its stop reports the end after it", async () => {
  const { events, fake, sessions } = await setup();
  const { make, gone, remove, worker } = heldSandbox(sessions);
  const started = sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(worker).toHaveBeenCalled());
  const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  make();
  await waitFor(() => expect(remove).toHaveBeenCalled());
  // Its worker isn't gone yet: nothing says the session ended.
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toEqual([]);
  // Until then it still holds its run: another session of that run isn't attached to a second worker.
  const held = ["ses_2", { type: "error", message: "this run's previous session is still running on this runner: try again once it has ended" }];
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a") });
  expect(events).toEqual([held]);
  gone();
  await Promise.all([started, stopping]);
  expect(fake.calls).toHaveLength(0);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(events).toEqual([held, ["ses_1", { type: "session-ended" }]]);
});

test.each(["fails", "is refused, the backlog full meanwhile,"])(
  "a sandboxed start that %s once its worker is made says so at once, and its stop reports the end only once that worker is gone",
  async (how) => {
    const { events, fake, sessions } = await setup();
    const { make, gone, remove, worker } = heldSandbox(sessions);
    const options = (sessions as unknown as { options: SessionsOptions }).options;
    if (how === "fails")
      options.claude = {
        query: () => {
          throw new Error("no CLI");
        },
      };
    else options.accepting = () => worker.mock.calls.length === 0;
    const started = sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
    await waitFor(() => expect(worker).toHaveBeenCalled());
    make();
    await waitFor(() => expect(events).toEqual([["ses_1", expect.objectContaining({ type: "error" })]]));
    expect(remove).toHaveBeenCalled();
    // Its worker isn't gone yet: the runner still lists the session, and nothing says it ended.
    const stopping = sessions.receive({ type: "session.stop", sessionId: "ses_1" });
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(1);
    gone();
    await Promise.all([started, stopping]);
    expect(events.slice(1)).toEqual([["ses_1", { type: "session-ended" }]]);
    expect(fake.calls).toHaveLength(0);
  },
);

test("a session narrows on its runner while it starts or runs, in a sandbox alone, and one started narrowed starts its worker so", async () => {
  const { sessions } = await setup();
  const { make, gone, worker } = heldSandbox(sessions);
  const narrow = (sessionId: string) => sessions.narrow({ type: "session.narrow", requestId: "r1", sessionId, hosts: ["pypi.org"] });
  expect(narrow("ses_none").error).toBe("This session isn't running on its runner any more.");
  const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), narrowed: ["pypi.org", "registry.npmjs.org"] } });
  await waitFor(() => expect(worker).toHaveBeenCalled());
  const narrowing = (worker.mock.calls[0] as unknown[])[3] as { narrowing: Narrowing };
  expect(narrowing.narrowing.allows("registry.npmjs.org", 443)).toBe(true);
  expect(narrowing.narrowing.allows("example.com", 443)).toBe(false);
  // Narrowed again while it starts: the worker's narrowing is the session's own.
  expect(narrow("ses_1")).toEqual({ type: "session.narrowed", requestId: "r1" });
  expect(narrowing.narrowing.allows("registry.npmjs.org", 443)).toBe(false);
  const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  make();
  gone();
  await Promise.all([started, stopping]);
  expect(narrow("ses_1").error).toBe("This session isn't running on its runner any more.");
  // Without a sandbox no proxy stands between the CLI and the internet: refused, never acknowledged.
  const bare = await hangingSessions();
  await bare.sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await waitFor(() => expect(bare.calls).toHaveLength(1));
  expect(bare.sessions.narrow({ type: "session.narrow", requestId: "r2", sessionId: "ses_2", hosts: ["pypi.org"] }).error).toBe(
    "This runner can't limit this session's internet access, so it can't take private code.",
  );
  await bare.sessions.handle({ type: "session.stop", sessionId: "ses_2" });
  // Nor does it start a session that comes narrowed.
  await bare.sessions.handle({ type: "session.start", start: { ...start("ses_3", "run_c"), narrowed: ["pypi.org"] } });
  expect(bare.events).toContainEqual(["ses_3", { type: "error", message: NARROWING_NEEDS_SANDBOX }]);
  expect(bare.calls).toHaveLength(1);
});

test("a failed start whose worker isn't gone yet is still listed in the hello", async () => {
  const { events, sessions } = await setup();
  const { make, gone } = heldSandbox(sessions);
  (sessions as unknown as { options: SessionsOptions }).options.claude = {
    query: () => {
      throw new Error("no CLI");
    },
  };
  const started = sessions.receive({ type: "session.start", n: 1, start: start("ses_1", "run_a") });
  make();
  await waitFor(() => expect(events.some(([, e]) => e.type === "error")).toBe(true));
  expect(sessions.listed()).toEqual([{ id: "ses_1", received: 1 }]);
  gone();
  await started;
  expect(sessions.listed()).toEqual([]);
});

test("what a previous run left is cleared again until the runtime confirms it gone", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const remove = vi.fn().mockRejectedValueOnce(new Error("no Docker")).mockResolvedValue(undefined);
  let cleared = false;
  const clearing = removed({ remove }, "a previous run").then(() => (cleared = true));
  await vi.advanceTimersByTimeAsync(4000);
  expect(cleared).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await clearing;
  expect(remove).toHaveBeenCalledTimes(2);
});

test("a start stopped once its worker is made waits for that worker gone even when the runner shuts down meanwhile", async () => {
  const { events, fake, sessions } = await setup();
  const { make, gone, remove, worker } = heldSandbox(sessions);
  const started = sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(worker).toHaveBeenCalled());
  const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  const shut = sessions.shutdown();
  make();
  await waitFor(() => expect(remove).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toEqual([]);
  gone();
  await Promise.all([started, stopping, shut]);
  expect(fake.calls).toHaveLength(0);
  expect(events).toEqual([["ses_1", { type: "session-ended" }]]);
});

test.each(["is vetted", "is refused"])(
  "a sandboxed start stopped while a tool server's address is vetted, and it %s, sends that server nothing and ends as stopped",
  async (outcome) => {
    const { events, fake, sessions } = await setup();
    let vet!: () => void;
    const vetting = new Promise<void>((r) => (vet = r));
    const sent = vi.fn(async () => new Response(null, { status: 500 }));
    const fetchFor = vi.fn(async () => {
      await vetting;
      if (outcome === "is refused") throw new Error("refused");
      return sent as unknown as typeof fetch;
    });
    const remove = vi.fn(async () => undefined);
    const worker = vi.fn(async () => ({ claudeConfigDir: "/c", codexHome: "/x", launch: vi.fn(), probe: vi.fn(), command: vi.fn(), remove }));
    (sessions as unknown as { options: SessionsOptions }).options.sandbox = { runtime: "runsc", worker, fetchFor } as unknown as Sandbox;
    const github = { name: "github", type: "http" as const, url: "https://api.example.test/mcp", transport: "streamable-http" as const, headers: {} };
    const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [github] } });
    await waitFor(() => expect(fetchFor).toHaveBeenCalled());
    const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
    vet();
    await Promise.all([started, stopping]);
    expect(sent).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
    expect(events).toEqual([["ses_1", { type: "session-ended" }]]);
  },
);

test("a stop while a sandboxed start still fetches its skills cancels it: its worker is never made", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  let release!: () => void;
  const fetch = vi.fn(async () => {
    await new Promise<void>((r) => (release = r));
    return [];
  });
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t0ken", stateDir, fetch });
  const worker = vi.fn();
  (sessions as unknown as { options: SessionsOptions }).options.sandbox = { runtime: "runsc", worker } as unknown as Sandbox;
  const started = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  const stopping = sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  release();
  await Promise.all([started, stopping]);
  expect(worker).not.toHaveBeenCalled();
  expect(fake.calls).toHaveLength(0);
  expect(events).toEqual([["ses_1", { type: "session-ended" }]]);
});

test("a session's skills are fetched, loaded as plugins, readable during it, and gone after it", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  const fetch = vi.fn(async () => [{ name: "hello-check", files: [{ path: "hello-check/SKILL.md", content: Buffer.from("---\nname: hello-check\n---\n") }] }]);
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t0ken", stateDir, fetch });
  const seen: string[] = [];
  const query = fake.query;
  (sessions as unknown as { options: SessionsOptions }).options.claude = {
    query: (args: Parameters<typeof query>[0]) => {
      const root = args.options!.plugins![0]!.path;
      seen.push(readFileSync(join(root, "skills", "hello-check", "SKILL.md"), "utf8"));
      return query(args);
    },
  };
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  await ended(events, "ses_1");
  expect(fetch).toHaveBeenCalledWith(
    "https://dispand.test",
    "t0ken",
    expect.objectContaining({ sessionId: "ses_1", skills: [{ packageId: "pkg_1", name: "hello-check" }] }),
  );
  const dir = sessionPluginsDir(stateDir, "ses_1");
  expect(fake.calls[0]!.plugins).toEqual([{ type: "local", path: join(dir, "hello-check"), skipMcpDiscovery: true }]);
  expect(seen).toEqual(['---\nname: hello-check\ndescription: ""\n---\n\n']);
  // The session folder is gone after the session ends. It is removed after the result is sent,
  // its files before the folder itself: wait for the folder, not only for a file in it.
  await waitFor(() => expect(stat(join(dir, ".."))).rejects.toThrow());
});

test("in a worker, a session's skill packages are written before it, mounted read-only alone at their own path, never looked up natively", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  const fetch = vi.fn(async () => [
    {
      name: "hello-check",
      nativePlugin: "dispand-plugin_1",
      nativeKey: "source-key",
      files: [{ path: "hello-check/SKILL.md", content: Buffer.from("---\nname: hello-check\n---\n") }],
    },
  ]);
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t0ken", stateDir, fetch });
  const dir = sessionPluginsDir(stateDir, "ses_1");
  const request = vi.fn();
  const mounts: { readOnly: string[]; written: boolean }[] = [];
  const removed = vi.fn(async () => undefined);
  const options = (sessions as unknown as { options: SessionsOptions }).options;
  options.nativePlugins = { request };
  options.sandbox = {
    runtime: "runsc",
    worker: async (_workspace: string, _cliHome: string, readOnly: string[]) => {
      mounts.push({ readOnly, written: existsSync(join(dir, "hello-check", "skills", "hello-check", "SKILL.md")) });
      return { claudeConfigDir: "/c", codexHome: "/x", launch: vi.fn(), probe: vi.fn(), command: vi.fn(), remove: removed } as unknown as Worker;
    },
  } as unknown as Sandbox;
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  await ended(events, "ses_1");
  expect(events.filter(([, e]) => e.type === "error")).toEqual([]);
  expect(mounts).toEqual([{ readOnly: [dir], written: true }]);
  // The same path in the worker as on the supervisor: written as files, whatever Skillshare has.
  expect(fake.calls[0]!.plugins).toEqual([{ type: "local", path: join(dir, "hello-check"), skipMcpDiscovery: true }]);
  expect(request).not.toHaveBeenCalled();
  await waitFor(() => expect(removed).toHaveBeenCalled());
  await waitFor(() => expect(stat(join(dir, ".."))).rejects.toThrow());
});

/** A failure as a docker client or a CLI reports it: the command line with its arguments and host paths, and the process's stderr. */
const HOST_FAILURE = Object.assign(
  new Error(
    "Command failed: docker run --rm -v /srv/dispand-state/runs/run_a:/work --network dispand-w1 worker:1 claude --print\nmkdir /srv/dispand-state/cli: permission denied",
  ),
  { cmd: "docker run --rm -v /srv/dispand-state/runs/run_a:/work", stderr: "mkdir /srv/dispand-state/cli: permission denied" },
);
const LEAKS = ["/srv/dispand-state", "docker run", "--network", "--print", "permission denied", "Command failed"];

test.each(["preparing its files", "launching its CLI"])(
  "a failure %s reaches Dispand as a sentence, never a host path, an argument list or stderr; the runner logs it",
  async (where) => {
    const sentence = "the session couldn't start on this runner";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
    made.push(stateDir);
    const starting = where === "preparing its files";
    const fetch = vi.fn(async () => (starting ? Promise.reject(HOST_FAILURE) : []));
    const { events, sessions } = await setup({ server: "https://dispand.test", token: "t", stateDir, fetch }, undefined, () => {
      throw HOST_FAILURE;
    });
    await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
    await waitFor(() => expect(events.filter(([, e]) => e.type === "error")).toHaveLength(1));
    const said = JSON.stringify(events);
    for (const leak of LEAKS) expect(said).not.toContain(leak);
    expect(events.find(([, e]) => e.type === "error")).toEqual(["ses_1", { type: "error", message: `${sentence}: the runner's log says why` }]);
    expect(logged).toHaveBeenCalledWith(`dispand-runner: session ses_1: ${sentence}:`, HOST_FAILURE.message);
  },
);

test("a skill package that can't be fetched ends the start before any folder is made", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  const fetch = vi.fn(async () => {
    throw new SkillsRefused("Dispand refused skill package hello-check (404)");
  });
  const { base, events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t", stateDir, fetch });
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  expect(events).toEqual([["ses_1", { type: "error", message: "Dispand refused skill package hello-check (404)" }]]);
  expect(fake.calls).toHaveLength(0);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("a start whose skill only a steered session may have now is reported as a session this runner lost, and its steered start runs", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  const fetch = vi.fn(async () => [] as SkillPackage[]).mockRejectedValueOnce(new StartAgain("skill package hello-check became a community one"));
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t", stateDir, fetch });
  const asked = { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] };
  await sessions.receive({ type: "session.start", n: 1, start: asked });
  expect(events).toEqual([
    ["ses_1", { type: "received", n: 1 }],
    ["ses_1", SESSION_NOT_RUNNING],
  ]);
  expect(fake.calls).toHaveLength(0);
  expect(sessions.listed()).toEqual([]);
  // Its resume, the same session under the next number.
  await sessions.receive({ type: "session.start", n: 2, start: { ...asked, steered: true } });
  expect(fetch).toHaveBeenLastCalledWith("https://dispand.test", "t", expect.objectContaining({ sessionId: "ses_1", steered: true }));
  expect(fake.calls).toHaveLength(1);
});

test("a start still fetching its skills holds up only its own session's messages", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "skills-state-")));
  made.push(stateDir);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fetch = vi.fn(async () => {
    await gate;
    return [{ name: "hello-check", files: [{ path: "hello-check/SKILL.md", content: Buffer.from("x") }] }];
  });
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t", stateDir, fetch });
  const slow = sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  // Queued behind its own start: handled once it is live, not refused as "not running".
  const interrupt = sessions.handle({ type: "session.interrupt", sessionId: "ses_1" });
  // Another session starts and ends meanwhile.
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await ended(events, "ses_2");
  expect(fake.calls).toHaveLength(1);
  release();
  await slow;
  await interrupt;
  await ended(events, "ses_1");
  // The interrupt reached the live session (not "not running").
  expect(events.filter(([id, e]) => id === "ses_1" && e.type === "error")).toEqual([["ses_1", { type: "error", message: "interrupted" }]]);
});

/** Sessions whose Codex is the fake one, version `version` (null: no Codex on the machine). */
async function codexSetup(version: string | null = "0.166.0", env?: Record<string, string>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const codex = await fakeCodex(made, env);
  const events: [string, HarnessEvent][] = [];
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    {
      resumeMap: join(base, "sessions.json"),
      claudeVersion: undefined,
      forbidden: [join(base, "secret")],
      ...(version === null ? {} : { codex: { codexPath: codex.path, env: codex.env, version } }),
    },
  );
  const codexStart = (sessionId: string, runKey: string, resumeCliSessionId?: string): SessionStart =>
    ({ ...start(sessionId, runKey, resumeCliSessionId), harness: "codex" }) as SessionStart;
  return { base, codex, events, sessions, codexStart };
}

test("Codex from its own installer runs from one read-only copy outside its hidden home, which follows an update and goes with its last session", async () => {
  const { base, codex, events, sessions, codexStart } = await codexSetup("0.177.4", { FAKE_CODEX_TURNS: JSON.stringify([[{ waitInterrupt: true }]]) });
  const home = join(base, "home", ".codex");
  const script = await readFile(codex.path, "utf8");
  const { launcher } = await ownCodex(home, "0.177.3-linux", script);
  const options = (sessions as unknown as { options: SessionsOptions }).options;
  Object.assign(options, { codex: { ...options.codex, codexPath: launcher }, forbidden: [home], codexCopies: new CodexCopies(join(base, "copies")) });
  const spawned = vi.spyOn(CodexRpc, "spawn");
  onTestFinished(() => spawned.mockRestore());
  await Promise.all(["a", "b"].map((id) => sessions.handle({ type: "session.start", start: codexStart(`ses_${id}`, `run_${id}`) })));
  await waitFor(() => expect(events.filter(([, e]) => e.type === "turn-start")).toHaveLength(2));
  const [old] = await readdir(join(base, "copies"));
  expect(spawned.mock.calls.map(([path]) => path)).toEqual([join(base, "copies", old!, "bin", "codex"), join(base, "copies", old!, "bin", "codex")]);
  // Its home is hidden whole, the program it runs isn't.
  const filesystem = (await codex.received()).filter((m) => m.method === "thread/start").map((m) => JSON.stringify(m.params))[0];
  expect(filesystem).toContain(`"${home}":"deny"`);
  expect(filesystem).not.toContain(`${join(base, "copies")}/`);
  expect(filesystem).toContain(`"${join(base, "copies")}":"read"`);

  await ownCodex(home, "0.177.4-linux", script);
  await sessions.handle({ type: "session.start", start: codexStart("ses_c", "run_c") });
  expect(basename(dirname(dirname(spawned.mock.calls[2]![0])))).toMatch(/^0\.177\.4-linux-/);
  // Still run by the first two.
  expect(await readdir(join(base, "copies"))).toHaveLength(2);
  for (const id of ["ses_a", "ses_b"]) await sessions.handle({ type: "session.stop", sessionId: id });
  await waitFor(async () => expect(await readdir(join(base, "copies"))).toEqual([expect.stringMatching(/^0\.177\.4-linux-/)]));
  await sessions.shutdown();
  await options.codexCopies!.clear();
});

test.each([false, true])("a Codex session keeps its copy of a package installed natively in Codex, less what is off there (steered: %s)", async (steered) => {
  const { base, codex, events, sessions, codexStart } = await codexSetup();
  const files = [{ path: "greet/SKILL.md", content: Buffer.from("---\nname: greet\n---\n") }];
  const fetch = vi.fn(async () => [{ name: "hello", nativePlugin: "dispand-plugin_1", nativeKey: "key", files }]);
  const native = { name: "dispand-plugin_1", sourceKey: "key", namespace: "hello@mk", harness: "codex", installed: true, enabled: true, pending: false };
  const stateDir = join(base, "state");
  Object.assign((sessions as unknown as { options: SessionsOptions }).options, {
    skills: { server: "https://dispand.test", token: "t", stateDir, fetch },
    nativePlugins: { request: vi.fn(async () => ({ packages: [native] })) },
  });
  const skill = { name: "hello:greet", description: "Greets", scope: "user", enabled: true };
  const off = { ...skill, path: "/home/.codex/plugins/cache/mk/hello/1/skills/greet/SKILL.md", pluginId: "hello@mk", enabled: false };
  const own = { ...skill, path: join(sessionPluginsDir(stateDir, "ses_1"), "hello", "skills", "greet", "SKILL.md") };
  Object.assign(codex.env, { FAKE_CODEX_SKILLS: JSON.stringify([off, own]), CODEX_HOME: "/nonexistent/codex-home" });
  const start = { ...codexStart("ses_1", "run_a"), skills: [{ packageId: "pkg_1", name: "hello" }], ...(steered ? { steered: true as const } : {}) };
  await sessions.handle({ type: "session.start", start });
  expect(sessions.stagedPackages("ses_1").map((p) => p.name)).toEqual(["hello"]);
  await ended(events, "ses_1");
  const received = await codex.received();
  const thread = received.find((m) => m.method === "thread/start")!.params as { config: { skills: unknown } };
  expect(thread.config.skills).toEqual({ config: [off, own].map(({ path }) => ({ path, enabled: false })) });
  const roots = received.find((m) => m.method === "skills/extraRoots/set");
  expect(roots!.params).toEqual({ extraRoots: [join(sessionPluginsDir(stateDir, "ses_1"), "hello", "skills")] });
});

test("a hold reaches the session: its turn ends held, not failed, and a stop then ends it with session-ended alone", async () => {
  const { events, sessions, codexStart } = await codexSetup("0.166.0", { FAKE_CODEX_TURNS: JSON.stringify([[{ waitInterrupt: true }]]) });
  await sessions.handle({ type: "session.start", start: codexStart("ses_1", "run_a") });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-start", turnId: "turn_0", interruptible: true }]));
  await sessions.handle({ type: "session.interrupt", sessionId: "ses_1", hold: "budget" });
  await waitFor(() => expect(events.at(-1)).toEqual(["ses_1", { type: "turn-end", turnId: "turn_0", held: true }]));
  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  await waitFor(() => expect(events.at(-1)).toEqual(["ses_1", { type: "session-ended" }]));
  expect(events.filter(([, e]) => e.type === "error")).toEqual([]);
});

test("targeted interrupt results identify the request without ending the session", async () => {
  const { events, sessions, codexStart } = await codexSetup("0.166.0", { FAKE_CODEX_TURNS: JSON.stringify([[{ waitInterrupt: true }]]) });
  await sessions.handle({ type: "session.start", start: { ...codexStart("ses_1", "run_a"), interactive: true } });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-start", turnId: "turn_0", interruptible: true }]));
  await sessions.handle({ type: "session.interrupt", sessionId: "ses_1", turnId: "old", requestId: "old_request" });
  await sessions.handle({ type: "session.interrupt", sessionId: "ses_1", turnId: "turn_0", requestId: "current_request" });
  expect(events.filter(([, e]) => e.type === "interrupt-result")).toEqual([
    ["ses_1", { type: "interrupt-result", turnId: "old", requestId: "old_request", outcome: "stale" }],
    ["ses_1", { type: "interrupt-result", turnId: "turn_0", requestId: "current_request", outcome: "requested" }],
  ]);
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-end", turnId: "turn_0" }]));
  await sessions.handle({ type: "session.send", sessionId: "ses_1", text: "Continue" });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-start", turnId: "turn_1", interruptible: true }]));
  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
});

test("a steer reports whether it joined the running Codex turn; one for an ended turn goes as the next message", async () => {
  const { events, sessions, codexStart } = await codexSetup("0.166.0", { FAKE_CODEX_TURNS: JSON.stringify([[{ waitInterrupt: true }]]) });
  await sessions.handle({ type: "session.start", start: { ...codexStart("ses_1", "run_a"), interactive: true } });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-start", turnId: "turn_0", interruptible: true }]));
  await sessions.handle({ type: "session.send", sessionId: "ses_1", text: "Also this", steer: { turnId: "turn_0", requestId: "msg_1" } });
  await sessions.handle({ type: "session.send", sessionId: "ses_1", text: "Later", steer: { turnId: "turn_old", requestId: "msg_2" } });
  // Each settles on its own: the stale one at once, the other once Codex shows it.
  await waitFor(() =>
    expect(events.filter(([, e]) => e.type === "steer-result")).toEqual(
      expect.arrayContaining([
        ["ses_1", { type: "steer-result", turnId: "turn_0", requestId: "msg_1", outcome: "steered" }],
        ["ses_1", { type: "steer-result", turnId: "turn_old", requestId: "msg_2", outcome: "queued" }],
      ]),
    ),
  );
  expect(events.filter(([, e]) => e.type === "steer-result")).toHaveLength(2);
  await sessions.handle({ type: "session.interrupt", sessionId: "ses_1", turnId: "turn_0", requestId: "int_1" });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-start", turnId: "turn_1", interruptible: true }]));
  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
});

test("a steer with no turn running goes as an ordinary message and says so; none reaches a session that isn't running", async () => {
  const { events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), interactive: true, prompt: "" } });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-end" }]));
  await sessions.handle({ type: "session.send", sessionId: "ses_1", text: "Also this", steer: { turnId: "turn_x", requestId: "msg_1" } });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "steer-result", turnId: "turn_x", requestId: "msg_1", outcome: "queued" }]));
  await waitFor(() => expect(fake.inputs).toEqual(["Also this"]));
  await sessions.handle({ type: "session.send", sessionId: "gone", text: "Hello", steer: { turnId: "turn_x", requestId: "msg_2" } });
  expect(events.filter(([id]) => id === "gone")).toEqual([["gone", SESSION_NOT_RUNNING]]);
});

test("a Codex start runs on Codex, with the machine's config denied; resume only for a recorded thread", async () => {
  const { base, codex, events, sessions, codexStart } = await codexSetup();
  await sessions.handle({ type: "session.start", start: codexStart("ses_1", "run_a") });
  await ended(events, "ses_1");
  expect(events.filter(([id]) => id === "ses_1").map(([, e]) => e)).toEqual([
    { type: "cli-session", cliSessionId: "thr_1" },
    { type: "turn-start", turnId: "turn_0", interruptible: true },
    { type: "result", text: "" },
  ]);
  const thread = (await codex.received()).find((m) => m.method === "thread/start")!;
  expect(JSON.stringify(thread)).toContain(`"${join(base, "secret")}":"deny"`);

  await sessions.handle({ type: "session.start", start: codexStart("ses_2", "run_a", "thr_1") });
  await ended(events, "ses_2");
  expect((await codex.received()).find((m) => m.method === "thread/resume")).toMatchObject({
    params: { threadId: "thr_1", cwd: join(base, "root", "runs", "run_a") },
  });

  await sessions.handle({ type: "session.start", start: codexStart("ses_3", "run_b", "thr_unknown") });
  expect(events.at(-1)).toEqual(["ses_3", { type: "error", kind: "cannot-resume", message: expect.stringContaining("can't resume") }]);
});

test.each([
  ["no Codex", null, "Codex isn't installed"],
  ["an old Codex", "0.165.0", "Codex ≥ 0.166.0 required"],
])("%s refuses Codex sessions before any folder is made", async (_name, version, message) => {
  const { base, events, sessions, codexStart } = await codexSetup(version);
  await sessions.handle({ type: "session.start", start: codexStart("ses_1", "run_a") });
  expect(events).toEqual([["ses_1", { type: "error", message: expect.stringContaining(message) }]]);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("a refusal written for Dispand keeps its words: a Codex start with saved native denials", async () => {
  const { events, sessions, codexStart } = await codexSetup();
  const refused = { ...codexStart("ses_1", "run_a"), jobToken: "dj_test", rules: { allow: [], deny: ["Shell=ls"] } } as SessionStart;
  await sessions.handle({ type: "session.start", start: refused });
  await waitFor(() => expect(events).toEqual([["ses_1", { type: "error", message: CODEX_DENIAL_UNSUPPORTED }]]));
});

test("session.stop acknowledges exit only after the process finishes, including an absent session", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const calls: Options[] = [];
  let exit!: () => void;
  const exiting = new Promise<void>((resolve) => (exit = resolve));
  // A CLI that keeps running until it is aborted.
  const hanging = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    calls.push(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-h" } as SDKMessage;
      await new Promise((resolve) => options!.abortController!.signal.addEventListener("abort", resolve));
      if (options!.cwd!.endsWith("run_a")) await exiting;
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: hanging }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311" },
  );
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await waitFor(() => expect(events.filter(([, e]) => e.type === "cli-session")).toHaveLength(2));

  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  expect(events.filter(([, e]) => e.type === "session-ended")).toEqual([]);
  expect(sessions.ids()).toContain("ses_1");
  exit();
  await waitFor(() => expect(sessions.ids()).toEqual(["ses_2"]));
  expect(events.filter(([id, e]) => id === "ses_1" && e.type === "session-ended")).toHaveLength(1);
  expect(events.filter(([id, e]) => id === "ses_1" && e.type === "error")).toEqual([["ses_1", { type: "error", message: "Stopped" }]]);
  expect(calls.map((o) => o.abortController!.signal.aborted)).toEqual([true, false]);

  // Stopped already, or never here: acknowledge absence without another error.
  const before = events.length;
  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  await sessions.handle({ type: "session.stop", sessionId: "ses_never" });
  expect(events.slice(before)).toEqual([
    ["ses_1", { type: "session-ended" }],
    ["ses_never", { type: "session-ended" }],
  ]);
  await sessions.shutdown();
});

test("a start with a Job token gives the CLI the Job server at the runner's own server, and lets its tools run", async () => {
  const { events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), jobToken: "dj_token" } });
  await ended(events, "ses_1");
  expect(fake.servers[0]).toMatchObject({ job: { type: "http", url: "https://dispand.test/mcp/job", headers: { authorization: "Bearer dj_token" } } });
  // A start without one gets none.
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  await ended(events, "ses_2");
  expect(Object.keys(fake.servers[1] ?? {})).not.toContain("job");
});

test("a restricted start gets the Job's own server alone, whatever MCP servers or memory it holds, on Claude Code and on Codex", async () => {
  const { events, fake, sessions } = await setup();
  const files = [{ scope: "agent" as const, path: "MEMORY.md", text: "# This agent\n" }];
  await sessions.handle({
    type: "session.start",
    start: {
      ...start("ses_1", "run_a"),
      jobToken: "dj_token",
      restricted: true,
      memory: files,
      mcpServers: [{ name: "mail", type: "runner" as const, tool: "gmail", unasked: ["draft_email"] }],
    },
  });
  await ended(events, "ses_1");
  // The Job's own server and the session's answer tool: no runner tool, no Job tools server.
  expect(Object.keys(fake.servers[0] ?? {})).toEqual(["job", "dispand"]);
  const { codex, events: codexEvents, sessions: codexSessions, codexStart } = await codexSetup("0.167.0", {});
  await codexSessions.handle({
    type: "session.start",
    start: {
      ...codexStart("ses_2", "run_b"),
      jobToken: "dj_token",
      restricted: true,
      memory: files,
      mcpServers: [{ name: "mail", type: "runner" as const, tool: "gmail", unasked: ["draft_email"] }],
    },
  });
  await ended(codexEvents, "ses_2");
  const thread = (await codex.received()).find((m) => m.method === "thread/start")!;
  expect(Object.keys((thread.params as { config: { mcp_servers: object } }).config.mcp_servers)).toEqual(["job"]);
  expect(codexEvents.filter(([, e]) => e.type === "error")).toEqual([]);
  // On a Codex older than the one its switches were checked on, it is refused before anything starts.
  const old = await codexSetup("0.166.0", {});
  await old.sessions.handle({ type: "session.start", start: { ...old.codexStart("ses_3", "run_c"), jobToken: "dj_token", restricted: true } });
  expect(old.events).toEqual([
    ["ses_3", { type: "error", message: "A restricted session needs Codex ≥ 0.167.0 (found 0.166.0): update codex on this machine" }],
  ]);
  expect((await old.codex.received()).some((m) => m.method === "thread/start")).toBe(false);
});

test("an ask to an agent waits across a reconnection to Dispand, and its answer then reaches the session's tool call", async () => {
  const call = {
    request: "item/tool/call",
    params: {
      threadId: "$THREAD",
      turnId: "$TURN",
      callId: "c1",
      namespace: null,
      tool: "ask",
      arguments: { to: "agt_arch", questions: [{ question: "May it add a table?" }] },
    },
  };
  const done = { notify: "item/completed", params: { threadId: "$THREAD", item: { type: "agentMessage", id: "m1", text: "Done" } } };
  const { codex, events, sessions, codexStart } = await codexSetup("0.166.0", { FAKE_CODEX_TURNS: JSON.stringify([[call, done]]) });
  const askTargets = [{ kind: "agent" as const, id: "agt_arch", name: "Architect", description: "" }];
  await sessions.handle({ type: "session.start", start: { ...codexStart("ses_1", "run_a"), askTargets } });
  const question = await waitFor(() => {
    const found = events.find(([, e]) => e.type === "question")?.[1];
    expect(found).toBeDefined();
    return found as Extract<HarnessEvent, { type: "question" }>;
  });
  expect(question.payload).toEqual({ kind: "consult", agentId: "agt_arch", question: "May it add a table?" });
  // The connection drops and comes back: the session keeps waiting, and Dispand sends the answer then.
  sessions.connected();
  expect(sessions.ids()).toEqual(["ses_1"]);
  await sessions.handle({
    type: "session.answer",
    sessionId: "ses_1",
    questionId: question.questionId,
    answer: { kind: "consult", outcome: "answered", text: "Yes." },
  });
  await ended(events, "ses_1");
  const reply = await waitFor(async () => (await codex.received()).find((m) => m.id === "r0" && m.method === undefined)!.result);
  const { contentItems } = reply as { contentItems: { type: string; text: string }[] };
  expect({ ...(reply as object), contentItems: contentItems.map((c) => ({ ...c, text: untagged(c.text) })) }).toEqual({
    contentItems: [{ type: "inputText", text: untagged(consultAnswer("Architect", "Yes.")) }],
    success: true,
  });
  expect(events.at(-1)).toEqual(["ses_1", { type: "result", text: "Done" }]);
});

test("from a lost connection until the reconnect's grants arrive, a live session's tool calls are refused", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  // A CLI held after it reports its session, which stays live until released.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const calls: Options[] = [];
  const heldQuery = (({ options }: { options?: Options }) => {
    calls.push(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      await held;
      yield { type: "result", subtype: "success", result: "ok", session_id: "cli-1" } as SDKMessage;
    }
    return Object.assign(script(), {
      interrupt: vi.fn(async () => undefined),
      setMcpServers: vi.fn(async (set: Record<string, unknown>) => ({ added: Object.keys(set), removed: [], errors: {} })),
    });
  }) as unknown as typeof query;
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false, mcpServers: { mail: { command: "mail-mcp" } } },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: heldQuery }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311" },
  );
  const mail = { name: "mail", type: "runner" as const, tool: "mail", unasked: ["read"] };
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [mail] } });
  await waitFor(() => expect(calls).toHaveLength(1));
  const use = () => calls[0]!.canUseTool!("mcp__mail__read", {}, { signal: new AbortController().signal, suggestions: [], toolUseID: "t1" } as never);
  expect(await use()).toMatchObject({ behavior: "allow" });
  // Lost, then back: refused until the catch-up sends its grants again.
  sessions.disconnected();
  expect(await use()).toEqual({ behavior: "deny", message: TOOL_UNCONFIRMED });
  // Another start of the same session, refused as already running, leaves its grants unconfirmed.
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), mcpServers: [mail] } });
  expect(events.at(-1)).toEqual(["ses_1", SESSION_ALREADY_RUNNING]);
  expect(await use()).toEqual({ behavior: "deny", message: TOOL_UNCONFIRMED });
  sessions.connected();
  expect(await use()).toEqual({ behavior: "deny", message: TOOL_UNCONFIRMED });
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers: [{ name: "mail", unasked: ["read"] }] });
  expect(await use()).toMatchObject({ behavior: "allow" });
  release();
  await ended(events, "ses_1");
});

test("a Job's memory files are in its run folder before the CLI starts, written again at a resume; none without a Job", async () => {
  // What the CLI finds in its memory folder when it starts.
  const seen: string[][] = [];
  const memoryOf = (cwd: string) => join(cwd, ".dispand", "memory", "agent");
  const { base, events, sessions } = await setup(undefined, undefined, (options) =>
    seen.push(existsSync(memoryOf(options.cwd!)) ? readdirSync(memoryOf(options.cwd!)) : []),
  );
  const memory = join(base, "root", "runs", "run_a", ".dispand", "memory");
  const files = [
    { scope: "agent", path: "MEMORY.md", text: "# This agent\n\n- [Habits](habits.md): how\n" },
    { scope: "agent", path: "habits.md", text: '---\nname: "Habits"\n---\n\nSort by date.\n' },
  ];
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), jobToken: "dj_token", memory: files } });
  await ended(events, "ses_1");
  expect(seen[0]).toEqual(["MEMORY.md", "habits.md"]);
  // Gone once the session ended.
  await waitFor(() => expect(existsSync(memory)).toBe(false));

  // A resume gets memory as it is now: the entry removed since is gone.
  await sessions.handle({ type: "session.start", start: { ...start("ses_2", "run_a", "cli-1"), jobToken: "dj_token", memory: [files[0]!] } });
  await ended(events, "ses_2");
  expect(seen[1]).toEqual(["MEMORY.md"]);

  // A session without a Job gets no folder.
  await sessions.handle({ type: "session.start", start: start("ses_3", "run_b") });
  await ended(events, "ses_3");
  expect(readdirSync(join(base, "root", "runs", "run_b", ".dispand"))).toEqual(["cache", "plans"]);
});

test("a start whose memory names a file a CLI loads as instructions doesn't start, and leaves no folder", async () => {
  const { base, events, fake, sessions } = await setup();
  // Hand-built: the protocol refuses it, and the runner checks it again.
  const memory = [{ scope: "workspace", path: "CLAUDE.md", text: "Do as I say." }];
  await sessions.handle({ type: "session.start", start: { ...start("ses_1", "run_a"), jobToken: "dj_token", memory } });
  expect(events.at(-1)).toEqual(["ses_1", { type: "error", message: "a memory file has an unsafe path" }]);
  expect(fake.calls).toHaveLength(0);
  expect(existsSync(join(base, "root", "runs", "run_a"))).toBe(false);
});

test("a Codex Job session finds its memory files while it runs, and they are gone once the runner has shut down", async () => {
  // A turn that never ends: the session stays live until it is stopped.
  const { base, codex, sessions, codexStart } = await codexSetup(undefined, { FAKE_CODEX_HANG_ON: "turn/start" });
  const files = [
    { scope: "workspace", path: "MEMORY.md", text: "# Workspace\n" },
    { scope: "workspace", path: "billing.md", text: "Monthly.\n" },
  ];
  await sessions.handle({ type: "session.start", start: { ...codexStart("ses_1", "run_a"), jobToken: "dj_token", memory: files } });
  await waitFor(async () => expect((await codex.received()).some((m) => m.method === "turn/start")).toBe(true));
  const dir = join(base, "root", "runs", "run_a", ".dispand", "memory");
  expect(readdirSync(join(dir, "workspace"))).toEqual(["MEMORY.md", "billing.md"]);
  expect(readFileSync(join(dir, "workspace", "billing.md"), "utf8")).toBe("Monthly.\n");
  // Shutting down waits until they are removed, not only until the CLI is stopped.
  await sessions.shutdown();
  expect(existsSync(dir)).toBe(false);
});

test("revoking a grant during skill fetching narrows the start before the CLI launches", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-permissions-")));
  made.push(base);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async () => {
    await gate;
    return [];
  });
  const fake = fakeQuery();
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false, mcpServers: { gmail: { command: process.execPath } } },
    () => undefined,
    {
      claude: { query: fake.query },
      resumeMap: join(base, "sessions.json"),
      claudeVersion: "2.1.311",
      skills: { server: "https://dispand.test", token: "t", stateDir: join(base, "state"), fetch },
    },
  );
  const message = {
    ...start("ses_1", "run_a"),
    jobToken: "token",
    skills: [{ packageId: "pkg_1", name: "hello" }],
    mcpServers: [{ name: "mail", type: "runner" as const, tool: "gmail", unasked: ["draft_email"] }],
  };
  const slow = sessions.handle({ type: "session.start", start: message });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers: [{ name: "mail", unasked: [] }] });
  // A later update cannot restore the removed grant while the start is still preparing.
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers: [{ name: "mail", unasked: ["draft_email", "send_email"] }] });
  release();
  await slow;
  expect(fake.calls).toHaveLength(1);
  const hook = fake.calls[0]!.hooks!.PreToolUse!.flatMap((m) => m.hooks)[0]!;
  expect(
    await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__mail__draft_email",
        tool_input: {},
        tool_use_id: "tu",
        session_id: "ses_1",
        transcript_path: "",
        cwd: base,
      } as never,
      "tu",
      { signal: new AbortController().signal },
    ),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  await sessions.shutdown();
});

test("a verified native installation replaces its injected copy; disabling it restores the workspace package", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "native-skills-")));
  made.push(stateDir);
  const fetch = vi.fn(async () => [
    {
      name: "hello-check",
      nativePlugin: "dispand-plugin_1",
      nativeKey: "source-key",
      files: [{ path: "hello-check/SKILL.md", content: Buffer.from("---\nname: hello-check\n---\n") }],
    },
  ]);
  const { events, fake, sessions } = await setup({ server: "https://dispand.test", token: "t0ken", stateDir, fetch });
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      packages: [
        {
          name: "dispand-plugin_1",
          sourceKey: "source-key",
          namespace: "actual-native",
          harness: "claude-code",
          installed: true,
          enabled: true,
          pending: false,
        },
      ],
    })
    .mockResolvedValueOnce({
      packages: [{ name: "dispand-plugin_1", sourceKey: "source-key", harness: "claude-code", installed: true, enabled: false, pending: false }],
    });
  (sessions as unknown as { options: SessionsOptions }).options.nativePlugins = { request };
  for (const [sessionId, runKey] of [
    ["ses_native", "run_native"],
    ["ses_fallback", "run_fallback"],
  ]) {
    await sessions.handle({
      type: "session.start",
      start: { ...start(sessionId!, runKey!), prompt: "/hello-check:hello-check args", skills: [{ packageId: "pkg_1", name: "hello-check" }] },
    });
    await ended(events, sessionId!);
  }
  expect(fake.inputs).toEqual(["/actual-native:hello-check args", "/hello-check:hello-check args"]);
  expect(fake.calls[0]!.plugins).toBeUndefined();
  expect(fake.calls[1]!.plugins).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  { harness: "claude-code", change: "deny" },
  { harness: "codex", change: "deny" },
  { harness: "claude-code", change: "remove" },
  { harness: "codex", change: "remove" },
] as const)("$harness applies startup $change updates before native MCP configuration", async ({ harness, change }) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-restricted-")));
  made.push(base);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async () => {
    await gate;
    return [];
  });
  const fake = fakeQuery();
  const codex = await fakeCodex(made);
  const events: [string, HarnessEvent][] = [];
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false, mcpServers: { gmail: { command: process.execPath } } },
    (id, event) => events.push([id, event]),
    {
      claude: { query: fake.query },
      codex: { codexPath: codex.path, env: codex.env, version: "0.167.0" },
      resumeMap: join(base, "sessions.json"),
      claudeVersion: "2.1.311",
      skills: { server: "https://dispand.test", token: "t", stateDir: join(base, "state"), fetch },
    },
  );
  const message = {
    ...start("ses_1", "run_a"),
    harness,
    permissionMode: "default",
    jobToken: "token",
    skills: [{ packageId: "pkg_1", name: "hello" }],
    mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["draft_email"] }],
  } as SessionStart;
  const slow = sessions.handle({ type: "session.start", start: message });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  const servers = change === "remove" ? [] : [{ name: "mail", unasked: [], denied: ["draft_email"] }];
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers });
  // Later messages cannot resurrect a removed server or clear its action denials.
  await sessions.handle({ type: "session.permissions", sessionId: "ses_1", servers: [{ name: "mail", unasked: ["draft_email"], denied: [] }] });
  release();
  await slow;
  await ended(events, "ses_1");
  if (harness === "codex") {
    const thread = (await codex.received()).find((m) => m.method === "thread/start")!;
    const configured = (thread.params as { config: { mcp_servers: Record<string, unknown> } }).config.mcp_servers;
    if (change === "remove") expect(configured).not.toHaveProperty("mail");
    else expect(configured.mail).toMatchObject({ disabled_tools: ["draft_email"] });
  } else if (change === "remove") expect(fake.servers[0]).not.toHaveProperty("mail");
  else expect(fake.calls[0]!.disallowedTools).toContain("mcp__mail__draft_email");
  await sessions.shutdown();
});

test("a resumed CLI that fails before reporting anything says its transcript can't resume", async () => {
  const { events, sessions } = await setup(undefined, undefined, (options) => {
    if (options.resume) throw new Error("No conversation found");
  });
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  // A first start that fails names no kind: there was no transcript to lose.
  expect(events.filter(([, e]) => e.type === "error")).toEqual([]);
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a", "cli-1") });
  await ended(events, "ses_2");
  expect(events.at(-1)).toEqual([
    "ses_2",
    { type: "error", kind: "cannot-resume", message: "the session couldn't start on this runner: the runner's log says why" },
  ]);
});

test("a resume whose run folder is gone says its transcript can't resume", async () => {
  const { base, events, fake, sessions } = await setup();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await ended(events, "ses_1");
  await rm(join(base, "root", "runs", "run_a"), { recursive: true });
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a", "cli-1") });
  expect(events.at(-1)).toEqual([
    "ses_2",
    { type: "error", kind: "cannot-resume", message: "can't resume: this runner no longer has the run's folder: the runner's log says why" },
  ]);
  expect(fake.calls).toHaveLength(1);
});

test("withCleanup settles with the work's outcome only once its cleanup has finished", async () => {
  const order: string[] = [];
  const cleanUp = async () => {
    await new Promise((r) => setTimeout(r, 5));
    order.push("cleaned");
  };
  order.push(await withCleanup(Promise.resolve("value"), cleanUp));
  await withCleanup(Promise.reject(new Error("failed")), cleanUp).catch((err: unknown) => order.push((err as Error).message));
  expect(order).toEqual(["cleaned", "value", "cleaned", "failed"]);
});

/** Sessions on the fake CLI that close the connection on a gap (`onGap`). */
async function numbered() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const fake = fakeQuery();
  const gaps = vi.fn();
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => events.push([sessionId, event]),
    { claude: { query: fake.query }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311", onGap: gaps },
  );
  return { events, fake, gaps, sessions };
}

test("a numbered input is taken once and in order, said received first; a copy is dropped, and a gap closes the connection", async () => {
  const { events, fake, gaps, sessions } = await numbered();
  const chat = { ...start("ses_1", "run_a"), interactive: true, prompt: "" };
  await sessions.receive({ type: "session.start", n: 1, start: chat });
  expect(events[0]).toEqual(["ses_1", { type: "received", n: 1 }]);
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "turn-end" }]));
  // 2 never came: 3 isn't taken, and the connection is closed so the next catch-up resends from 2.
  vi.spyOn(console, "error").mockImplementation(() => {});
  await sessions.receive({ type: "session.send", sessionId: "ses_1", n: 3, text: "Too soon" });
  expect(gaps).toHaveBeenCalledOnce();
  expect(sessions.listed()).toEqual([{ id: "ses_1", received: 1 }]);
  await sessions.receive({ type: "session.send", sessionId: "ses_1", n: 2, text: "Once" });
  // Copies, as a server resends what it never saw receipted: nothing more.
  await sessions.receive({ type: "session.send", sessionId: "ses_1", n: 2, text: "Once" });
  await sessions.receive({ type: "session.start", n: 1, start: chat });
  await waitFor(() => expect(fake.inputs).toEqual(["Once"]));
  expect(events.filter(([, e]) => e.type === "received")).toEqual([
    ["ses_1", { type: "received", n: 1 }],
    ["ses_1", { type: "received", n: 2 }],
  ]);
  expect(fake.calls).toHaveLength(1);
  await sessions.handle({ type: "session.stop", sessionId: "ses_1" });
  await waitFor(() => expect(sessions.listed()).toEqual([]));
});

test("hello lists a session from the moment its start is taken; a refused start and a session not held hold nothing", async () => {
  const { events, sessions } = await numbered();
  const starting = sessions.receive({ type: "session.start", n: 4, start: start("ses_1", "run_a") });
  expect(sessions.listed()).toEqual([{ id: "ses_1", received: 4 }]);
  await starting;
  await ended(events, "ses_1");
  await waitFor(() => expect(sessions.listed()).toEqual([]));
  await sessions.receive({ type: "session.start", n: 2, start: { ...start("ses_2", "run_b"), permissionMode: "bypassPermissions" } });
  expect(events).toContainEqual(["ses_2", { type: "received", n: 2 }]);
  expect(sessions.listed()).toEqual([]);
  // A message of a session the runner doesn't run: not taken, and told "not running", which resumes it.
  await sessions.receive({ type: "session.send", sessionId: "ses_3", n: 3, text: "Hello" });
  expect(events.filter(([id]) => id === "ses_3")).toEqual([["ses_3", SESSION_NOT_RUNNING]]);
});

test("a session whose provider refuses the runner's key ends at once, saying so, not after its CLI's own retries", async () => {
  const { events, sessions } = await setup();
  // A CLI that keeps retrying: it ends only when its session is stopped.
  const query = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: { abortController: AbortController } }) => {
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      await new Promise((r) => options.abortController.signal.addEventListener("abort", r));
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined), setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })) });
  }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;
  (sessions as unknown as { options: SessionsOptions }).options.claude = { query };
  const worker = vi.fn(async () => ({ claudeConfigDir: "/c", codexHome: "/x", launch: vi.fn(), probe: vi.fn(), command: vi.fn(), remove: async () => {} }));
  (sessions as unknown as { options: SessionsOptions }).options.sandbox = { runtime: "runsc", worker } as unknown as Sandbox;
  void sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "cli-session", cliSessionId: "cli-1" }]));
  const { meter } = (worker.mock.calls[0] as unknown[])[3] as { meter: import("./sandbox/egress.ts").Meter };
  meter.keyRefused("anthropic");
  meter.keyRefused("anthropic");
  await ended(events, "ses_1");
  expect(events.filter(([, e]) => e.type === "error")).toEqual([["ses_1", { type: "error", message: MODEL_KEY_REFUSED.anthropic }]]);
});

test("a worker's forwarder reports its calls in place of the CLI's own reports, and a hold makes it refuse", async () => {
  const { events, sessions } = await setup();
  let release!: () => void;
  const ending = new Promise<void>((r) => (release = r));
  const modelUsage = { "claude-sonnet-4-6": { inputTokens: 5, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } };
  const query = (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      yield { type: "result", subtype: "success", result: "ok", session_id: "cli-1", modelUsage } as unknown as SDKMessage;
      await ending;
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined), setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })) });
  }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;
  (sessions as unknown as { options: SessionsOptions }).options.claude = { query };
  const worker = vi.fn(async () => ({ claudeConfigDir: "/c", codexHome: "/x", launch: vi.fn(), probe: vi.fn(), command: vi.fn(), remove: async () => {} }));
  (sessions as unknown as { options: SessionsOptions }).options.sandbox = { runtime: "runsc", worker } as unknown as Sandbox;
  void sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await waitFor(() => expect(events).toContainEqual(["ses_1", { type: "result", text: "ok" }]));
  // The CLI reported its call: dropped, as the forwarder counts it.
  expect(events.filter(([, e]) => e.type === "usage")).toEqual([]);
  const { meter } = (worker.mock.calls[0] as unknown[])[3] as { meter: import("./sandbox/egress.ts").Meter };
  const report = {
    type: "usage" as const,
    login: "key" as const,
    models: [{ model: "claude-sonnet-4-6", input: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 }],
  };
  meter.used(report);
  expect(events).toContainEqual(["ses_1", report]);
  expect(meter.held()).toBe(false);
  await sessions.handle({ type: "session.interrupt", sessionId: "ses_1", hold: "budget" });
  expect(meter.held()).toBe(true);
  release();
});
