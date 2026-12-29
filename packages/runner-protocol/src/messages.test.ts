import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { bounded } from "./bounds.ts";
import {
  HarnessEvent,
  MAX_USAGE_CALLS,
  MAX_USAGE_TOKENS,
  OLDEST_PROTOCOL_VERSION,
  OutputField,
  parseRunnerMessage,
  parseServerMessage,
  RunFilePath,
  PERMISSION_INPUT,
  PROTOCOL_VERSION,
  ProtocolError,
  RunnerToServer,
  ServerToRunner,
  type SessionStart,
} from "./index.ts";
import { marksReadOnly, PROTOCOL_DIGEST } from "./messages.ts";

/**
 * Each server message by what it needs from the connection (protocol 43): every new one must be put here.
 * - numbered: a session's start, chat message or answer, which must reach it once; it carries `n` and
 *   the runner receipts it (`inputs.ts`);
 * - idempotent: built from rows and sent again as often as needed (a hold is sent again by each reconcile);
 * - request: a call whose caller waits for the reply, and fails when the connection drops;
 * - reply: the hub's answer to something the runner sent, which the runner repeats or asks again;
 * - enrollment: a one-time challenge's confirmation, which a person starts over when it is lost.
 */
const KINDS = {
  "session.start": "numbered",
  "session.send": "numbered",
  "session.answer": "numbered",
  "session.permissions": "idempotent",
  "session.stop": "idempotent",
  "session.stopHelper": "idempotent",
  "grant.end": "idempotent",
  "runner.hold": "idempotent",
  "browser.watch": "idempotent",
  "session.interrupt": "request",
  "clis.request": "request",
  "commands.request": "request",
  "models.request": "request",
  "plugin.request": "request",
  "tool.discover": "request",
  "tool.call": "request",
  "files.fetch": "request",
  "files.send": "request",
  "session.narrow": "request",
  "check.run": "request",
  "check.stop": "idempotent",
  ack: "reply",
  "grant.checked": "reply",
  "subscription.enrolled": "enrollment",
} as const satisfies Record<ServerToRunner["type"], string>;

test("every server message is classified, and only a session's start, chat messages and answers are numbered", () => {
  const types = ServerToRunner.options.map((o) => o.shape.type.value).sort();
  expect(Object.keys(KINDS).sort()).toEqual(types);
  const numbered = ServerToRunner.options.filter((o) => "n" in o.shape).map((o) => o.shape.type.value);
  expect(numbered.sort()).toEqual(
    Object.entries(KINDS)
      .flatMap(([type, kind]) => (kind === "numbered" ? [type] : []))
      .sort(),
  );
});

test("a start with a field the runner doesn't know is refused, never started without it", () => {
  expect(() => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, later: true } }))).toThrow(ProtocolError);
  expect(() => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...codexStart, later: true } }))).toThrow(ProtocolError);
  expect(parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start }))).toMatchObject({ n: 1 });
});

test("a numbered input has its number, from 1", () => {
  for (const n of [undefined, 0, -1, 1.5])
    expect(() => parseServerMessage(JSON.stringify({ type: "session.send", sessionId: "ses_1", n, text: "hi" }))).toThrow(ProtocolError);
  expect(parseRunnerMessage(JSON.stringify({ type: "event", seq: 1, sessionId: "ses_1", event: { type: "received", n: 3 } }))).toMatchObject({
    event: { type: "received", n: 3 },
  });
});

test("targeted interrupts require a request id and turn id together", () => {
  for (const target of [{ turnId: "turn_1" }, { requestId: "request_1" }]) {
    expect(ServerToRunner.safeParse({ type: "session.interrupt", sessionId: "ses_1", ...target }).success).toBe(false);
  }
});

test("a hold is never targeted: it cuts whatever turn runs", () => {
  expect(ServerToRunner.safeParse({ type: "session.interrupt", sessionId: "ses_1", hold: "budget" }).success).toBe(true);
  expect(ServerToRunner.safeParse({ type: "session.interrupt", sessionId: "ses_1", turnId: "turn_1", requestId: "req_1", hold: "budget" }).success).toBe(false);
  expect(ServerToRunner.safeParse({ type: "session.interrupt", sessionId: "ses_1", hold: "spending" }).success).toBe(false);
});

describe("usage reports", () => {
  const counts = { input: 2, cacheRead: 13_386, cacheWrite: 7000, cacheWrite1h: 7000, output: 146 };
  const usage = (models: unknown[], extra: object = {}) => HarnessEvent.safeParse({ type: "usage", login: "key", models, ...extra }).success;

  test("a usage event holds counts and kinds only, so no field could hold text", () => {
    const option = HarnessEvent.options.find((o) => o.shape.type.value === "usage")!;
    const fields: Record<string, string> = {};
    const walk = (schema: z.ZodType, path: string): void => {
      const def = schema._zod.def as Record<string, unknown> & { type: string };
      if (def.type === "optional") return walk(def.innerType as z.ZodType, path);
      if (def.type === "object") for (const [key, value] of Object.entries(def.shape as Record<string, z.ZodType>)) walk(value, path ? `${path}.${key}` : key);
      else if (def.type === "array") walk(def.element as z.ZodType, `${path}[]`);
      else fields[path] = def.type;
    };
    walk(option, "");
    expect(fields).toEqual({
      type: "literal",
      login: "enum",
      estimated: "literal",
      "models[].model": "string",
      "models[].input": "number",
      "models[].cacheRead": "number",
      "models[].cacheWrite": "number",
      "models[].cacheWrite1h": "number",
      "models[].output": "number",
      "models[].calls": "number",
    });
    // The one string is a model id: no space, line break or punctuation that words need.
    for (const model of [
      "claude-sonnet-5-5",
      "claude-opus-5-5[1m]",
      "us.anthropic.claude-haiku-5-5-v1:0",
      "claude-sonnet-5-5@20261001",
      "org/model:latest",
      "a",
    ]) {
      expect(usage([{ model, ...counts }]), model).toBe(true);
    }
    for (const model of ["", "two words", "line\nbreak", "-dash", "<synthetic>", "x".repeat(101), "quote'd", "semi;colon", "é"]) {
      expect(usage([{ model, ...counts }]), model).toBe(false);
    }
  });

  test("counts are bounded non-negative integers", () => {
    for (const n of [0, 1, MAX_USAGE_TOKENS]) expect(usage([{ model: "m", ...counts, output: n }])).toBe(true);
    for (const n of [-1, 1.5, MAX_USAGE_TOKENS + 1, Number.NaN, "12"]) expect(usage([{ model: "m", ...counts, output: n }])).toBe(false);
    // The 1-hour writes are some of the writes.
    expect(usage([{ model: "m", ...counts, cacheWrite: 10, cacheWrite1h: 11 }])).toBe(false);
  });

  test("the calls a model's counts sum are a bounded positive integer, absent for one (protocol 50)", () => {
    for (const calls of [1, 8, MAX_USAGE_CALLS, undefined]) expect(usage([{ model: "m", ...counts, calls }])).toBe(true);
    for (const calls of [0, -1, 2.5, MAX_USAGE_CALLS + 1, "8"]) expect(usage([{ model: "m", ...counts, calls }])).toBe(false);
  });

  test("a report names one to twenty models, a login kind and at most the estimate flag", () => {
    expect(usage([])).toBe(false);
    expect(usage(Array.from({ length: 21 }, () => ({ model: "m", ...counts })))).toBe(false);
    expect(usage([{ model: "m", ...counts }], { login: "subscription" })).toBe(false);
    expect(usage([{ model: "m", ...counts }], { estimated: false })).toBe(false);
  });
});

const start: SessionStart = {
  sessionId: "ses_1",
  harness: "claude-code",
  cwd: { mode: "per-run", runKey: "run_01J" },
  systemPrompt: "You are helpful.",
  prompt: "Say hello",
  expectedOutputs: [{ name: "summary", description: "One line", type: "string" }],
  interactive: true,
  resumeCliSessionId: "cli-123",
  permissionMode: "default",
  model: "sonnet",
  skills: [{ packageId: "pkg_1", name: "hello-check" }],
  mcpServers: [
    { name: "github", type: "http", url: "https://api.githubcopilot.com/mcp/", transport: "streamable-http", headers: { Authorization: "Bearer x" } },
    { name: "fetch", type: "runner", tool: "fetch" },
  ],
};

const codexStart: SessionStart = { ...start, harness: "codex", permissionMode: "bypassPermissions", skills: [], mcpServers: [] };

test("native rule snapshots are bounded and require a Job token", () => {
  const rules = { allow: ["Bash(npm test:*)"], deny: ["Edit"] };
  const message = (extra: object) => JSON.stringify({ type: "session.start", n: 1, start: { ...start, ...extra } });
  expect(() => parseServerMessage(message({ rules }))).toThrow(ProtocolError);
  expect(parseServerMessage(message({ jobToken: "dj_abc", rules }))).toMatchObject({ start: { rules } });
  for (const bad of [
    { allow: ["x".repeat(1001)], deny: [] },
    { allow: Array(201).fill("Bash"), deny: [] },
    { allow: [], deny: Array(201).fill("Edit") },
    { allow: ["Bash\u0000"], deny: [] },
  ])
    expect(() => parseServerMessage(message({ jobToken: "dj_abc", rules: bad }))).toThrow(ProtocolError);
});

/** The message of the ProtocolError `raw` is refused with. */
function refusalOf(raw: string): string {
  try {
    parseRunnerMessage(raw);
  } catch (error) {
    if (error instanceof ProtocolError) return error.message;
    throw error;
  }
  throw new Error("Message was accepted");
}

const pluginServer = {
  tool: "tool_01",
  plugin: "case-law",
  digest: `sha256:${"0".repeat(64)}`,
  entry: { command: "./server.mjs", args: ["--stdio"], env: { MODE: "read" } },
};

const serverMessages: ServerToRunner[] = [
  { type: "plugin.request", requestId: "req_native", operation: { action: "list" } },
  { type: "plugin.request", requestId: "req_preview", operation: { action: "remove", name: "demo", targets: ["codex"], dryRun: true } },
  {
    type: "plugin.request",
    requestId: "req_workspace",
    operation: { action: "add-workspace", name: "dispand-skillpkg_1", targets: ["codex"], dryRun: true, files: [{ path: "writing/SKILL.md", base64: "eA==" }] },
  },
  { type: "session.start", n: 1, start },
  { type: "session.start", n: 1, start: { ...start, expectedOutputs: [] } },
  { type: "session.start", n: 1, start: codexStart },
  { type: "session.start", n: 1, start: { ...start, jobToken: "dj_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ" } },
  { type: "tool.discover", requestId: "req_1", tool: "fetch" },
  { type: "tool.discover", requestId: "req_4", tool: pluginServer },
  { type: "tool.call", requestId: "req_5", tool: pluginServer, action: "search", arguments: {} },
  { type: "session.start", n: 1, start: { ...start, mcpServers: [{ name: "case_law", type: "plugin", ...pluginServer, unasked: ["search"] }] } },
  { type: "tool.call", requestId: "req_3", tool: "mail", action: "search", arguments: { query: "is:unread" } },
  { type: "session.send", sessionId: "ses_1", n: 2, text: "more" },
  {
    type: "session.answer",
    sessionId: "ses_1",
    n: 3,
    questionId: "q1",
    answer: { kind: "choice", answers: { "Which one?": "A", "Which ones?": ["B", "C"] } },
  },
  {
    type: "session.answer",
    sessionId: "ses_1",
    n: 4,
    questionId: "q2",
    answer: { kind: "permission", decision: "deny", message: "not now" },
  },
  {
    type: "session.answer",
    sessionId: "ses_1",
    n: 5,
    questionId: "q3",
    answer: { kind: "confirm-outputs", confirmed: false, feedback: "shorter" },
  },
  { type: "session.send", sessionId: "ses_1", n: 2, text: "also this", steer: { turnId: "turn_1", requestId: "msg_1" } },
  { type: "session.interrupt", sessionId: "ses_1" },
  { type: "session.interrupt", sessionId: "ses_1", turnId: "turn_1", requestId: "req_1" },
  { type: "session.interrupt", sessionId: "ses_1", hold: "budget" },
  { type: "session.interrupt", sessionId: "ses_1", hold: "jobLimit" },
  { type: "session.stop", sessionId: "ses_1" },
  { type: "session.stopHelper", sessionId: "ses_1", helperId: "task_1/run_1" },
  { type: "ack", seq: 42 },
];

const runnerMessages: RunnerToServer[] = [
  { type: "plugin.replied", requestId: "req_native", report: { targets: [], packages: [] } },
  {
    type: "hello",
    runnerVersion: "0.1.0",
    clis: { claude: "2.1.0", codex: { version: "0.166.0", signedIn: true } },
    tools: ["fetch"],
    sessions: [{ id: "ses_1", received: 2 }],
    lastSeq: 3,
  },
  { type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: [], lastSeq: 0 },
  {
    type: "tool.discovered",
    requestId: "req_1",
    actions: [{ name: "fetch", description: "Fetches a URL", inputSchema: { type: "object", properties: { url: { type: "string" } } } }],
  },
  { type: "tool.discovered", requestId: "req_2", error: "the server didn't start" },
  { type: "tool.called", requestId: "req_3", content: [{ type: "text", text: "[]" }], isError: false },
  { type: "tool.called", requestId: "req_5", content: [{ type: "text", text: "[]" }], isError: false, hasMore: true },
  { type: "tool.called", requestId: "req_4", error: "the action send of mail isn't read-only" },
  ...(
    [
      { type: "cli-session", cliSessionId: "cli-123" },
      { type: "turn-start", turnId: "turn_1", interruptible: true },
      { type: "session-ended" },
      { type: "text", delta: "Hel" },
      { type: "text", delta: "Next", newMessage: true },
      { type: "tool", name: "Bash", status: "started" },
      {
        type: "tool",
        name: "Bash",
        status: "started",
        args: [
          { name: "command", value: "pnpm test" },
          { name: "content", value: "x", cut: true },
        ],
      },
      {
        type: "question",
        questionId: "q1",
        payload: {
          kind: "choice",
          questions: [
            {
              question: "Which one?",
              header: "Pick",
              options: [{ label: "A", description: "first" }, { label: "B" }],
              multiSelect: false,
            },
          ],
        },
      },
      {
        type: "question",
        questionId: "q2",
        payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: true },
      },
      { type: "question", questionId: "q3", payload: { kind: "confirm-outputs", values: { summary: "hi" } } },
      { type: "turn-end" },
      { type: "turn-end", turnId: "turn_1" },
      { type: "turn-end", turnId: "turn_1", held: true },
      { type: "turn-end", held: true },
      {
        type: "usage",
        login: "plan",
        models: [
          { model: "claude-sonnet-5-5", input: 2, cacheRead: 13_386, cacheWrite: 7000, cacheWrite1h: 7000, output: 146 },
          { model: "claude-haiku-5-5", input: 1250, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 186 },
        ],
      },
      {
        type: "usage",
        login: "key",
        estimated: true,
        models: [{ model: "gpt-5-codex", input: 260, cacheRead: 20_352, cacheWrite: 0, cacheWrite1h: 0, output: 40 }],
      },
      { type: "interrupt-result", turnId: "turn_1", requestId: "req_1", outcome: "requested" },
      { type: "steer-result", turnId: "turn_1", requestId: "msg_1", outcome: "steered" },
      { type: "steer-result", turnId: "turn_1", requestId: "msg_2", outcome: "queued" },
      { type: "outputs-accepted", values: { summary: "hi" } },
      { type: "result", text: "done" },
      { type: "error", message: "boom" },
      { type: "error", kind: "cannot-resume", message: "no transcript" },
    ] satisfies HarnessEvent[]
  ).map((event, i): RunnerToServer => ({ type: "event", seq: i + 1, sessionId: "ses_1", event })),
];

describe("server to runner", () => {
  test.each(serverMessages.map((m, i) => [`${m.type} ${i}`, m] as const))("%s round-trips", (_type, msg) => {
    expect(parseServerMessage(JSON.stringify(msg))).toEqual(msg);
  });

  test("unknown type throws ProtocolError", () => {
    expect(() => parseServerMessage(JSON.stringify({ type: "session.explode", sessionId: "x" }))).toThrow(ProtocolError);
  });

  test("invalid JSON throws ProtocolError", () => {
    expect(() => parseServerMessage("{not json")).toThrow(ProtocolError);
  });

  test("a fixed cwd throws: sessions run only in fresh per-run folders", () => {
    const msg = { type: "session.start", n: 1, start: { ...start, cwd: { mode: "fixed", path: "/srv/work" } } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });

  test("duplicate expected output names throw", () => {
    const field = { name: "summary", type: "string" };
    const msg = { type: "session.start", n: 1, start: { ...start, expectedOutputs: [field, { ...field, description: "again" }] } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });

  test("an empty resumeCliSessionId throws", () => {
    const msg = { type: "session.start", n: 1, start: { ...start, resumeCliSessionId: "" } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });

  test("protocol 2: a hello without lastSeq or tools throws", () => {
    const hello = { type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: [], lastSeq: 0 };
    expect(parseRunnerMessage(JSON.stringify(hello))).toEqual(hello);
    for (const key of ["lastSeq", "tools"]) {
      const old: Record<string, unknown> = { ...hello };
      delete old[key];
      expect(() => parseRunnerMessage(JSON.stringify(old))).toThrow(ProtocolError);
    }
  });

  test("an mcp server named dispand is refused", () => {
    const msg = { type: "session.start", n: 1, start: { ...start, mcpServers: [{ name: "dispand", type: "runner", tool: "fetch" }] } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });

  test.each(["", "has space", "a/b", "x".repeat(65)])("an mcp server named %j is refused", (name) => {
    const msg = { type: "session.start", n: 1, start: { ...start, mcpServers: [{ name, type: "runner", tool: "fetch" }] } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });

  test("21 headers are refused", () => {
    const headers = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, "v"]));
    const server = { name: "github", type: "http", url: "https://example.test/mcp", transport: "sse", headers };
    const msg = { type: "session.start", n: 1, start: { ...start, mcpServers: [server] } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
    const twenty = { ...server, headers: Object.fromEntries(Object.entries(headers).slice(0, 20)) };
    expect(parseServerMessage(JSON.stringify({ ...msg, start: { ...start, mcpServers: [twenty] } }))).toMatchObject({ type: "session.start" });
  });

  test("a codex start with acceptEdits is refused", () => {
    for (const permissionMode of ["acceptEdits", "plan"]) {
      const msg = { type: "session.start", n: 1, start: { ...codexStart, permissionMode } };
      expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
    }
    expect(parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...codexStart, permissionMode: "default" } }))).toMatchObject({
      start: { harness: "codex", permissionMode: "default" },
    });
  });

  test("a start without skills or mcpServers throws", () => {
    for (const key of ["skills", "mcpServers"]) {
      const old: Record<string, unknown> = { ...start };
      delete old[key];
      expect(() => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: old }))).toThrow(ProtocolError);
    }
  });

  test("per-run key with path separators throws", () => {
    const msg = { type: "session.start", n: 1, start: { ...start, cwd: { mode: "per-run", runKey: "../etc" } } };
    expect(() => parseServerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });
});

describe("runner to server", () => {
  test.each(runnerMessages.map((m, i) => [m.type === "event" ? `event ${m.event.type}` : `${m.type} ${i}`, m] as const))("%s round-trips", (_type, msg) => {
    expect(parseRunnerMessage(JSON.stringify(msg))).toEqual(msg);
  });

  test("unknown type throws ProtocolError", () => {
    expect(() => parseRunnerMessage(JSON.stringify({ type: "goodbye" }))).toThrow(ProtocolError);
  });

  test("unknown event type throws ProtocolError", () => {
    const msg = { type: "event", seq: 1, sessionId: "ses_1", event: { type: "telepathy" } };
    expect(() => parseRunnerMessage(JSON.stringify(msg))).toThrow(ProtocolError);
  });
});

describe("bounds", () => {
  test("a choice question at its longest can be answered: answers are keyed by question text", () => {
    const question = "q".repeat(4000);
    const raw = JSON.stringify({
      type: "session.answer",
      sessionId: "ses_1",
      n: 1,
      questionId: "qst_1",
      answer: { kind: "choice", answers: { [question]: "Yes" } },
    });
    expect(parseServerMessage(raw)).toMatchObject({ type: "session.answer" });
  });

  test("a 1 MB hello with 500,000 sessions is refused at once", () => {
    const raw = JSON.stringify({
      type: "hello",
      runnerVersion: "0.1.0",
      clis: {},
      tools: [],
      lastSeq: 0,
      sessions: Array.from({ length: 500_000 }, (_, i) => i % 10),
    });
    const heap = process.memoryUsage().heapUsed;
    // One issue, not one per item: the length is checked before the (all invalid) items.
    const refusal = refusalOf(raw);
    expect(refusal.match(/✖/g)).toHaveLength(1);
    expect(refusal).toContain("→ at sessions");
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(64 * 1024 * 1024);
  });

  test("a record with too many entries is refused before its entries are parsed", () => {
    const values = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, i]));
    const raw = JSON.stringify({ type: "event", seq: 1, sessionId: "s", event: { type: "outputs-accepted", values } });
    // One issue, not one per entry: every value is a number where text is expected.
    const refusal = refusalOf(raw);
    expect(refusal.match(/✖/g)).toHaveLength(1);
    expect(refusal).toContain("at most 100 entries");
  });

  test("every string, array, record and free-form value in the protocol has a maximum", () => {
    const unbounded: string[] = [];
    const walk = (schema: z.ZodType, path: string): void => {
      if (bounded.has(schema)) {
        const def = schema._zod.def as { type: string; out?: z.ZodType };
        if (def.type === "pipe") {
          const record = (def.out as unknown as { _zod: { def: { keyType: z.ZodType; valueType: z.ZodType } } })._zod.def;
          walk(record.keyType, `${path}.<key>`);
          walk(record.valueType, `${path}.*`);
        }
        return;
      }
      const def = schema._zod.def as Record<string, unknown> & { type: string; checks?: { _zod: { def: { check: string } } }[] };
      const hasMax = (def.checks ?? []).some((c) => c._zod.def.check === "max_length");
      switch (def.type) {
        case "string": {
          if (!hasMax) unbounded.push(path);
          // Postgres text and JSONB can't hold U+0000 or a lone surrogate: every protocol string must refuse both.
          const sample = [
            "a",
            `sha256:${"0".repeat(64)}`,
            "/a",
            "https://a",
            "https://github.com/a/b",
            "a.md",
            "workspace",
            "eA==",
            ".dispand/attachments/a/file",
            "a".repeat(16),
            "a".repeat(40),
          ].find((candidate) => schema.safeParse(candidate).success);
          if (sample === undefined) unbounded.push(`${path} (no valid sample)`);
          else if (schema.safeParse(`${sample}\u0000`).success) unbounded.push(`${path} (accepts NUL)`);
          else if (schema.safeParse(`${sample}\ud800`).success) unbounded.push(`${path} (accepts a lone surrogate)`);
          return;
        }
        case "array":
          if (!hasMax) unbounded.push(path);
          return walk(def.element as z.ZodType, `${path}[]`);
        case "object":
          for (const [key, value] of Object.entries(def.shape as Record<string, z.ZodType>)) walk(value, `${path}.${key}`);
          return;
        case "union":
          (def.options as z.ZodType[]).forEach((option, i) => walk(option, `${path}|${i}`));
          return;
        case "optional":
        case "nullable":
          return walk(def.innerType as z.ZodType, path);
        case "literal":
        case "enum":
        case "boolean":
        case "number":
          return;
        default:
          unbounded.push(`${path} (${def.type})`);
      }
    };
    walk(ServerToRunner, "ServerToRunner");
    walk(RunnerToServer, "RunnerToServer");
    expect(unbounded).toEqual([]);
  });
});

test("the messages' schemas hash to PROTOCOL_DIGEST", () => {
  // Zod's JSON Schema of both unions, as input (which tells strict objects from stripping ones) and
  // as output (which keeps a record's key and value schemas), plus what JSON Schema can't hold:
  // each record's and free-form value's bound (`bounded`), each refinement by its message, regex
  // flags, how many checks rewrite the value (`trim()`), coercion and preprocessing. Still unseen:
  // the code inside a refinement, rewrite or preprocess, `url()`'s protocol and hostname options,
  // and whether an object in a record's values is strict. A Zod upgrade can change the digest with
  // no schema change.
  const toJsonSchema = (schema: z.ZodType, io: "input" | "output") =>
    z.toJSONSchema(schema, {
      io,
      metadata: bounded,
      override: ({ zodSchema, jsonSchema }) => {
        const def = zodSchema._zod.def as {
          type: string;
          checks?: { _zod: { def: { check: string; error?: () => string; pattern?: RegExp } } }[];
          coerce?: boolean;
          in?: { _zod: { def: { type: string } } };
        };
        const checks = def.checks ?? [];
        const refinements = checks.filter((c) => c._zod.def.check === "custom").map((c) => String(c._zod.def.error?.() ?? ""));
        if (refinements.length) jsonSchema["x-refinements"] = refinements;
        const flags = checks.map((c) => c._zod.def.pattern?.flags ?? "").filter(Boolean);
        if (flags.length) jsonSchema["x-flags"] = flags;
        const rewrites = checks.filter((c) => c._zod.def.check === "overwrite").length;
        if (rewrites) jsonSchema["x-rewrites"] = rewrites;
        if (def.coerce) jsonSchema["x-coerce"] = true;
        if (def.type === "pipe" && def.in?._zod.def.type === "transform") jsonSchema["x-preprocess"] = true;
      },
    });
  const schemas = (["input", "output"] as const).flatMap((io) => [ServerToRunner, RunnerToServer].map((schema) => toJsonSchema(schema, io)));
  const text = JSON.stringify(schemas);
  // Each addition must still add something: one a Zod upgrade silenced would be re-pinned, and the
  // test would stay blind to it. No message has a regex flag, rewrite, coercion or preprocess yet,
  // so a probe stands in for those.
  const silenced = "the digest no longer sees this, perhaps after a Zod upgrade: fix the conversion or this check before setting PROTOCOL_DIGEST";
  expect(text, silenced).toContain('"x-refinements":["not storable (NUL or a lone surrogate)"]');
  expect(text, silenced).toContain(`"max":${PERMISSION_INPUT}`);
  expect(JSON.stringify(schemas.slice(0, 2)), silenced).not.toBe(JSON.stringify(schemas.slice(2)));
  const probe = z.object({ a: z.string().trim().regex(/a/i), b: z.coerce.number(), c: z.preprocess((v) => v, z.string()) });
  expect(toJsonSchema(probe, "input").properties, silenced).toMatchObject({
    a: { "x-flags": ["i"], "x-rewrites": 1 },
    b: { "x-coerce": true },
    c: { "x-preprocess": true },
  });
  const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  expect(
    digest,
    `The runner protocol's schemas, or Zod's JSON Schema of them, changed. Unless this change already bumps PROTOCOL_VERSION (now ${PROTOCOL_VERSION}), bump it; and if a runner at the version before can't parse or honor what either side now sends, raise OLDEST_PROTOCOL_VERSION (now ${OLDEST_PROTOCOL_VERSION}) to the new version too, or the hub keeps taking runners that drop those messages. Then set PROTOCOL_DIGEST in messages.ts to "${digest}"`,
  ).toBe(PROTOCOL_DIGEST);
});

test("seq is any safe integer: it can't run out", () => {
  const event = (seq: number) => JSON.stringify({ type: "event", seq, sessionId: "s", event: { type: "turn-end" } });
  expect(parseRunnerMessage(event(2_147_483_648))).toMatchObject({ seq: 2_147_483_648 });
  expect(parseRunnerMessage(event(Number.MAX_SAFE_INTEGER))).toMatchObject({ seq: Number.MAX_SAFE_INTEGER });
  expect(parseServerMessage(JSON.stringify({ type: "ack", seq: 2_147_483_648 }))).toEqual({ type: "ack", seq: 2_147_483_648 });
  expect(() => parseRunnerMessage(event(Number.MAX_SAFE_INTEGER + 1))).toThrow(ProtocolError);
  expect(() => parseRunnerMessage(event(0))).toThrow(ProtocolError);
});

test("strings storage can't hold (NUL, lone surrogates) are refused anywhere in a message", () => {
  const event = (e: unknown) => JSON.stringify({ type: "event", seq: 1, sessionId: "s", event: e });
  expect(() => parseRunnerMessage(event({ type: "text", delta: "a\u0000b" }))).toThrow(ProtocolError);
  expect(() => parseRunnerMessage(event({ type: "outputs-accepted", values: { "k\u0000": "v" } }))).toThrow(ProtocolError);
  const permission = (input: unknown) =>
    event({ type: "question", questionId: "q", payload: { kind: "permission", toolName: "Bash", input, canAlwaysAllow: false } });
  expect(() => parseRunnerMessage(permission({ command: "ls\u0000" }))).toThrow(ProtocolError);
  expect(() => parseRunnerMessage(permission({ ["k\u0000"]: [1] }))).toThrow(ProtocolError);
  // Lone surrogates aren't valid UTF-8 either.
  expect(() => parseRunnerMessage(event({ type: "text", delta: "a\ud800b" }))).toThrow(ProtocolError);
  expect(() => parseRunnerMessage(event({ type: "outputs-accepted", values: { "k\udc00": "v" } }))).toThrow(ProtocolError);
  expect(() => parseRunnerMessage(permission({ command: ["\ud83d"] }))).toThrow(ProtocolError);
  expect(parseRunnerMessage(event({ type: "text", delta: "a pair: \ud83d\ude00" }))).toMatchObject({ type: "event" });
  // A literal backslash-u0000 is ordinary text.
  expect(parseRunnerMessage(permission({ command: "echo \\u0000" }))).toMatchObject({ type: "event" });
});

describe("output names", () => {
  test.each(["summary", "_x", "a1_b2", "A".repeat(64)])("%s is accepted", (name) => {
    expect(OutputField.safeParse({ name, type: "string" }).success).toBe(true);
  });
  test.each(["", "1st", "has space", "dash-ed", "a.b", "A".repeat(65), "__proto__", "constructor", "prototype", "é"])("%s is refused", (name) => {
    expect(OutputField.safeParse({ name, type: "string" }).success).toBe(false);
  });
});

test("a start's Job token is a short token, never a URL or a header", () => {
  const withToken = (jobToken: unknown) => () => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, jobToken } }));
  expect(withToken("dj_abc-DEF_123")).not.toThrow();
  for (const bad of ["", "has space", "https://evil.test/mcp/job", "a\nb", "x".repeat(201), 3, { token: "x" }]) expect(withToken(bad)).toThrow(ProtocolError);
  // A server name can't hold `__`: `mcp__job__x__tool` would read as the Job server's tool `x__tool`.
  // Nor start or end with `_`: `job_` would give `mcp__job___tool`.
  for (const name of ["job__external", "a__b", "__job", "job__", "job_", "_job", "_", "a_"]) {
    expect(() =>
      parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, mcpServers: [{ name, type: "runner", tool: "fetch" }] } })),
    ).toThrow(ProtocolError);
  }
  for (const name of ["github", "my_server", "a-b_c", "jobs", "job-2"]) {
    expect(() =>
      parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, mcpServers: [{ name, type: "runner", tool: "fetch" }] } })),
    ).not.toThrow();
  }
  // Nor the name of the Job's tools server.
  expect(() =>
    parseServerMessage(
      JSON.stringify({ type: "session.start", n: 1, start: { ...start, mcpServers: [{ name: "job_tools", type: "runner", tool: "fetch" }] } }),
    ),
  ).toThrow(ProtocolError);
  // The Job server's name is the runner's to give.
  expect(() =>
    parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, mcpServers: [{ name: "job", type: "runner", tool: "fetch" }] } })),
  ).toThrow(ProtocolError);
});

test("a start's unasked names are exposed tool names only: nothing in them can name another server's tool", () => {
  const withUnasked = (unasked: unknown) => () =>
    parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, jobToken: "dj_abc", unasked } }));
  expect(withUnasked(["github_list_issues_0123456789abcdef", "a"])).not.toThrow();
  expect(withUnasked(Array.from({ length: 500 }, (_, i) => `n${i}`))).not.toThrow();
  for (const bad of [["a__b"], ["Bash"], ["x".repeat(49)], [""], ["a b"], ["a/b"], [3], "a", Array.from({ length: 501 }, (_, i) => `n${i}`)]) {
    expect(withUnasked(bad)).toThrow(ProtocolError);
  }
});

test("a start's memory files are a scope's index or entry paths a CLI never loads as instructions", () => {
  const withMemory = (memory: unknown) => () => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, memory } }));
  const file = (scope: string, path: string) => [{ scope, path, text: "x" }];
  for (const scope of ["workspace", "agent", "tables/tbl_01J"]) expect(withMemory(file(scope, "MEMORY.md"))).not.toThrow();
  const longest = `${"a/".repeat(10).slice(0, 18)}${"b".repeat(99)}.md`;
  expect(longest).toHaveLength(120);
  expect(withMemory(file("tables/tbl_01J", longest))).not.toThrow();
  expect(withMemory(file("agent", "notes/supplier.md"))).not.toThrow();
  for (const path of [
    "CLAUDE.md",
    "notes/claude.md",
    "x/AGENTS.override.md",
    ".claude/x.md",
    "../x.md",
    "/x.md",
    "a//b.md",
    "a\\b.md",
    "x.txt",
    `${"c".repeat(118)}.md`,
  ]) {
    expect(withMemory(file("agent", path)), path).toThrow(ProtocolError);
  }
  for (const scope of ["tables", "tables/", "tables/../x", "tables/a/b", "other", "../workspace", "/workspace"])
    expect(withMemory(file(scope, "MEMORY.md")), scope).toThrow(ProtocolError);
  expect(withMemory(Array.from({ length: 10_001 }, () => file("agent", "MEMORY.md")[0]))).toThrow(ProtocolError);
});

test("a start carries a chat message's files as a send does: attachment paths only, at most 20", () => {
  const withFiles = (files: unknown) => () => parseServerMessage(JSON.stringify({ type: "session.start", n: 1, start: { ...start, files } }));
  const file = (i: number) => ({ attachmentId: `att_${i}`, path: `.dispand/attachments/att_${i}/file.png` });
  expect(withFiles([file(1)])()).toMatchObject({ start: { files: [file(1)] } });
  expect(withFiles(Array.from({ length: 20 }, (_, i) => file(i)))).not.toThrow();
  for (const bad of [
    [{ attachmentId: "att_1", path: ".claude/settings.json" }],
    [{ attachmentId: "../x", path: file(1).path }],
    Array.from({ length: 21 }, (_, i) => file(i)),
  ])
    expect(withFiles(bad)).toThrow(ProtocolError);
});

test("permission updates carry bounded server-local action names", () => {
  const update = { type: "session.permissions", sessionId: "session_1", servers: [{ name: "mail", unasked: ["draft_email"] }] };
  expect(parseServerMessage(JSON.stringify(update))).toEqual(update);
  for (const servers of [
    [{ name: "mcp__other", unasked: ["draft_email"] }],
    [{ name: "mail", unasked: ["a".repeat(201)] }],
    [{ name: "mail", unasked: Array.from({ length: 501 }, () => "draft_email") }],
  ])
    expect(() => parseServerMessage(JSON.stringify({ ...update, servers }))).toThrow(ProtocolError);
});

test("denials carry full action names in starts and permission updates", () => {
  const denied = ["send.email", "a".repeat(200)];
  const ref = { name: "mail", type: "runner", tool: "gmail", denied };
  const message = { type: "session.start", n: 1, start: { ...start, mcpServers: [ref] } };
  expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
  const update = { type: "session.permissions", sessionId: "session_1", servers: [{ name: "mail", unasked: [], denied }] };
  expect(parseServerMessage(JSON.stringify(update))).toEqual(update);
  for (const invalid of [["a".repeat(201)], Array.from({ length: 501 }, () => "send")]) {
    expect(() => parseServerMessage(JSON.stringify({ ...message, start: { ...start, mcpServers: [{ ...ref, denied: invalid }] } }))).toThrow(ProtocolError);
    expect(() => parseServerMessage(JSON.stringify({ ...update, servers: [{ ...update.servers[0], denied: invalid }] }))).toThrow(ProtocolError);
  }
});

test("remembered permission answers carry only supported scopes and other answer kinds cannot remember", () => {
  const message = { type: "session.answer", sessionId: "session_1", n: 1, questionId: "q_1" };
  for (const remember of ["run", "always"])
    for (const decision of ["allow", "deny"]) {
      const answer = { kind: "permission", decision, remember };
      expect(parseServerMessage(JSON.stringify({ ...message, answer }))).toEqual({ ...message, answer });
    }
  for (const remember of ["workspace", "", true, []])
    expect(() => parseServerMessage(JSON.stringify({ ...message, answer: { kind: "permission", decision: "allow", remember } }))).toThrow(ProtocolError);
  for (const answer of [
    { kind: "choice", answers: {} },
    { kind: "confirm-outputs", confirmed: true },
    { kind: "consult", outcome: "answered", text: "Done" },
  ])
    expect(() => parseServerMessage(JSON.stringify({ ...message, answer: { ...answer, remember: "run" } }))).toThrow(ProtocolError);
});

test("a plugin server carries a sha256 digest and only the standard's entry fields", () => {
  const discover = (tool: unknown) => JSON.stringify({ type: "tool.discover", requestId: "r", tool });
  expect(parseServerMessage(discover(pluginServer))).toMatchObject({ tool: pluginServer });
  for (const bad of [
    { ...pluginServer, digest: "sha256:abc" },
    { ...pluginServer, entry: { ...pluginServer.entry, shell: true } },
    { ...pluginServer, tool: "../x" },
    { ...pluginServer, plugin: "notes$(id)" },
    { ...pluginServer, plugin: "notes; id" },
  ]) {
    expect(() => parseServerMessage(discover(bad))).toThrow(ProtocolError);
  }
});

test("an action counts as read-only only when its server marks it so and not open-world; a missing hint counts as closed", () => {
  expect(marksReadOnly({ readOnlyHint: true })).toBe(true);
  expect(marksReadOnly({ readOnlyHint: true, openWorldHint: false })).toBe(true);
  expect(marksReadOnly({ readOnlyHint: true, openWorldHint: true })).toBe(false);
  expect(marksReadOnly({ readOnlyHint: false })).toBe(false);
  expect(marksReadOnly({})).toBe(false);
  expect(marksReadOnly(undefined)).toBe(false);
});

test("a file to hand over is named by a plain path inside the run folder, never in the runner's own .dispand nor a CLI's config", () => {
  for (const path of ["report.pdf", "out/q4/report.pdf", ".hidden/notes.md", "dispand/x"]) expect(RunFilePath.safeParse(path).success).toBe(true);
  for (const path of [
    "",
    "/etc/passwd",
    "../up.txt",
    "out/../../up",
    "./x",
    "out//x",
    "out/",
    "a\\b",
    "a\0b",
    ".dispand/attachments/att_1/file.pdf",
    ".DISPAND/x",
    ".claude/settings.json",
    "sub/.Claude/settings.local.json",
    ".codex/config.toml",
    ".mcp.json",
    "pkg/.MCP.json",
    "x".repeat(1025),
  ])
    expect(RunFilePath.safeParse(path).success, path).toBe(false);
  expect(RunFilePath.safeParse("/out/report.pdf").error?.issues[0]?.message).toMatch(/^Give a path relative to your working folder/);
});
