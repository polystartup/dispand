// A personal session's command worker (`personalInternet` in the runner's config): a second worker
// beside the session's, from the same image and under the same contract, with the run folder as its
// only storage and the workspace sessions' route (the supervisor's tunnel, no model route, no key).
// The commands of the session's CLI run there; it ends with the session's worker.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { SubscriptionHarness } from "../subscriptions/relay.ts";
import { join } from "node:path";
import { openCommandChannel } from "./command-channel.ts";
import { COMMANDS_DIR, COMMANDS_PREFIX, LOGIN_FILES, writeCommandPrefix } from "./command-prefix.ts";
import { openExecForward } from "./exec-forward.ts";
import type { Worker } from "./worker.ts";

const run = promisify(execFile);

/**
 * What the command worker runs as its one process, by the session's CLI. By its absolute path: the
 * image's entrypoint runs a bare name as a Node script when the run folder holds a file of that name.
 */
export const COMMAND_MAIN: Record<SubscriptionHarness, string[]> = {
  "claude-code": ["/bin/sleep", "infinity"],
  codex: ["/bin/sleep", "infinity"],
};

/** How long to wait before trying again to remove a command worker whose start failed. */
const REMOVE_RETRY_MS = 5000;

/** How long a command worker may take to be running before its session's start fails. */
export const COMMAND_WORKER_START_MS = 60_000;

export type CommandWorker = {
  /** Its container's name, for the supervisor's `docker exec`. */
  name: string;
  /** Its address on its own network, where the servers the session's commands start listen. */
  address(): Promise<string | undefined>;
  /** What the session's worker gets to send its CLI's commands here. */
  env: Record<string, string>;
  /** Folders and files of the supervisor's state the session's worker gets read-only, at `dst`. */
  mounts: { dir: string; dst: string }[];
  /** Removes it and waits until the runtime says it is gone: one removal at a time, again after a failed one. */
  remove(): Promise<void>;
};

/**
 * Opens the command worker (`open`, the sandbox's worker without transcripts or Claude Code) and
 * waits until it runs. With `host`, the session worker's side of its network, it gets a command
 * channel there and its prefix from `stateDir`: Claude Code's shell prefix, and both CLIs' plugin
 * hooks; Codex also gets the address of its exec server.
 */
export async function startCommandWorker(
  open: () => Promise<Worker>,
  harness: SubscriptionHarness,
  cwd: string,
  o: { docker?: string; env?: NodeJS.ProcessEnv; startMs?: number; retryMs?: number; host?: string; stateDir?: string } = {},
): Promise<CommandWorker> {
  const worker = await open();
  const channels: { close(): Promise<void> }[] = [];
  let env: Record<string, string> = {};
  let prefixDir: string | undefined;
  let removing: Promise<void> | undefined;
  // Shared while it runs; a failed removal is forgotten, so the session's end can try again.
  const remove = () =>
    (removing ??= Promise.all([...channels.map((c) => c.close()), worker.remove()]).then(
      () => undefined,
      (err: unknown) => {
        removing = undefined;
        throw err;
      },
    ));
  let child: ChildProcess | undefined;
  try {
    const main = worker.command(COMMAND_MAIN[harness], cwd, {});
    const started = spawn(main.command, main.args, { env: main.env, stdio: ["pipe", "ignore", "ignore"] });
    child = started;
    const stop = new AbortController();
    const failed = new Promise<never>((_, reject) => {
      started.once("error", reject);
      started.once("exit", (code) => code !== 0 && reject(new Error(`the session's command worker didn't start (docker exited with ${code})`)));
    });
    const ready = running(o.docker ?? "docker", worker.name, o.env ?? main.env, o.startMs ?? COMMAND_WORKER_START_MS, stop.signal);
    // The wait ends before the start goes on, so no `docker inspect` outlives it.
    try {
      await Promise.race([failed, ready]);
    } finally {
      stop.abort();
      await ready.catch(() => undefined);
    }
    if (o.host) {
      // Claude Code's commands, and both CLIs' plugin hooks (Codex runs its own, not on its exec server).
      if (!o.stateDir) throw new Error("the command prefix needs the runner's state folder");
      prefixDir = await writeCommandPrefix(join(o.stateDir, "command-prefix"));
      const opened = await openCommandChannel(o.host, worker.name, { ...(o.docker ? { docker: o.docker } : {}), env: o.env ?? main.env });
      channels.push(opened);
      env = { DISPAND_COMMANDS: opened.url, ...(harness === "claude-code" ? { CLAUDE_CODE_SHELL_PREFIX: COMMANDS_PREFIX } : {}) };
    }
    if (harness === "codex" && o.host) {
      const opened = await openExecForward(o.host, worker.name, { ...(o.docker ? { docker: o.docker } : {}), env: o.env ?? main.env });
      channels.push(opened);
      env.CODEX_EXEC_SERVER_URL = opened.url;
    }
  } catch (err) {
    child?.kill("SIGKILL");
    // Its start fails only once the runtime confirms it gone: nothing else holds it to remove it later.
    for (;;) {
      try {
        await remove();
        break;
      } catch (removal) {
        console.error(`dispand-runner: the command worker ${worker.name} isn't gone yet, retrying:`, (removal as Error).message);
        await new Promise((r) => setTimeout(r, o.retryMs ?? REMOVE_RETRY_MS));
      }
    }
    throw err;
  }
  return {
    name: worker.name,
    address: () => worker.address(),
    env,
    mounts: prefixDir ? [{ dir: prefixDir, dst: COMMANDS_DIR }, ...LOGIN_FILES.map((dst) => ({ dir: join(prefixDir, "empty"), dst }))] : [],
    remove,
  };
}

/** Waits until Docker says the container runs: a command sent before would find no container. */
async function running(docker: string, name: string, env: NodeJS.ProcessEnv, startMs: number, stop: AbortSignal): Promise<void> {
  const until = Date.now() + startMs;
  while (!stop.aborted) {
    const timeout = Math.max(1, until - Date.now());
    const state = await run(docker, ["inspect", "-f", "{{.State.Running}}", name], { env, timeout, signal: stop }).then(
      ({ stdout }) => stdout.trim(),
      () => "",
    );
    if (state === "true") return;
    if (Date.now() >= until) throw new Error("the session's command worker didn't start");
    await new Promise((r) => setTimeout(r, 200));
  }
}
