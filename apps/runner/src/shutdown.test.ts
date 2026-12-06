import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { attachmentPath, type HarnessEvent, type SessionStart } from "@dispand/runner-protocol";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { Connection } from "./connection.ts";
import { Sessions } from "./sessions.ts";
import { shutdown } from "./shutdown.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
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

test("shutdown aborts live CLIs without an error, flushes the pending delta, keeps the resume mapping", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "shutdown-")));
  made.push(base);
  const calls: Options[] = [];
  // A CLI that reports its id, streams a delta, then keeps working until aborted.
  const working = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    calls.push(options!);
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      yield {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half a sent" } },
      } as SDKMessage;
      await new Promise((_resolve, reject) => options!.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const backlogPath = join(base, "backlog.jsonl");
  const conn = new Connection({
    server: "http://127.0.0.1:1",
    token: "t",
    seqPath: join(base, "state.json"),
    backlogPath,
    hello: () => ({ type: "hello", runnerVersion: "0", clis: {}, tools: [], sessions: [] }),
    onMessage: () => {},
  });
  const emitted: HarnessEvent[] = [];
  const resumeMap = join(base, "sessions.json");
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => {
      emitted.push(event);
      conn.emit(sessionId, event);
    },
    { claude: { query: working }, resumeMap, claudeVersion: "2.1.311" },
  );
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await vi.waitFor(() => expect(emitted.map((e) => e.type)).toEqual(["cli-session", "turn-start", "text"]));
  const turn = emitted[1]!;
  expect(turn).toEqual({ type: "turn-start", turnId: expect.any(String), interruptible: false });

  await shutdown(sessions, conn, 5000);
  expect(calls[0]!.abortController!.signal.aborted).toBe(true);
  expect(sessions.ids()).toEqual([]);
  // No error: the session is resumable, not failed.
  expect(emitted.map((e) => e.type)).toEqual(["cli-session", "turn-start", "text"]);
  const lines = (await readFile(backlogPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { seq: number; sessionId: string; event: HarnessEvent });
  expect(lines.map(({ seq, sessionId, event }) => ({ seq, sessionId, event }))).toEqual([
    { seq: 1, sessionId: "ses_1", event: { type: "cli-session", cliSessionId: "cli-1" } },
    { seq: 2, sessionId: "ses_1", event: turn },
    { seq: 3, sessionId: "ses_1", event: { type: "text", delta: "half a sent" } },
  ]);
  expect(JSON.parse(await readFile(resumeMap, "utf8"))).toEqual({ "cli-1": "run_a" });
  // The run folder stays, for the resume.
  expect((await stat(join(base, "root", "runs", "run_a"))).isDirectory()).toBe(true);
  // Starts after shutdown begins don't launch.
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  expect(calls).toHaveLength(1);
});

test("the runner exits cleanly on SIGTERM", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sigterm-")));
  made.push(base);
  const config = join(base, "config");
  await mkdir(config);
  await writeFile(join(config, "config.json"), JSON.stringify({ server: "http://127.0.0.1:1", roots: [join(base, "root")], token: "t" }), { mode: 0o600 });
  const child = spawn(process.execPath, ["src/main.ts", "run", "--config", config], {
    env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "" },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", () => {});
  // Printed after the signal handlers are installed (main.ts).
  await vi.waitFor(() => expect(out).toContain("connecting"), { timeout: 10_000 });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.kill("SIGTERM");
  expect(await exited).toBe(0);
});

test("shutdown waits for a start still preparing its folder, which then cleans up and never launches", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "shutdown-")));
  made.push(base);
  let launched = 0;
  const q = (() => {
    launched++;
    return Object.assign((async function* () {})(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const conn = new Connection({
    server: "http://127.0.0.1:1",
    token: "t",
    seqPath: join(base, "state.json"),
    hello: () => ({ type: "hello", runnerVersion: "0", clis: {}, tools: [], sessions: [] }),
    onMessage: () => {},
  });
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => conn.emit(sessionId, event),
    { claude: { query: q }, resumeMap: join(base, "sessions.json"), claudeVersion: "2.1.311" },
  );
  void sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await shutdown(sessions, conn, 5000);
  // Right as shutdown returns: the start has finished, cleaned up, and launched nothing.
  expect(launched).toBe(0);
  await expect(stat(join(base, "root", "runs", "run_a"))).rejects.toThrow();
});

test("shutdown ends a start's stalled file fetch, then aborts the live CLIs, within its window", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "shutdown-")));
  made.push(base);
  // A Dispand that never answers for a file: each fetch would wait for its whole timeout.
  let asked = 0;
  const server = createServer(() => void asked++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // A CLI that keeps working until aborted: it counts the aborts it gets once it listens for them.
  let launched = 0;
  let listening = 0;
  let aborted = 0;
  const working = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    launched++;
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      await new Promise((_resolve, reject) => {
        options!.abortController!.signal.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        });
        listening++;
      });
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  const conn = new Connection({
    server: "http://127.0.0.1:1",
    token: "t",
    seqPath: join(base, "state.json"),
    hello: () => ({ type: "hello", runnerVersion: "0", clis: {}, tools: [], sessions: [] }),
    onMessage: () => {},
  });
  const sessions = new Sessions({ server: url, roots: [join(base, "root")], allowBypass: false }, (sessionId, event) => conn.emit(sessionId, event), {
    claude: { query: working },
    resumeMap: join(base, "sessions.json"),
    claudeVersion: "2.1.311",
    skills: { server: url, token: "rt_1", stateDir: join(base, "state") },
  });
  await sessions.handle({ type: "session.start", start: start("ses_live", "run_live") });
  // Running, its abort listened for, and not aborted yet.
  await vi.waitFor(() => expect(listening).toBe(1));
  expect(aborted).toBe(0);
  // Another session's resume, its file being fetched when the runner is told to stop.
  const files = [{ attachmentId: "att_1", path: attachmentPath("att_1", "a.png") }];
  void sessions.handle({ type: "session.start", start: { ...start("ses_files", "run_files"), files } });
  await vi.waitFor(() => expect(asked).toBe(1));
  const began = Date.now();
  await shutdown(sessions, conn, 5000);
  // Within the window, not at the window's end: the fetch was ended, the start launched nothing, the live CLI was aborted.
  expect(Date.now() - began).toBeLessThan(4000);
  expect(launched).toBe(1);
  expect(aborted).toBe(1);
});

test("shutdown aborts the live CLIs at once, whatever a start still preparing waits on", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "shutdown-")));
  made.push(base);
  // A CLI that keeps working until aborted: it counts the aborts it gets once it listens for them.
  let launched = 0;
  let listening = 0;
  let aborted = 0;
  const working = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    launched++;
    async function* script(): AsyncGenerator<SDKMessage> {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      await new Promise((_resolve, reject) => {
        options!.abortController!.signal.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        });
        listening++;
      });
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined) });
  }) as unknown as typeof query;
  // A skill package download that never ends: a start that needs it stays preparing.
  let fetching!: () => void;
  const asked = new Promise<void>((r) => (fetching = r));
  const stalled = () => {
    fetching();
    return new Promise<never>(() => undefined);
  };
  const conn = new Connection({
    server: "http://127.0.0.1:1",
    token: "t",
    seqPath: join(base, "state.json"),
    hello: () => ({ type: "hello", runnerVersion: "0", clis: {}, tools: [], sessions: [] }),
    onMessage: () => {},
  });
  const sessions = new Sessions(
    { server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false },
    (sessionId, event) => conn.emit(sessionId, event),
    {
      claude: { query: working },
      resumeMap: join(base, "sessions.json"),
      claudeVersion: "2.1.311",
      skills: { server: "https://dispand.test", token: "rt_1", stateDir: join(base, "state"), fetch: stalled },
    },
  );
  await sessions.handle({ type: "session.start", start: start("ses_live", "run_live") });
  // Running, its abort listened for, and not aborted yet.
  await vi.waitFor(() => expect(listening).toBe(1));
  expect(aborted).toBe(0);
  void sessions.handle({ type: "session.start", start: { ...start("ses_skills", "run_skills"), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  await asked;
  await shutdown(sessions, conn, 1000);
  // Its window ended with the start still preparing; the live CLI was aborted all the same.
  expect(launched).toBe(1);
  expect(aborted).toBe(1);
});
