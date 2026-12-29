import { HarnessEvent, MAX_TOOL_ARG, MAX_USAGE_CALLS, type QuestionPayload, TEXT } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { fitsWhole, FRAME_BUDGET, protocolEvents, protocolString } from "./sanitize.ts";

test("native rule metadata is preserved whole or the permission question is refused", () => {
  const event: HarnessEvent = {
    type: "question",
    questionId: "q",
    payload: { kind: "permission", toolName: "Bash", input: { command: "npm test" }, canAlwaysAllow: false, remembers: "Bash(npm test:*)" },
  };
  expect(fitsWhole(event)).toBe(true);
  expect(protocolEvents(event)).toEqual([event]);
  if (event.payload.kind !== "permission") throw new Error("permission fixture");
  for (const remembers of ["x".repeat(1001), "Bash\u0000", "Bash\ud800"]) {
    const invalid = { ...event, payload: { ...event.payload, remembers } };
    expect(fitsWhole(invalid)).toBe(false);
    expect(protocolEvents(invalid)).toEqual([{ type: "error", message: "a permission prompt too large to show for approval was dropped" }]);
  }
});

// Lone surrogates, NUL, and lengths past every maximum: what a CLI could hand the runner.
const bad = (n: number) => `\u0000\ud800${"é".repeat(n)}\udc00`;
const huge = bad(300_000);

const choice: QuestionPayload = {
  kind: "choice",
  questions: Array.from({ length: 30 }, () => ({
    question: bad(5000),
    header: bad(5000),
    options: Array.from({ length: 60 }, () => ({ label: bad(5000), description: bad(5000) })),
    multiSelect: false,
  })),
};

// One pathological instance of every event type: adding a type to the protocol fails here until it is covered.
const cases: Record<HarnessEvent["type"], unknown> = {
  "cli-session": { type: "cli-session", cliSessionId: bad(300) },
  text: { type: "text", delta: huge },
  tool: { type: "tool", name: bad(300), status: "started", args: Array.from({ length: 45 }, () => ({ name: bad(300), value: huge })) },
  question: { type: "question", questionId: bad(300), payload: choice },
  "turn-start": { type: "turn-start", turnId: "turn_1", interruptible: true },
  "turn-end": { type: "turn-end", turnId: "turn_1", held: true },
  usage: {
    type: "usage",
    login: "plan",
    estimated: true,
    models: Array.from({ length: 45 }, (_, i) => ({
      model: i === 0 ? "" : i === 1 ? "<synthetic>" : `${bad(300)} words`,
      input: -5,
      cacheRead: Number.NaN,
      cacheWrite: 3,
      cacheWrite1h: 1e15,
      output: 2.5,
    })),
  },
  "interrupt-result": { type: "interrupt-result", turnId: "turn_1", requestId: "req_1", outcome: "requested" },
  "steer-result": { type: "steer-result", turnId: bad(300), requestId: bad(300), outcome: "steered" },
  "session-ended": { type: "session-ended" },
  received: { type: "received", n: 7 },
  answered: { type: "answered", n: [3, 4] },
  "outputs-accepted": { type: "outputs-accepted", values: { summary: huge } },
  result: { type: "result", text: huge },
  error: { type: "error", message: huge },
  helper: {
    type: "helper",
    helperId: bad(300),
    parentId: bad(300),
    status: "running",
    description: huge,
    prompt: huge,
    toolCalls: 1e15,
    durationMs: -3,
    usage: Array.from({ length: 9 }, () => ({ model: bad(300), input: -1, cacheRead: Number.NaN, cacheWrite: 2, cacheWrite1h: 5, output: 1.5 })),
  },
  "helper-text": { type: "helper-text", helperId: bad(300), text: huge },
};
const more: [string, unknown][] = [
  [
    "permission with a huge input",
    { type: "question", questionId: "q", payload: { kind: "permission", toolName: bad(300), input: { content: huge }, canAlwaysAllow: true } },
  ],
  [
    "permission with 150,000 newlines (escaped twice in a preview)",
    { type: "question", questionId: "q", payload: { kind: "permission", toolName: "Write", input: { content: "\n".repeat(150_000) }, canAlwaysAllow: true } },
  ],
  [
    "permission with an unstorable key",
    { type: "question", questionId: "q", payload: { kind: "permission", toolName: "Bash", input: { [bad(3)]: [bad(3)] }, canAlwaysAllow: false } },
  ],
  ["confirm-outputs", { type: "question", questionId: "q", payload: { kind: "confirm-outputs", values: { a: bad(10), [bad(3)]: "x" } } }],
];

test.each([...Object.entries(cases), ...more])("%s comes out as events the protocol accepts, each within a frame", (_name, event) => {
  const out = protocolEvents(event as HarnessEvent);
  expect(out.length).toBeGreaterThan(0);
  for (const e of out) {
    expect(HarnessEvent.safeParse(e).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThanOrEqual(FRAME_BUDGET);
  }
});

test("a call's arguments keep their order, a value past its maximum or the frame cut and marked", () => {
  const args = [
    { name: "command", value: "pnpm test" },
    { name: "content", value: "é".repeat(MAX_TOOL_ARG + 1) },
  ];
  expect(protocolEvents({ type: "tool", name: "Bash", status: "started", args: args.slice(0, 1) })).toEqual([
    { type: "tool", name: "Bash", status: "started", args: args.slice(0, 1) },
  ]);
  expect(protocolEvents({ type: "tool", name: "Write", status: "started", args })).toEqual([
    { type: "tool", name: "Write", status: "started", args: [args[0], { name: "content", value: "é".repeat(MAX_TOOL_ARG), cut: true }] },
  ]);
  // Thirty values each at their maximum, six JSON bytes a character, don't fit one frame: each keeps less, marked.
  const [wide] = protocolEvents({
    type: "tool",
    name: "Write",
    status: "started",
    args: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, value: "\u0001".repeat(MAX_TOOL_ARG) })),
  });
  expect(wide!.type === "tool" && wide.args!.every((a) => a.cut && a.value.length < MAX_TOOL_ARG)).toBe(true);
  // An empty list is no list.
  expect(protocolEvents({ type: "tool", name: "Bash", status: "started", args: [] })).toEqual([{ type: "tool", name: "Bash", status: "started" }]);
});

test("long text is split, not cut: the deltas add up to the sanitized text", () => {
  const delta = `${"ab".repeat(150_000)}😀${"€".repeat(100_000)}`;
  const out = protocolEvents({ type: "text", delta });
  expect(out.length).toBeGreaterThan(1);
  expect(out.map((e) => (e.type === "text" ? e.delta : "")).join("")).toBe(delta);
});

test("a new message's long text is split with only its first piece starting the message", () => {
  const out = protocolEvents({ type: "text", delta: "ab".repeat(150_000), newMessage: true });
  expect(out.length).toBeGreaterThan(1);
  expect(out.map((e) => e.type === "text" && e.newMessage === true)).toEqual(out.map((_, i) => i === 0));
  expect(protocolEvents({ type: "text", delta: "short", newMessage: true })).toEqual([{ type: "text", delta: "short", newMessage: true }]);
});

test("a result past its bound, or its frame's, ends with [truncated]; one at its bound is whole", () => {
  const whole: HarnessEvent = { type: "result", text: "a".repeat(TEXT) };
  expect(protocolEvents(whole)).toEqual([whole]);
  const mark = "\n[truncated]";
  expect(protocolEvents({ type: "result", text: `${"a".repeat(TEXT)}THE END` })).toEqual([{ type: "result", text: "a".repeat(TEXT - mark.length) + mark }]);
  // Within its characters, past a frame at six JSON bytes each.
  const [wide] = protocolEvents({ type: "result", text: "\u0001".repeat(TEXT) });
  expect(wide!.type === "result" && wide.text.endsWith(mark)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(wide))).toBeLessThanOrEqual(FRAME_BUDGET);
});

test("well-formed strings within bounds pass unchanged", () => {
  const event: HarnessEvent = { type: "result", text: "Hello 👋, ça va ?" };
  expect(protocolEvents(event)).toEqual([event]);
  expect(protocolString("2.1.311", 200)).toBe("2.1.311");
});

test("a cut never leaves half a surrogate pair", () => {
  expect(protocolString("a😀", 2)).toBe("a�");
});

test("a permission question is never sent with a cut input: one too large becomes an error", () => {
  for (const content of ["é".repeat(300_000), "\n".repeat(150_000)]) {
    const out = protocolEvents({
      type: "question",
      questionId: "q",
      payload: { kind: "permission", toolName: "Write", input: { content }, canAlwaysAllow: true },
    });
    expect(out).toEqual([{ type: "error", message: expect.stringContaining("too large to show") }]);
  }
});

test("a usage report within bounds passes unchanged, and a held turn's end keeps its mark", () => {
  const usage: HarnessEvent = {
    type: "usage",
    login: "key",
    models: [{ model: "claude-sonnet-5-5[1m]", input: 2, cacheRead: 20_331, cacheWrite: 362, cacheWrite1h: 362, output: 173, calls: 3 }],
  };
  expect(protocolEvents(usage)).toEqual([usage]);
  expect(protocolEvents({ type: "turn-end", held: true })).toEqual([{ type: "turn-end", held: true }]);
});

test("a usage report's counts are made whole, bounded and consistent, and no model is dropped", () => {
  const model = { input: 1.6, cacheRead: -1, cacheWrite: 10, cacheWrite1h: 40, output: Number.POSITIVE_INFINITY, calls: MAX_USAGE_CALLS + 1 };
  const out = protocolEvents({ type: "usage", login: "plan", models: Array.from({ length: 41 }, (_, i) => ({ ...model, model: `m-${i}` })) });
  expect(out).toHaveLength(3);
  const models = out.flatMap((e) => (e.type === "usage" ? e.models : []));
  expect(models.map((m) => m.model)).toEqual(Array.from({ length: 41 }, (_, i) => `m-${i}`));
  expect(models[0]).toEqual({ model: "m-0", input: 2, cacheRead: 0, cacheWrite: 40, cacheWrite1h: 40, output: 0, calls: MAX_USAGE_CALLS });
  const [named] = protocolEvents({ type: "usage", login: "key", models: [{ ...model, model: "<synthetic> model" }] });
  expect(protocolEvents({ type: "usage", login: "key", models: [] })).toEqual([]);
  expect(named?.type === "usage" && named.models[0]?.model).toBe("model_synthetic__model");
});

test("an error keeps its failure kind", () => {
  const event: HarnessEvent = { type: "error", kind: "cannot-resume", message: "no transcript" };
  expect(protocolEvents(event)).toEqual([event]);
});
