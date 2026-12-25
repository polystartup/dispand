import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { readRunFile, uploadRunFile } from "./attachments.ts";
import { Sessions } from "./sessions.ts";

// `files.send`: the runner hands Dispand a file its session's agent made, read only as a regular file inside that
// session's run folder, reached without a link, and uploaded for that request alone.

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A run folder (a real path) holding `out/report.pdf`, and a secret beside it, outside. */
async function runFolder() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "send-")));
  made.push(base);
  const run = join(base, "run");
  await mkdir(join(run, "out"), { recursive: true });
  await writeFile(join(run, "out", "report.pdf"), "%PDF-1.7 report");
  await writeFile(join(base, "secret.txt"), "the runner's own");
  return { base, run };
}

const refusal = (run: string, path: string) =>
  readRunFile(run, path).then(
    () => "read",
    (err: Error) => err.message,
  );

test("a regular file inside the run folder is read; nothing outside it, through a link, or not a plain file", async () => {
  const { base, run } = await runFolder();
  expect((await readRunFile(run, "out/report.pdf")).toString()).toBe("%PDF-1.7 report");
  await symlink(join(base, "secret.txt"), join(run, "linked.txt"));
  await symlink(base, join(run, "up"));
  await link(join(base, "secret.txt"), join(run, "hard.txt"));
  execFileSync("mkfifo", [join(run, "pipe")]);
  expect(await refusal(run, "missing.pdf")).toBe("there is no file at that path in your working folder");
  expect(await refusal(run, "linked.txt")).toBe("that path goes through a link, which the runner doesn't follow");
  expect(await refusal(run, "up/secret.txt")).toBe("that path goes through a link, which the runner doesn't follow");
  // A second name of a file elsewhere, a FIFO (which never holds the read), a folder.
  expect(await refusal(run, "hard.txt")).toBe("that path isn't a regular file");
  expect(await refusal(run, "pipe")).toBe("that path isn't a regular file");
  expect(await refusal(run, "out")).toBe("that path isn't a regular file");
  for (const path of ["../secret.txt", "out/../../secret.txt", join(base, "secret.txt"), ".dispand/attachments/att_1/file.pdf"])
    expect(await refusal(run, path)).toBe("that path isn't a plain path inside your working folder");
});

test("a file past 10 MiB isn't read, even one that grows past it", async () => {
  const { run } = await runFolder();
  await writeFile(join(run, "big.bin"), Buffer.alloc(MAX_FILE_BYTES + 1));
  expect(await refusal(run, "big.bin")).toBe("the file is larger than 10 MiB");
  await writeFile(join(run, "full.bin"), Buffer.alloc(MAX_FILE_BYTES));
  expect((await readRunFile(run, "full.bin")).length).toBe(MAX_FILE_BYTES);
});

test("a folder swapped for a link before the read is refused, never followed", async () => {
  const { base, run } = await runFolder();
  await mkdir(join(base, "elsewhere"));
  await writeFile(join(base, "elsewhere", "report.pdf"), "not the run's");
  await rename(join(run, "out"), join(run, "out-moved"));
  await symlink(join(base, "elsewhere"), join(run, "out"));
  expect(await refusal(run, "out/report.pdf")).toBe("that path goes through a link, which the runner doesn't follow");
});

/** Sessions running one Claude Code session `ses_1` (a fake CLI) in a per-run folder under `base`, and that folder. */
async function liveSession(base: string, server: string, skills?: { server: string; token: string; stateDir: string }) {
  let cwd = "";
  const fake = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    cwd = options!.cwd!;
    async function* script(): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "init", session_id: "cli-1" } as SDKMessage;
      for await (const _ of prompt) yield { type: "result", subtype: "success", result: "ok", session_id: "cli-1" } as SDKMessage;
    }
    return Object.assign(script(), { interrupt: vi.fn(async () => undefined), setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })) });
  }) as unknown as typeof query;
  const sessions = new Sessions({ server, roots: [join(base, "root")], allowBypass: false }, () => undefined, {
    claude: { query: fake },
    resumeMap: join(base, "state", "sessions.json"),
    claudeVersion: "2.1.311",
    ...(skills ? { skills } : {}),
  });
  await sessions.handle({
    type: "session.start",
    start: {
      sessionId: "ses_1",
      harness: "claude-code",
      cwd: { mode: "per-run", runKey: "run_a" },
      systemPrompt: "",
      prompt: "",
      expectedOutputs: [],
      interactive: true,
      permissionMode: "default",
      skills: [],
      mcpServers: [],
    },
  });
  await vi.waitFor(() => expect(cwd).not.toBe(""), { timeout: 20_000 });
  return { sessions, cwd };
}

test("a live session's file is uploaded for its request; a refusal, an upload Dispand refuses or a session not running is said in a fixed sentence", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const uploads: { url: string; auth: string; body: string }[] = [];
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req
      .on("data", (c: Buffer) => chunks.push(c))
      .on("end", () => {
        uploads.push({ url: req.url ?? "", auth: req.headers.authorization ?? "", body: Buffer.concat(chunks).toString() });
        res.writeHead(req.url === "/runner/files/q_1" ? 204 : 404).end();
      });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  onTestFinished(() => new Promise<void>((r) => http.close(() => r())));
  const server = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const { sessions, cwd } = await liveSession(base, server, { server, token: "rt_1", stateDir: join(base, "state") });
  await writeFile(join(cwd, "quote.csv"), "item,price\n");
  const send = (requestId: string, path: string, sessionId = "ses_1") => sessions.handBackFile({ type: "files.send", requestId, sessionId, path });
  expect(await send("q_1", "quote.csv")).toEqual({ type: "files.sent", requestId: "q_1" });
  expect(uploads).toEqual([{ url: "/runner/files/q_1", auth: "Bearer rt_1", body: "item,price\n" }]);
  expect(await send("q_2", "quote.csv")).toEqual({
    type: "files.sent",
    requestId: "q_2",
    error: "The runner couldn't hand over the file: Dispand didn't take the file (404).",
  });
  expect(await send("q_3", "nothing.csv")).toEqual({
    type: "files.sent",
    requestId: "q_3",
    error: "The runner couldn't hand over the file: there is no file at that path in your working folder.",
  });
  expect(await send("q_4", "quote.csv", "ses_other")).toEqual({
    type: "files.sent",
    requestId: "q_4",
    error: "This session isn't running on its runner any more.",
  });
  // Only the first two reached Dispand: a refused path never leaves the machine.
  expect(uploads).toHaveLength(2);
  sessions.stopAll("done");
  await sessions.shutdown();
});

test("a runner with no way to reach Dispand hands nothing over, and an unreachable Dispand is said so", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sessions-")));
  made.push(base);
  const { sessions, cwd } = await liveSession(base, "http://127.0.0.1:9");
  await writeFile(join(cwd, "quote.csv"), "item,price\n");
  expect(await sessions.handBackFile({ type: "files.send", requestId: "q_1", sessionId: "ses_1", path: "quote.csv" })).toEqual({
    type: "files.sent",
    requestId: "q_1",
    error: "This runner has no way to send files to Dispand.",
  });
  // Port 9 (discard) has nothing listening here.
  await expect(uploadRunFile("http://127.0.0.1:9", "rt_1", "q_1", Buffer.from("x"))).rejects.toThrow("Dispand couldn't be reached");
});
