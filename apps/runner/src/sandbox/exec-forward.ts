// A personal session's Codex runs its commands and file changes on an exec server in its command
// worker (`codex exec-server`, CODEX_EXEC_SERVER_URL). The server listens on nothing there: the
// supervisor takes Codex's WebSocket on the session worker's side of its network (`host`) and
// starts, for each connection, a server on stdio in the command worker (`docker exec`), one
// message a line. It ends with the connection.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { killHolders, RUNS } from "./command-channel.ts";

/** The exec server, on its standard input and output. */
export const EXEC_SERVER = ["codex", "exec-server", "--listen", "stdio"];
/** How many messages to Codex may wait to be sent before the server's output is held back. */
const MAX_PENDING = 64;
/** How many bytes of them, at most, before it is held back too. */
const MAX_QUEUED = 8 * 1024 * 1024;
/** The longest message the exec server may send Codex: a longer one ends its connection. */
export const MAX_LINE = 16 * 1024 * 1024;
/**
 * Starts the server as `id`: its pid written where `endServer` finds it, and `DISPAND_RUN` in what
 * it and its processes inherit.
 */
export const serverScript = (id: string): string => `mkdir -p ${RUNS} && echo $$ > ${RUNS}/${id} && exec "$@"`;

/**
 * Ends a server once its connection is gone: Docker doesn't end what `docker exec` started when its
 * client goes. Its process and everything under it, found twice in case one forked meanwhile, then
 * whatever still holds its `DISPAND_RUN`.
 */
export const endServer = (id: string): string =>
  `p=$(cat ${RUNS}/${id} 2>/dev/null); if [ -n "$p" ]; then for round in 1 2; do all=$p; new=$p; while [ -n "$new" ]; do next=; ` +
  `for f in /proc/[0-9]*/stat; do set -- $(sed 's/.*) //' "$f" 2>/dev/null); for q in $new; do [ "$2" = "$q" ] && c=\${f#/proc/} && next="$next \${c%/stat}"; done; done; ` +
  `all="$all $next"; new=$next; done; kill -KILL $all 2>/dev/null; done; fi; ${killHolders(id)}; rm -f ${RUNS}/${id}; true`;

/** Connections of one session at once, each with its Docker client on the supervisor. */
export const MAX_CONNECTIONS = 4;

/** What a forward did, logged when it closes: counts and connection times, never a message. */
export type ForwardStats = {
  connections: number;
  refused: number;
  unstarted: number;
  malformed: number;
  messages: number;
  cleanupErrors: number;
  totalMs: number;
  longestMs: number;
};

export type ExecForward = { url: string; stats: ForwardStats; close(): Promise<void> };

/** Takes Codex's connections on `host`:<a free port> for the command worker `name`. */
export async function openExecForward(host: string, name: string, o: { docker?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ExecForward> {
  const wss = new WebSocketServer({ host, port: 0, maxPayload: 64 * 1024 * 1024 });
  let open = 0;
  const stats: ForwardStats = { connections: 0, refused: 0, unstarted: 0, malformed: 0, messages: 0, cleanupErrors: 0, totalMs: 0, longestMs: 0 };
  const docker = o.docker ?? "docker";
  const env = o.env ?? process.env;
  wss.on("connection", (ws) => {
    // Whatever a connection does, refused or not, it fails alone: never the supervisor.
    ws.on("error", () => {});
    if (open >= MAX_CONNECTIONS) {
      stats.refused++;
      return void ws.close(1013);
    }
    open++;
    stats.connections++;
    const startedAt = Date.now();
    const id = randomUUID();
    const child = spawn(docker, ["exec", "-i", "-e", `DISPAND_RUN=${id}`, name, "sh", "-c", serverScript(id), "sh", ...EXEC_SERVER], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    // Its output, split into lines here so neither a line nor the lines waiting for Codex hold more than their bound in the supervisor.
    let pending = 0;
    let queued = 0;
    let part: Buffer[] = [];
    let partBytes = 0;
    let tooLong = false;
    const send = (line: Buffer) => {
      const text = line.at(-1) === 13 ? line.subarray(0, -1) : line;
      pending++;
      queued += text.length;
      if (pending >= MAX_PENDING || queued >= MAX_QUEUED) child.stdout.pause();
      ws.send(text.toString("utf8"), () => {
        pending--;
        queued -= text.length;
        if (pending < MAX_PENDING / 2 && queued < MAX_QUEUED / 2) child.stdout.resume();
      });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1 && !tooLong; end = chunk.indexOf(10, start)) {
        tooLong = partBytes + end - start > MAX_LINE;
        if (!tooLong) send(part.length ? Buffer.concat([...part, chunk.subarray(start, end)]) : chunk.subarray(start, end));
        part = [];
        partBytes = 0;
        start = end + 1;
      }
      if (!tooLong && start < chunk.length) {
        part.push(chunk.subarray(start));
        partBytes += chunk.length - start;
        tooLong = partBytes > MAX_LINE;
      }
      if (!tooLong) return;
      stats.malformed++;
      part = [];
      child.stdout.removeAllListeners("data");
      child.stdout.resume();
      ws.close(1009);
    });
    ws.on("message", (data, binary) => {
      // One message a line: a line break inside one would split it.
      const text = binary ? undefined : (data as Buffer).toString("utf8");
      if (text === undefined || text.includes("\n")) {
        stats.malformed++;
        return void ws.close(1003);
      }
      stats.messages++;
      if (!child.stdin.write(`${text}\n`)) {
        ws.pause();
        child.stdin.once("drain", () => ws.resume());
      }
    });
    child.stdin.on("error", () => ws.terminate());
    child.on("error", (err) => {
      stats.unstarted++;
      console.error(`dispand-runner: Codex's exec server didn't start in the command worker ${name}: ${(err as NodeJS.ErrnoException).code ?? err.name}`);
      ws.terminate();
    });
    // Once its output is all read: its last answers still reach Codex.
    child.on("close", () => {
      const ms = Date.now() - startedAt;
      stats.totalMs += ms;
      stats.longestMs = Math.max(stats.longestMs, ms);
      ws.close();
    });
    // Its slot is free only once its server and what it started are gone.
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      child.kill("SIGKILL");
      const cleaned = (err: Error | null) => {
        if (err) {
          stats.cleanupErrors++;
          console.error(`dispand-runner: an exec server of the command worker ${name} may still run: ${(err as NodeJS.ErrnoException).code ?? err.name}`);
        }
        open--;
      };
      execFile(docker, ["exec", name, "sh", "-c", endServer(id)], { env, timeout: 30_000 }, cleaned);
    };
    ws.on("close", end);
    ws.on("error", end);
  });
  await new Promise<void>((resolve, reject) => wss.once("error", reject).once("listening", resolve));
  return {
    url: `ws://${host}:${(wss.address() as AddressInfo).port}`,
    stats,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      console.log(`dispand-runner: the exec server forward of ${name} closed: ${JSON.stringify(stats)}`);
    },
  };
}
