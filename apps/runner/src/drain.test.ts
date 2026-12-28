import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent, RunnerDrainingMessage, SessionStart } from "@dispand/runner-protocol";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { Connection } from "./connection.ts";
import { type Drain, drain, type Drainable, type DrainSession, stopOnSignals } from "./drain.ts";
import { Sessions } from "./sessions.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Sessions as a drain sees them, with what it did to each. */
function fake(list: DrainSession[]) {
  const did: string[] = [];
  const target: Drainable = {
    refuseStarts: () => did.push("refuse"),
    drainView: () => list.filter((s) => !did.includes(`abort ${s.id}`)),
    holdForDrain: (id) => did.push(`hold ${id}`),
    abortForDrain: (id) => did.push(`abort ${id}`),
  };
  return { target, did, list };
}

const reports = () => {
  const got: RunnerDrainingMessage[] = [];
  return { got, report: (m: RunnerDrainingMessage) => got.push(m) };
};

test("a drain with nothing running refuses starts and ends at once, saying none is left", async () => {
  const { target, did } = fake([]);
  const { got, report } = reports();
  await drain(target, report).done;
  expect(did).toEqual(["refuse"]);
  expect(got).toEqual([{ type: "runner.draining", leftMs: expect.any(Number), sessions: [] }]);
});

test("a session between turns ends at once; a running turn goes on and its session ends with it", async () => {
  const { target, did, list } = fake([
    { id: "idle", starting: false, turn: false, calls: 0 },
    { id: "busy", starting: false, turn: true, calls: 1 },
  ]);
  const { got, report } = reports();
  const d = drain(target, report, { tickMs: 5 });
  expect(did).toEqual(["refuse", "abort idle"]);
  expect(got.at(-1)!.sessions).toEqual([{ id: "busy", state: "calling" }]);
  list[1]!.turn = false;
  list[1]!.calls = 0;
  await d.done;
  expect(did).toEqual(["refuse", "abort idle", "abort busy"]);
  expect(got.at(-1)!.sessions).toEqual([]);
});

test("a session between turns whose subagent's call still runs is waited for, not ended", async () => {
  const { target, did, list } = fake([{ id: "sub", starting: false, turn: false, calls: 1 }]);
  const d = drain(target, () => {}, { tickMs: 5 });
  expect(did).toEqual(["refuse"]);
  list[0]!.calls = 0;
  await d.done;
  expect(did).toEqual(["refuse", "abort sub"]);
});

test("at its deadline a turn is held only once its calls in flight have finished, and ends once cut", async () => {
  const { target, did, list } = fake([{ id: "busy", starting: false, turn: true, calls: 1 }]);
  const { got, report } = reports();
  const d = drain(target, report, { drainMs: 20, holdMs: 60_000, tickMs: 5 });
  await vi.waitFor(() => expect(got.at(-1)!.leftMs).toBe(0));
  // A hold interrupts the CLI: never while a call runs.
  expect(got.at(-1)!.sessions).toEqual([{ id: "busy", state: "calling" }]);
  expect(did).toEqual(["refuse"]);
  list[0]!.calls = 0;
  await vi.waitFor(() => expect(got.at(-1)!.sessions).toEqual([{ id: "busy", state: "holding" }]));
  expect(did).toEqual(["refuse", "hold busy"]);
  list[0]!.turn = false;
  await d.done;
  expect(did).toEqual(["refuse", "hold busy", "abort busy"]);
});

test("a turn still calling past the hold's grace is held and aborted, its calls' outcome unknown", async () => {
  const { target, did } = fake([{ id: "stuck", starting: false, turn: true, calls: 1 }]);
  await drain(target, () => {}, { drainMs: 0, holdMs: 20, tickMs: 5 }).done;
  expect(did).toEqual(["refuse", "hold stuck", "abort stuck"]);
});

test("a session whose teardown never ends holds the stop only until the drain's last bound", async () => {
  const did: string[] = [];
  const stuck: Drainable = {
    refuseStarts: () => {},
    drainView: () => [{ id: "s", starting: false, turn: false, calls: 0 }],
    holdForDrain: () => {},
    abortForDrain: (id) => did.push(`abort ${id}`),
  };
  const { got, report } = reports();
  await drain(stuck, report, { drainMs: 0, holdMs: 10, teardownMs: 20, tickMs: 5 }).done;
  expect(did).toEqual(["abort s"]);
  expect(got.at(-1)!.sessions).toEqual([]);
});

test("a person who stops waiting holds every turn now, and a start refused is waited for, not touched", async () => {
  const { target, did, list } = fake([
    { id: "busy", starting: false, turn: true, calls: 0 },
    { id: "new", starting: true, turn: false, calls: 0 },
  ]);
  const d = drain(target, () => {}, { tickMs: 5 });
  expect(did).toEqual(["refuse"]);
  d.holdNow();
  expect(did).toEqual(["refuse", "hold busy"]);
  list[0]!.turn = false;
  list.splice(1, 1);
  await d.done;
  expect(did).toEqual(["refuse", "hold busy", "abort busy"]);
  d.holdNow();
});

test("an unchanged report goes again every 15 s, so a connection made since gets it", () => {
  vi.useFakeTimers();
  try {
    const { target } = fake([{ id: "busy", starting: false, turn: true, calls: 0 }]);
    const { got, report } = reports();
    drain(target, report);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(14_000);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(1_100);
    expect(got).toHaveLength(2);
    expect(got[1]!.sessions).toEqual(got[0]!.sessions);
    expect(got[1]!.leftMs).toBeLessThan(got[0]!.leftMs);
  } finally {
    vi.useRealTimers();
  }
});

const start = (sessionId: string, runKey: string): SessionStart => ({
  sessionId,
  harness: "claude-code",
  cwd: { mode: "per-run", runKey },
  systemPrompt: "",
  prompt: "hi",
  expectedOutputs: [],
  interactive: true,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
});

test("draining real sessions: a running turn is held at the deadline, a start launches nothing, and the cut turn's session is aborted silently", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "drain-")));
  made.push(base);
  const launched: Options[] = [];
  const interrupt = vi.fn(async () => undefined);
  // A CLI whose turn runs until aborted.
  const working = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    launched.push(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      // Its first message: the turn starts.
      for await (const _first of prompt) break;
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      await new Promise((_resolve, reject) => options!.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return Object.assign(script(), { interrupt });
  }) as unknown as typeof query;
  const emitted: HarnessEvent[] = [];
  const sessions = new Sessions({ server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false }, (_id, event) => emitted.push(event), {
    claude: { query: working },
    resumeMap: join(base, "sessions.json"),
    claudeVersion: "2.1.311",
  });
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await vi.waitFor(() => expect(emitted.map((e) => e.type)).toContain("turn-start"));
  const { got, report } = reports();
  const d = drain(sessions, report, { drainMs: 30, holdMs: 50, tickMs: 5 });
  expect(got[0]!.sessions).toEqual([{ id: "ses_1", state: "turn" }]);
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  // Not taken, so Dispand sends it again after the restart rather than taking it for lost.
  await sessions.receive({ type: "session.start", n: 1, start: start("ses_3", "run_c") });
  expect(emitted.filter((e) => e.type === "received")).toEqual([]);
  expect(sessions.listed().map((s) => s.id)).not.toContain("ses_3");
  await d.done;
  expect(launched).toHaveLength(1);
  // Held (the CLI asked to stop its turn), then aborted past the grace since this CLI never ends it: no error, resumable.
  expect(interrupt).toHaveBeenCalled();
  expect(launched[0]!.abortController!.signal.aborted).toBe(true);
  expect(emitted.some((e) => e.type === "error")).toBe(false);
  expect(got.map((m) => m.sessions.map((s) => s.state))).toEqual([["turn"], ["holding"], []]);
});

test("with DISPAND_RUNNER_DRAIN=1 and nothing running, SIGTERM stops the runner at once", async () => {
  // Not a temporary folder: a runner refuses to keep its state where sessions may write.
  const base = await realpath(await mkdtemp("/var/tmp/drain-"));
  made.push(base);
  const config = join(base, "config");
  await mkdir(config);
  await writeFile(join(config, "config.json"), JSON.stringify({ server: "http://127.0.0.1:1", roots: [join(base, "root")], token: "t" }), { mode: 0o600 });
  const child = spawn(process.execPath, ["src/main.ts", "run", "--config", config], {
    env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "", DISPAND_RUNNER_DRAIN: "1" },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", () => {});
  await vi.waitFor(() => expect(out).toContain("connecting"), { timeout: 10_000 });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.kill("SIGTERM");
  expect(await exited).toBe(0);
  expect(out).toContain("draining, 0 session(s) left");
});

/** `stopOnSignals` on fakes, its process exit caught and its listeners gone after the test. */
function signals(env: string) {
  vi.stubEnv("DISPAND_RUNNER_DRAIN", env);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  onTestFinished(() => {
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      for (const l of process.listeners(signal)) if (!before[signal].includes(l)) process.removeListener(signal, l);
    exit.mockRestore();
    vi.unstubAllEnvs();
  });
  const { target, list } = fake([{ id: "busy", starting: false, turn: true, calls: 0 }]);
  const sessions = { ...target, shutdown: vi.fn(async () => {}) };
  const replies: unknown[] = [];
  const conn = { reply: (m: unknown) => replies.push(m), close: vi.fn() };
  let drained: Drain | undefined;
  stopOnSignals(sessions as unknown as Sessions, conn as unknown as Connection, (d) => (drained = d));
  return { exit, sessions, replies, list, drained: () => drained };
}

test("with DISPAND_RUNNER_DRAIN=1 a signal drains first and tells Dispand; a second stops the runner now", async () => {
  const s = signals("1");
  process.emit("SIGTERM");
  expect(s.drained()).toBeDefined();
  expect(s.replies).toEqual([{ type: "runner.draining", leftMs: expect.any(Number), sessions: [{ id: "busy", state: "turn" }] }]);
  expect(s.sessions.shutdown).not.toHaveBeenCalled();
  process.emit("SIGINT");
  await vi.waitFor(() => expect(s.exit).toHaveBeenCalledWith(0));
  expect(s.sessions.shutdown).toHaveBeenCalledTimes(1);
  // The drain's own end then stops nothing more.
  s.list[0]!.turn = false;
  await s.drained()!.done;
  expect(s.sessions.shutdown).toHaveBeenCalledTimes(1);
});

test("without DISPAND_RUNNER_DRAIN a signal stops the runner at once, as before", async () => {
  const s = signals("");
  process.emit("SIGTERM");
  await vi.waitFor(() => expect(s.exit).toHaveBeenCalledWith(0));
  expect(s.drained()).toBeUndefined();
  expect(s.replies).toEqual([]);
});
