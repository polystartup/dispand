import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { afterEach, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { commandEnv, MAX_RUNNING, openCommandChannel } from "./command-channel.ts";
import { writeCommandPrefix } from "./command-prefix.ts";

const made: string[] = [];
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A Docker double whose `exec` runs the command here, in a process group of its own, and keeps the env file it was given. */
async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "channel-")));
  made.push(dir);
  const docker = join(dir, "docker");
  await writeFile(
    docker,
    [
      "#!/bin/sh",
      '[ "$1" = exec ] || exit 0; shift',
      'while :; do case $1 in -i) shift;; -w) cd "$2"; shift 2;; --env-file) cp "$2" ' +
        `"${dir}/env"` +
        '; export $(grep ^DISPAND_RUN= "$2"); shift 2;; *) break;; esac; done',
      "shift",
      '[ "$1" = setsid ] && { shift 2; exec perl -e \'setpgrp(0, 0); exec @ARGV\' -- "$@"; }',
      'exec "$@"',
      "",
    ].join("\n"),
  );
  await chmod(docker, 0o755);
  const channel = await openCommandChannel("127.0.0.1", "dispand-worker-cmd", { docker, env: { PATH: process.env.PATH ?? "" } });
  closing.push(channel.close);
  return { dir, channel };
}

/** Resolves once the process whose id `file` holds has ended. */
async function ended(file: string) {
  let pid = 0;
  for (;;) {
    pid ||= Number(await readFile(file, "utf8").catch(() => "0"));
    try {
      if (pid) process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Posts a command as dispand-commands does; resolves with what came back. */
function post(url: string, body: object, signal?: AbortSignal): Promise<{ status: number; out: string; err: string; code?: number; cwd?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}/run`, { method: "POST", ...(signal ? { signal } : {}) }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (buf += c));
      res.on("end", () => {
        const result: { status: number; out: string; err: string; code?: number; cwd?: string } = { status: res.statusCode!, out: "", err: "" };
        for (const line of buf.split("\n").filter(Boolean)) {
          const f = JSON.parse(line) as { o?: string; e?: string; x?: number; cwd?: string };
          if (f.o) result.out += Buffer.from(f.o, "base64").toString();
          if (f.e) result.err += Buffer.from(f.e, "base64").toString();
          if (f.x !== undefined) result.code = f.x;
          if (f.cwd !== undefined) result.cwd = f.cwd;
        }
        resolve(result);
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("a command gets none of the session worker's paths, routes or sign-in, nor any copy of them", () => {
  const env = commandEnv(
    {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      HOME: "/tmp",
      CLAUDE_CODE_OAUTH_TOKEN: "grant-123",
      ANTHROPIC_BASE_URL: "http://198.19.0.2:3128",
      CLAUDE_CODE_SHELL_PREFIX: "/usr/local/bin/dispand-commands",
      DISPAND_COMMANDS: "http://198.19.0.2:4000",
      HTTPS_PROXY: "http://elsewhere:1",
      COPY: "Bearer grant-123",
      ROUTE: "198.19.0.2",
      MULTI: "a\nb",
      "BAD-NAME": "x",
    },
    "198.19.0.2",
  );
  expect(env).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8" });
});

test("a command runs in the command worker's folder: its output, exit code and Claude Code's working folder come back", async () => {
  const { dir, channel } = await setup();
  const cwdFile = `/tmp/claude-${process.pid}t1-cwd`;
  const result = await post(channel.url, {
    command: `echo out; echo err >&2; cd /; pwd -P >| ${cwdFile}; exit 3`,
    cwd: dir,
    env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "grant-123", KEEP: "yes" },
    cwdFile,
  });
  await rm(cwdFile, { force: true });
  expect(result).toEqual({ status: 200, out: "out\n", err: "err\n", code: 3, cwd: "/\n" });
  const env = await readFile(join(dir, "env"), "utf8");
  expect(env).toContain("KEEP=yes\n");
  expect(env).not.toContain("grant-123");
});

test("a dropped connection ends the command's whole process group", async () => {
  const { dir, channel } = await setup();
  const marker = join(dir, "still-running");
  const pid = join(dir, "pid");
  const abort = new AbortController();
  // It would outlive the test: it ends only when the channel ends it.
  const command = `sh -c 'echo $$ > ${pid}; sleep 60; touch ${marker}' & wait`;
  const done = post(channel.url, { command, cwd: dir, env: {} }, abort.signal).catch(() => undefined);
  await expect.poll(() => readFile(pid, "utf8").catch(() => "")).not.toBe("");
  abort.abort();
  await done;
  await ended(pid);
  await expect(readFile(marker)).rejects.toThrow();
}, 20_000);

test.skipIf(!existsSync("/proc/self/environ"))(
  "a dropped connection ends a process that left the command's group too",
  async () => {
    const { dir, channel } = await setup();
    const marker = join(dir, "detached-running");
    const pid = join(dir, "pid");
    const abort = new AbortController();
    const detach = `perl -e 'setpgrp(0, 0); exec @ARGV' -- sh -c 'echo $$ > ${pid}; sleep 60; touch ${marker}' & sleep 60`;
    const done = post(channel.url, { command: detach, cwd: dir, env: {} }, abort.signal).catch(() => undefined);
    await expect.poll(() => readFile(pid, "utf8").catch(() => "")).not.toBe("");
    abort.abort();
    await done;
    await ended(pid);
    await expect(readFile(marker)).rejects.toThrow();
  },
  20_000,
);

test("a channel counts what its commands did, never what they were", async () => {
  const { dir, channel } = await setup();
  await post(channel.url, { command: "true", cwd: dir, env: {} });
  await post(channel.url, { command: "exit 2", cwd: dir, env: {} });
  await post(channel.url, { command: "true", cwd: "relative", env: {} });
  const abort = new AbortController();
  const stopped = post(channel.url, { command: "sleep 5", cwd: dir, env: {} }, abort.signal).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 300));
  abort.abort();
  await stopped;
  await new Promise((r) => setTimeout(r, 100));
  expect(channel.stats).toMatchObject({ succeeded: 1, failed: 1, refused: 1, cancelled: 1, unstarted: 0 });
  expect(channel.stats.longestMs).toBeGreaterThan(0);
  expect(JSON.stringify(channel.stats)).not.toMatch(/sleep|exit/);
});

test("anything but a command, an absolute folder and Claude Code's working-folder file is refused", async () => {
  const { channel } = await setup();
  expect((await post(channel.url, { command: "true", cwd: "relative", env: {} })).status).toBe(400);
  expect((await post(channel.url, { command: "true", cwd: "/", env: {}, cwdFile: "/etc/passwd" })).status).toBe(400);
  expect((await post(channel.url, { command: "true", cwd: "/", env: {}, cwdFile: "/tmp/claude-1/../x-cwd" })).status).toBe(400);
  expect((await post(channel.url, { cwd: "/", env: {} })).status).toBe(400);
  expect((await post(channel.url, { command: "true\u0000", cwd: "/", env: {} })).status).toBe(400);
  // Neither a null body nor a broken request ends the channel.
  const status = await new Promise<number>((resolve) => request(`${channel.url}/run`, { method: "POST" }, (res) => resolve(res.statusCode!)).end("null"));
  expect(status).toBe(400);
  expect((await post(channel.url, { command: "true", cwd: "/", env: {} })).code).toBe(0);
});

test("Claude Code's shell prefix runs its command through the channel: output, exit code and working folder as if it ran here", async () => {
  const { dir, channel } = await setup();
  const prefix = await writeCommandPrefix(join(dir, "prefix"));
  const cwdFile = `/tmp/claude-${process.pid}t5-cwd`;
  const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
    execFile(
      process.execPath,
      [join(prefix, "run.mjs"), `echo hi; echo oops >&2; cd /; pwd -P >| ${cwdFile}; exit 7`],
      { cwd: dir, env: { PATH: process.env.PATH ?? "", DISPAND_COMMANDS: channel.url } },
      (err, out, errOut) => resolve({ code: err ? ((err as { code?: number }).code ?? null) : 0, out, err: errOut }),
    ),
  );
  const cwd = await readFile(cwdFile, "utf8").finally(() => rm(cwdFile, { force: true }));
  expect(result).toEqual({ code: 7, out: "hi\n", err: "oops\n" });
  expect(cwd).toBe("/\n");
});

test("the prefix's standard input reaches the command, as a hook's event does", async () => {
  const { dir, channel } = await setup();
  const prefix = await writeCommandPrefix(join(dir, "prefix"));
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [join(prefix, "run.mjs"), "tr a-z A-Z; echo done"], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", DISPAND_COMMANDS: channel.url },
  });
  let out = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stdin.end(`{"hook_event_name":"x"}\n${"y".repeat(200_000)}`);
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(0);
  expect(out).toBe(`{"HOOK_EVENT_NAME":"X"}\n${"Y".repeat(200_000)}done\n`);
});

test("a request that never sends its command is dropped after a deadline; the channel goes on", async () => {
  const { dir, channel } = await setup();
  const { hostname, port } = new URL(channel.url);
  const net = await import("node:net");
  const socket = net.connect(Number(port), hostname);
  socket.write("POST /run HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
  const started = Date.now();
  await new Promise((resolve) => socket.on("close", resolve).on("error", resolve));
  expect(Date.now() - started).toBeGreaterThan(9_000);
  expect((await post(channel.url, { command: "true", cwd: dir, env: {} })).code).toBe(0);
}, 15_000);

test("a command whose output isn't read waits: the channel holds back no more than its buffers", async () => {
  const { dir, channel } = await setup();
  const { hostname, port } = new URL(channel.url);
  const net = await import("node:net");
  const s = net.connect(Number(port), hostname);
  const body = JSON.stringify({ command: "yes | head -c 200000000", cwd: dir, env: { PATH: process.env.PATH } });
  s.write(`POST /run HTTP/1.1\r\nhost: x\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  s.pause();
  await new Promise((r) => setTimeout(r, 1_500));
  const before = process.memoryUsage().rss;
  await new Promise((r) => setTimeout(r, 1_500));
  expect(process.memoryUsage().rss - before).toBeLessThan(50 * 1024 * 1024);
  s.destroy();
}, 10_000);

test("a session runs at most MAX_RUNNING commands at once", async () => {
  const { dir, channel } = await setup();
  const abort = new AbortController();
  const long = Array.from({ length: MAX_RUNNING }, () => post(channel.url, { command: "sleep 5", cwd: dir, env: {} }, abort.signal).catch(() => undefined));
  await new Promise((r) => setTimeout(r, 1_000));
  expect((await post(channel.url, { command: "true", cwd: dir, env: {} })).status).toBe(503);
  abort.abort();
  await Promise.all(long);
}, 15_000);
