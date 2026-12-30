// The channel a personal session's Claude Code sends its shell commands through: its
// CLAUDE_CODE_SHELL_PREFIX (command-prefix.ts) posts each command here, and the supervisor runs
// it in the session's command worker (`docker exec`) in a process group of its own, streaming its
// standard input there (the request's body after a first line, the command) and back
// its output, exit code and Claude Code's working-folder file. A dropped connection ends the
// command. It listens only on the session worker's network, where nothing runs but the CLI: its
// commands, hooks and stdio MCP servers all start through the prefix, in the command worker, and
// its plugins' language servers and monitors, which it would start itself, are left out of such a
// session (`withReadableLaunches`). What reaches the channel is what the CLI asked for.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where, in the command worker, each running command's process group is written. */
export const RUNS = "/tmp/.dispand-runs";

/**
 * Kills every process of the command worker still holding `DISPAND_RUN=<id>`, found in one search: the exact line, never a
 * pattern (`-F`); a file that can't be read or ends meanwhile is skipped (`-s`); the search holds an empty one, and its shell is spared.
 */
export const killHolders = (id: string): string =>
  `for e in $(DISPAND_RUN= grep -lsxzF "DISPAND_RUN=${id}" /proc/[0-9]*/environ); do q=\${e#/proc/}; q=\${q%/environ}; [ "$q" = "$$" ] || kill -KILL "$q" 2>/dev/null; done`;
/** Claude Code's working-folder file, the only file brought back. */
export const CWD_FILE = /^\/tmp\/claude-[A-Za-z0-9]+-cwd$/;
const MAX_BODY = 1024 * 1024;
/** How long a request may take to send its command; its input after that streams for as long as the command runs. */
const HEADER_MS = 10_000;
/** Commands of one session running at once, each with its Docker client on the supervisor. */
export const MAX_RUNNING = 32;
const MAX_CWD = 4096;
/** Variables of the session's worker a command never gets: its paths, routes and sign-in, the command worker's own. */
const DROPPED =
  /^(HOME|HOSTNAME|PWD|OLDPWD|SHLVL|_|TMPDIR|CLAUDE_CONFIG_DIR|CODEX_HOME|CLAUDE_CODE_SHELL_PREFIX|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_.*|OPENAI_.*|CODEX_.*|DISPAND_.*|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy)$/;

export type CommandChannel = { url: string; close(): Promise<void> };

/** What a channel did, logged when it closes: counts by outcome and run time, never a command or its output. */
export type ChannelStats = {
  /** Requests turned down: not a command, past MAX_RUNNING, or not `/run`. */
  refused: number;
  /** Commands that ended by themselves, by exit code 0 or not. */
  succeeded: number;
  failed: number;
  /** Commands their CLI stopped (a dropped connection), or the channel's close. */
  cancelled: number;
  /** Commands whose Docker client didn't start. */
  unstarted: number;
  /** `docker exec` calls that ending a command or reading its working folder couldn't make. */
  cleanupErrors: number;
  totalMs: number;
  longestMs: number;
};

/**
 * What a command gets of the session worker's variables: none named in DROPPED, none holding its
 * sign-in or an address on its network (`host`), none with a line break (an env file's limit).
 */
export function commandEnv(env: Record<string, unknown>, host: string): Record<string, string> {
  const token = typeof env.CLAUDE_CODE_OAUTH_TOKEN === "string" && env.CLAUDE_CODE_OAUTH_TOKEN ? env.CLAUDE_CODE_OAUTH_TOKEN : undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || DROPPED.test(key)) continue;
    if (value.includes("\n") || value.includes("\0") || value.includes(host) || (token && value.includes(token))) continue;
    out[key] = value;
  }
  return out;
}

/** Opens the channel on `host` (the session worker's side of its network) for the command worker `name`. */
export async function openCommandChannel(
  host: string,
  name: string,
  o: { docker?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandChannel & { stats: ChannelStats }> {
  const docker = o.docker ?? "docker";
  const dockerEnv = o.env ?? process.env;
  const envDir = mkdtempSync(join(tmpdir(), "dispand-commands-"));
  const running = new Set<() => void>();
  const stats: ChannelStats = { refused: 0, succeeded: 0, failed: 0, cancelled: 0, unstarted: 0, cleanupErrors: 0, totalMs: 0, longestMs: 0 };
  const ran = (startedAt: number) => {
    const ms = Date.now() - startedAt;
    stats.totalMs += ms;
    stats.longestMs = Math.max(stats.longestMs, ms);
  };
  const refuse = (res: ServerResponse, status: number) => {
    stats.refused++;
    res.writeHead(status).end();
  };
  // Whatever a request holds, it fails alone: never the supervisor.
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  // A long-lived command (a stdio MCP server) streams its input for its whole life: only its header has a deadline.
  server.requestTimeout = 0;

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || req.url !== "/run") return refuse(res, 404);
    let body: unknown;
    try {
      body = JSON.parse(await readHeader(req));
    } catch {
      return refuse(res, 400);
    }
    if (!valid(body)) return refuse(res, 400);
    if (running.size >= MAX_RUNNING) return refuse(res, 503);
    const { command, cwd, cwdFile } = body;
    const id = randomUUID();
    const envFile = join(envDir, id);
    // DISPAND_RUN: how its processes are found again when it is stopped, even those that left its group.
    const env = { ...commandEnv(body.env, host), DISPAND_RUN: id };
    const startedAt = Date.now();
    writeFileSync(
      envFile,
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
      { mode: 0o600 },
    );
    // `setsid`: the command's own process group, whose id the shell writes before it becomes the command.
    const script = `mkdir -p ${RUNS} && echo $$ > ${RUNS}/${id} && exec bash -c "$1"`;
    let child;
    try {
      child = spawn(docker, ["exec", "-i", "-w", cwd, "--env-file", envFile, name, "setsid", "-w", "sh", "-c", script, "sh", command], {
        env: dockerEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      rmSync(envFile, { force: true });
      throw err;
    }
    // A command that reads none of it, or ends first, drops the rest.
    child.stdin.on("error", () => {});
    req.on("error", () => {});
    req.pipe(child.stdin);
    let done = false;
    const stop = () => {
      running.delete(stop);
      if (done) return;
      done = true;
      stats.cancelled++;
      ran(startedAt);
      child.kill("SIGKILL");
      // The group's id may not be written yet: it is looked for a few seconds. Then every process
      // still holding its DISPAND_RUN ends too, one that left its group included.
      void exec([
        "sh",
        "-c",
        `for i in 1 2 3 4 5 6 7 8 9 10; do p=$(cat ${RUNS}/${id} 2>/dev/null) && break; sleep 0.3; done; [ -n "$p" ] && kill -TERM -$p; sleep 2; [ -n "$p" ] && kill -KILL -$p 2>/dev/null; ` +
          `${killHolders(id)}; rm -f ${RUNS}/${id}; true`,
      ]).then((out) => out === undefined && cleanupError("end a stopped command"));
    };
    running.add(stop);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    // The command waits while the session's worker doesn't read: nothing piles up here.
    const frame = (o: object) => {
      if (res.write(`${JSON.stringify(o)}\n`)) return;
      child.stdout.pause();
      child.stderr.pause();
      res.once("drain", () => {
        child.stdout.resume();
        child.stderr.resume();
      });
    };
    child.stdout.on("data", (b: Buffer) => frame({ o: b.toString("base64") }));
    child.stderr.on("data", (b: Buffer) => frame({ e: b.toString("base64") }));
    res.on("close", stop);
    child.on("error", (err) => {
      stats.unstarted++;
      console.error(
        `dispand-runner: a command's Docker client didn't start for the command worker ${name}: ${(err as NodeJS.ErrnoException).code ?? err.name}`,
      );
    });
    child.on("close", (code) => {
      rmSync(envFile, { force: true });
      if (done) return;
      done = true;
      running.delete(stop);
      ran(startedAt);
      if (code === 0) stats.succeeded++;
      else stats.failed++;
      const finish = (cwdText?: string) => {
        frame({ x: code ?? 143, ...(cwdText !== undefined && cwdText.length <= MAX_CWD && cwdText.startsWith("/") ? { cwd: cwdText } : {}) });
        res.end();
      };
      void exec(["sh", "-c", `rm -f ${RUNS}/${id}; [ -z "$1" ] || cat -- "$1"`, "sh", cwdFile ?? ""]).then((out) => {
        if (out === undefined && cwdFile !== undefined) cleanupError("read a command's working folder");
        finish(cwdFile !== undefined && out !== undefined ? out : undefined);
      });
    });
  }

  function cleanupError(what: string) {
    stats.cleanupErrors++;
    console.error(`dispand-runner: the supervisor couldn't ${what} in the command worker ${name}`);
  }

  function exec(argv: string[]): Promise<string | undefined> {
    return new Promise((resolve) =>
      execFile(docker, ["exec", name, ...argv], { env: dockerEnv, timeout: 10_000, maxBuffer: MAX_CWD * 2 }, (err, stdout) =>
        resolve(err ? undefined : stdout),
      ),
    );
  }

  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    stats,
    close: async () => {
      for (const stop of running) stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(envDir, { recursive: true, force: true });
      console.log(`dispand-runner: the command channel of ${name} closed: ${JSON.stringify(stats)}`);
    },
  };
}

type Request = { command: string; cwd: string; env: Record<string, unknown>; cwdFile?: string };

/** A command, an absolute folder, Claude Code's working-folder file at most, and the variables: no NUL anywhere. */
function valid(body: unknown): body is Request {
  if (typeof body !== "object" || body === null) return false;
  const { command, cwd, env, cwdFile } = body as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string" && !v.includes("\0");
  return (
    text(command) &&
    text(cwd) &&
    cwd.startsWith("/") &&
    (cwdFile === undefined || (text(cwdFile) && CWD_FILE.test(cwdFile))) &&
    typeof env === "object" &&
    env !== null &&
    !Array.isArray(env)
  );
}

/** The body's first line (or all of it, without one); what follows stays in `req`, paused, for the command. */
function readHeader(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const head: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => req.destroy(new Error("no command in time")), HEADER_MS);
    req.once("close", () => clearTimeout(timer));
    const done = (rest?: Buffer) => {
      clearTimeout(timer);
      req.off("data", data).off("end", end).off("error", reject);
      req.pause();
      if (rest?.length) req.unshift(rest);
      resolve(Buffer.concat(head).toString("utf8"));
    };
    const data = (chunk: Buffer) => {
      const i = chunk.indexOf(10);
      const part = i >= 0 ? chunk.subarray(0, i) : chunk;
      size += part.length;
      if (size > MAX_BODY) return void req.destroy(new Error("too large"));
      head.push(part);
      if (i >= 0) done(chunk.subarray(i + 1));
    };
    const end = () => done();
    req.on("data", data).on("end", end).on("error", reject);
  });
}
