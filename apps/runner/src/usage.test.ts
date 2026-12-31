import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { HarnessEvent } from "@dispand/runner-protocol";
import { expect, test, vi } from "vitest";
import { cutTurn, mainCall, resultWith, resumedTurn, subagentCall, subagentTurn, threeCalls } from "./fixtures/claude-usage.ts";
import { claudeUsage, codexUsage, usageStore } from "./usage.ts";

type Usage = Extract<HarnessEvent, { type: "usage" }>;

/** Feeds Claude Code's frames to its meter the way the session reads them. */
function playClaude(meter: ReturnType<typeof claudeUsage>, frames: SDKMessage[]) {
  for (const msg of frames) {
    if (msg.type === "stream_event" && msg.parent_tool_use_id === null) {
      const e = msg.event;
      if (e.type === "message_start") meter.started(e.message.id, e.message.model, e.message.usage);
      else if (e.type === "message_delta") meter.ended(e.usage.output_tokens);
    } else if (msg.type === "assistant" && msg.parent_tool_use_id !== null) meter.subagent(msg.message.id, msg.message.model);
    else if (msg.type === "stream_event" && msg.event.type === "message_start") meter.subagent(msg.event.message.id, msg.event.message.model);
    else if (msg.type === "result") meter.result(msg.modelUsage);
  }
}

/** What reports add up to, per model and kind. */
function summed(reports: Usage[]) {
  const sums: Record<string, Record<string, number>> = {};
  for (const r of reports)
    for (const m of r.models) {
      const s = (sums[m.model] ??= { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 });
      for (const k of ["input", "cacheRead", "cacheWrite", "cacheWrite1h", "output"] as const) s[k]! += m[k];
    }
  return sums;
}

test("claude › a turn with 3 main calls sends 3 reports, repeated frames count once, and a subagent's and the title's calls arrive as the result's residual", () => {
  const reports: Usage[] = [];
  playClaude(
    claudeUsage(
      (e) => reports.push(e),
      () => "plan",
    ),
    threeCalls,
  );
  expect(reports).toHaveLength(4);
  for (const r of reports) expect(HarnessEvent.safeParse(r).success).toBe(true);
  expect(reports[0]).toEqual({
    type: "usage",
    login: "plan",
    models: [{ model: "claude-sonnet-5-5", input: 2, cacheRead: 13_386, cacheWrite: 7000, cacheWrite1h: 7000, output: 146 }],
  });
  // The residual: the subagent's calls (5-minute writes) and the title's Haiku call.
  expect(reports[3]!.models).toEqual([
    { model: "claude-haiku-5-5", input: 1250, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 186 },
    { model: "claude-sonnet-5-5", input: 2, cacheRead: 0, cacheWrite: 12_854, cacheWrite1h: 0, output: 4 },
  ]);
  // Every report adds up to the CLI's own totals, exactly.
  expect(summed(reports)).toEqual({
    "claude-sonnet-5-5": { input: 8, cacheRead: 56_362, cacheWrite: 22_139, cacheWrite1h: 9285, output: 227 },
    "claude-haiku-5-5": { input: 1250, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 186 },
  });
});

test("claude › the result's residual says how many calls it sums: the subagent's calls it saw a frame of, each once, and a cut call (#785)", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  // A subagent's call may send a frame per content block, and a message_start: one call.
  const first = subagentTurn[4]!;
  const second = subagentTurn[5] as Extract<SDKMessage, { type: "assistant" }>;
  const started = { type: "stream_event", parent_tool_use_id: "toolu_task", event: { type: "message_start", message: second.message } } as SDKMessage;
  playClaude(meter, [...subagentTurn.slice(0, -1), first, started, subagentTurn.at(-1)!]);
  expect(reports).toHaveLength(3);
  for (const r of reports) expect(HarnessEvent.safeParse(r).success).toBe(true);
  // The main calls, on their own: one call each.
  expect(reports.slice(0, 2).map((r) => r.models[0]!.calls)).toEqual([undefined, undefined]);
  // The subagent's 8 calls and the title: 7 seen, so each is judged on 241,250 / 7 prompt tokens, not on all of them.
  expect(reports[2]!.models).toEqual([{ model: "claude-haiku-5-5", input: 1266, cacheRead: 239_984, cacheWrite: 0, cacheWrite1h: 0, output: 340, calls: 7 }]);

  // The next turn counts only its own: a subagent's call and a main call cut before its end, on Sonnet; Haiku has nothing new.
  const cut = mainCall("msg_h", { input: 2, read: 4000, write1h: 0 }, 1).slice(0, 2);
  playClaude(meter, [
    subagentCall("msg_s9", { input: 2, read: 1000, write1h: 0 }),
    ...cut,
    resultWith({
      "claude-haiku-5-5": { input: 1270, output: 393, read: 277_984, write: 0, write1h: 0 },
      "claude-sonnet-5-5": { input: 4, output: 30, read: 5000, write: 0, write1h: 0 },
    }),
  ]);
  expect(reports.at(-1)!.models.map((m) => [m.model, m.calls])).toEqual([["claude-sonnet-5-5", 2]]);
});

test("claude › a cut call's usage arrives with the error result, and a resumed session doesn't count its saved totals twice", () => {
  const first: Usage[] = [];
  const cut = claudeUsage(
    (e) => first.push(e),
    () => "plan",
  );
  playClaude(cut, cutTurn);
  // The cut call's delta said 1 token out: the error result's 173 brings the rest.
  expect(summed(first)["claude-sonnet-5-5"]).toEqual({ input: 2, cacheRead: 20_331, cacheWrite: 0, cacheWrite1h: 0, output: 173 });

  const resumed: Usage[] = [];
  playClaude(
    claudeUsage(
      (e) => resumed.push(e),
      () => "plan",
      cut.totals(),
    ),
    resumedTurn,
  );
  // Only the resumed turn's own call: its result's totals also hold the first process's.
  expect(summed(resumed)).toEqual({ "claude-sonnet-5-5": { input: 4, cacheRead: 20_331, cacheWrite: 362, cacheWrite1h: 362, output: 3 } });

  const fresh: Usage[] = [];
  playClaude(
    claudeUsage(
      (e) => fresh.push(e),
      () => "plan",
    ),
    resumedTurn,
  );
  // Without what was reported, the saved totals would count twice.
  expect(summed(fresh)["claude-haiku-5-5"]?.input).toBe(1195);
});

test("claude › a frame of the CLI's own (<synthetic>) and a call reported twice count nothing", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.started("msg_s", "<synthetic>", { input_tokens: 5 });
  meter.ended(5);
  meter.started("msg_1", "claude-sonnet-5-5", { input_tokens: 5 });
  meter.ended(7);
  meter.started("msg_1", "claude-sonnet-5-5", { input_tokens: 5 });
  meter.ended(7);
  meter.result({ "<synthetic>": { inputTokens: 9, outputTokens: 9, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } });
  expect(reports).toEqual([
    { type: "usage", login: "key", models: [{ model: "claude-sonnet-5-5", input: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 7 }] },
  ]);
});

test("claude › a CLI whose totals don't split cache writes by lifetime has its reported 1-hour writes counted once", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "plan",
  );
  meter.started("msg_1", "claude-sonnet-5-5", { input_tokens: 2, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } });
  meter.ended(4);
  meter.result({ "claude-sonnet-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 130 } });
  expect(summed(reports)["claude-sonnet-5-5"]).toEqual({ input: 2, cacheRead: 0, cacheWrite: 130, cacheWrite1h: 100, output: 4 });
});

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 0,
});

test("codex › updates become per-thread deltas of total, a subagent thread's under its own model, and cached tokens are never counted as input", () => {
  const reports: Usage[] = [];
  const meter = codexUsage(
    (e) => reports.push(e),
    () => "plan",
  );
  meter.opened("thr_main", "gpt-6-luna", true);
  meter.started("thr_main", "turn_1");
  meter.updated("thr_main", "turn_1", breakdown(20_443, 7040, 45), breakdown(20_443, 7040, 45));
  meter.subagent("thr_sub", "gpt-6-mini", true);
  meter.updated("thr_sub", "turn_s", breakdown(21_890, 20_352, 27), breakdown(21_890, 20_352, 27));
  meter.updated("thr_sub", "turn_s", breakdown(43_832, 42_112, 32), breakdown(21_942, 21_760, 5));
  meter.updated("thr_main", "turn_1", breakdown(40_953, 27_264, 67), breakdown(20_510, 20_224, 22));
  expect(reports.map((r) => r.models)).toEqual([
    [{ model: "gpt-6-luna", input: 13_403, cacheRead: 7040, cacheWrite: 0, cacheWrite1h: 0, output: 45 }],
    [{ model: "gpt-6-mini", input: 1538, cacheRead: 20_352, cacheWrite: 0, cacheWrite1h: 0, output: 27 }],
    [{ model: "gpt-6-mini", input: 182, cacheRead: 21_760, cacheWrite: 0, cacheWrite1h: 0, output: 5 }],
    [{ model: "gpt-6-luna", input: 286, cacheRead: 20_224, cacheWrite: 0, cacheWrite1h: 0, output: 22 }],
  ]);
  // The cached tokens are in `inputTokens`: each delta's input and cache reads add up to its input.
  expect(reports.at(-1)!.models[0]!.input + reports.at(-1)!.models[0]!.cacheRead).toBe(40_953 - 20_443);
});

test("codex › a resume's replayed update counts nothing, before or after the thread's reply", () => {
  for (const replayFirst of [true, false]) {
    const reports: Usage[] = [];
    const meter = codexUsage(
      (e) => reports.push(e),
      () => "plan",
      "thr_main",
    );
    const replay = () => meter.updated("thr_main", "turn_old", breakdown(82_159, 67_968, 77), breakdown(20_612, 20_352, 5));
    if (replayFirst) replay();
    meter.opened("thr_main", "gpt-6-luna", false);
    if (!replayFirst) replay();
    meter.started("thr_main", "turn_new");
    meter.updated("thr_main", "turn_new", breakdown(103_443, 88_448, 82), breakdown(21_284, 20_480, 5));
    expect(reports.map((r) => r.models[0])).toEqual([{ model: "gpt-6-luna", input: 804, cacheRead: 20_480, cacheWrite: 0, cacheWrite1h: 0, output: 5 }]);
  }
});

test("codex › a subagent's update counts once its turn started here, even before its parent names it", () => {
  const reports: Usage[] = [];
  const meter = codexUsage(
    (e) => reports.push(e),
    () => "plan",
  );
  meter.opened("thr_main", "gpt-6-luna", true);
  meter.started("thr_sub", "turn_s");
  meter.updated("thr_sub", "turn_s", breakdown(100, 0, 5), breakdown(100, 0, 5));
  meter.subagent("thr_sub", "gpt-6-mini", true);
  meter.updated("thr_sub", "turn_s", breakdown(250, 100, 9), breakdown(150, 100, 4));
  expect(reports.map((r) => r.models[0]!)).toEqual([
    { model: "gpt-6-luna", input: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 },
    { model: "gpt-6-mini", input: 50, cacheRead: 100, cacheWrite: 0, cacheWrite1h: 0, output: 4 },
  ]);
});

test("codex › a subagent reloaded after a resume, whose sum starts from its saved one, counts only its new responses", () => {
  const reports: Usage[] = [];
  const meter = codexUsage(
    (e) => reports.push(e),
    () => "plan",
    "thr_main",
  );
  meter.opened("thr_main", "gpt-6-luna", false);
  meter.started("thr_child", "turn_c");
  meter.updated("thr_child", "turn_c", breakdown(60_000, 50_000, 900), breakdown(21_000, 20_000, 40));
  expect(reports.map((r) => r.models[0])).toEqual([{ model: "gpt-6-luna", input: 1000, cacheRead: 20_000, cacheWrite: 0, cacheWrite1h: 0, output: 40 }]);
});

test("claude › a model whose totals keep a context suffix its frames don't is counted once", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.started("msg_1", "claude-sonnet-4-6", { input_tokens: 10 });
  meter.ended(5);
  meter.result({ "claude-sonnet-4-6[1m]": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } });
  expect(reports).toHaveLength(1);
  expect(reports[0]!.models[0]!.model).toBe("claude-sonnet-4-6");
});

test("claude › a model whose frames name its dated id and whose totals name its alias is counted once", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.started("msg_1", "claude-haiku-4-5-20251001", { input_tokens: 10 });
  meter.ended(5);
  meter.result({ "claude-haiku-4-5": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } });
  expect(reports).toHaveLength(1);
  expect(summed(reports)).toEqual({ "claude-haiku-4-5": { input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 } });
});

test("claude › a model's totals under both its names are summed before what was reported is taken out", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.started("msg_1", "claude-sonnet-4-6", { input_tokens: 10 });
  meter.ended(5);
  const totals = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
  // The main loop on the suffixed name, a subagent on the bare one.
  meter.result({ "claude-sonnet-4-6[1m]": totals(10, 5), "claude-sonnet-4-6": totals(7, 3) });
  expect(summed(reports)["claude-sonnet-4-6"]).toEqual({ input: 17, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 8 });
});

test("claude › a model name of many unclosed brackets is cut in linear time", () => {
  const reports: Usage[] = [];
  const meter = claudeUsage(
    (e) => reports.push(e),
    () => "key",
  );
  const t0 = performance.now();
  meter.started("msg_1", "[".repeat(200_000), { input_tokens: 1 });
  meter.ended(1);
  expect(performance.now() - t0).toBeLessThan(100);
  expect(reports[0]!.models[0]!.model).toHaveLength(100);
});

test("codex › a cut response is reported as an estimate, also on a thread cut before its first update", () => {
  const reports: Usage[] = [];
  const meter = codexUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.opened("thr_main", "gpt-5-nano", true);
  meter.sent("x".repeat(3000));
  meter.started("thr_main", "turn_1");
  // Cut before any update: its input sized from what was sent, its output from what streamed.
  meter.streamed("thr_main", "y".repeat(300));
  meter.ended("thr_main", "interrupted");
  meter.updated("thr_main", "turn_1", breakdown(12_500, 12_000, 128), breakdown(12_500, 12_000, 128));
  // Cut after one: its input at the last response's.
  meter.streamed("thr_main", "z".repeat(30));
  meter.ended("thr_main", "interrupted");
  meter.ended("thr_main", "completed");
  expect(reports).toEqual([
    { type: "usage", login: "key", estimated: true, models: [{ model: "gpt-5-nano", input: 1000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100 }] },
    { type: "usage", login: "key", models: [{ model: "gpt-5-nano", input: 500, cacheRead: 12_000, cacheWrite: 0, cacheWrite1h: 0, output: 128 }] },
    {
      type: "usage",
      login: "key",
      estimated: true,
      models: [{ model: "gpt-5-nano", input: 500, cacheRead: 12_000, cacheWrite: 0, cacheWrite1h: 0, output: 10 }],
    },
  ]);
});

test("codex › a turn that fails mid-answer counts what had streamed; one refused before it, nothing", () => {
  const reports: Usage[] = [];
  const meter = codexUsage(
    (e) => reports.push(e),
    () => "key",
  );
  meter.opened("thr_main", "gpt-5-nano-failing", true);
  meter.sent("x".repeat(3000));
  meter.ended("thr_main", "failed");
  expect(reports).toEqual([]);
  meter.streamed("thr_main", "y".repeat(90_000));
  meter.ended("thr_main", "failed");
  meter.ended("thr_main", "failed");
  expect(reports).toEqual([
    {
      type: "usage",
      login: "key",
      estimated: true,
      models: [{ model: "gpt-5-nano-failing", input: 1000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 30_000 }],
    },
  ]);
});

test("codex › a thread cut before its first update counts at least the first input this runner saw for its model (Codex's own instructions and tools)", () => {
  const seen = codexUsage(
    () => {},
    () => "plan",
  );
  seen.opened("thr_a", "gpt-6-luna-opening", true);
  seen.updated("thr_a", "turn_a", breakdown(25_772, 0, 5), breakdown(25_772, 0, 5));
  const reports: Usage[] = [];
  const cut = codexUsage(
    (e) => reports.push(e),
    () => "plan",
  );
  cut.opened("thr_b", "gpt-6-luna-opening", true);
  cut.sent("Write an essay.");
  cut.ended("thr_b", "interrupted");
  expect(reports[0]!.models).toEqual([{ model: "gpt-6-luna-opening", input: 25_772, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 }]);
});

test("the store keeps each CLI session's totals in a file of its own, and nothing for an id that isn't one", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "usage-")), "usage");
  const store = usageStore(dir);
  const totals = { "claude-sonnet-5-5": { input: 1, cacheRead: 2, cacheWrite5m: 3, cacheWrite1h: 4, output: 5 } };
  store.save("0b6e3c2a-1d4f-4e8a-9c7b-5a2f8e1d3c90", totals);
  store.save("../escape", totals);
  expect(store.load("0b6e3c2a-1d4f-4e8a-9c7b-5a2f8e1d3c90")).toEqual(totals);
  expect(store.load("../escape")).toEqual({});
  expect(store.load("never-saved")).toEqual({});
  expect(readdirSync(dir)).toEqual(["0b6e3c2a-1d4f-4e8a-9c7b-5a2f8e1d3c90.json"]);
  expect(statSync(join(dir, readdirSync(dir)[0]!)).mode & 0o777).toBe(0o600);
});

test("a forwarded call: OpenAI's JSON usage takes its cached input out of the input, and a cut stream is an estimate", async () => {
  const { forwardedCall } = await import("./usage.ts");
  const json = forwardedCall("openai");
  json.chunk(
    Buffer.from(
      JSON.stringify({ object: "response", model: "gpt-5.2", usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 9 } }),
    ),
  );
  expect(json.end()).toEqual({
    type: "usage",
    login: "key",
    models: [{ model: "gpt-5.2", input: 40, cacheRead: 60, cacheWrite: 0, cacheWrite1h: 0, output: 9 }],
  });
  const cut = forwardedCall("anthropic");
  cut.events(true);
  cut.chunk(Buffer.from(`data: ${JSON.stringify({ type: "message_start", message: { model: "claude-sonnet-4-6", usage: { input_tokens: 50 } } })}\n\n`));
  // Its output is sized from the generated content alone, never the stream's framing.
  cut.chunk(
    Buffer.from(`event: ping\ndata: {"type":"ping"}\n\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"abcdef"}}\n\n`),
  );
  const report = cut.end()!;
  expect(report.estimated).toBe(true);
  expect(report.models[0]).toMatchObject({ model: "claude-sonnet-4-6", input: 50, output: 2 });
  // A delta that is the text itself counts as content too.
  const plain = forwardedCall("openai");
  plain.events(true);
  plain.chunk(Buffer.from(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "abcdefgh" })}\n\n`));
  expect(plain.end()!.models[0]).toMatchObject({ output: 3 });
  // Cut before a frame: the request's size, under the model it asked for.
  const early = forwardedCall("anthropic");
  const asked = Buffer.from(JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "x".repeat(2960) }] }));
  early.sent(asked);
  expect(early.end()!.models[0]).toMatchObject({ model: "claude-haiku-5-5", input: Math.ceil(asked.length / 3), output: 0 });
  const codex = forwardedCall("openai");
  codex.sent(Buffer.from(JSON.stringify({ model: "gpt-5.2", input: "hi" })));
  expect(codex.end()!.models[0]).toMatchObject({ model: "gpt-5.2", output: 0 });
  // A request that names none stays under no model.
  const unnamed = forwardedCall("openai");
  unnamed.sent(Buffer.alloc(3000));
  expect(unnamed.end()!.models[0]).toMatchObject({ model: "unknown", input: 1000, output: 0 });
});

test("totals that can't be written, as on a full disk, end no session", () => {
  const file = join(mkdtempSync(join(tmpdir(), "usage-")), "file");
  writeFileSync(file, "");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  usageStore(join(file, "usage")).save("0b6e3c2a-1d4f-4e8a-9c7b-5a2f8e1d3c90", {});
  expect(error).toHaveBeenCalledWith(expect.stringContaining("ENOTDIR"));
  error.mockRestore();
});
