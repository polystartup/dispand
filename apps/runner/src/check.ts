// A "Done when" check on a commit (protocol 66, docs/security/sessions.md): the command a manager set, run on the branch's
// commit cloned anonymously from its public repository, apart from any session and any run folder, in a worker of its own
// (public internet only, no model key, nothing of the workspace's secrets): only on a runner with a sandbox. What it reports:
// the commit it checked, the exit code and the end of the output, or why it couldn't run. Never a path of the runner's, nor
// git's own words.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { CHECK_REFUSALS, type CheckRanMessage, type CheckRunMessage, MAX_CHECK_OUTPUT } from "@dispand/runner-protocol";
import { realOf } from "./boundary.ts";
import { Narrowing } from "./sandbox/egress.ts";
import type { Sandbox, Worker } from "./sandbox/worker.ts";

/** What the script says before anything of the command's: the commit it cloned, or why it stopped. */
const MARK = "::dispand-check:: ";

/**
 * Runs in the worker: asks the repository for the branch with no credential (a repository that isn't public answers
 * nothing), clones that branch's commit alone into the scratch folder with git that runs nothing of the repository's own
 * (no hook, no credential, no ssh, no submodule, no global or system config), says it, then runs the command there.
 * `$1` the branch, `$2` the repository, `$3` the command, `$4` the scratch folder.
 */
export const CHECK_SCRIPT = `
set -u
branch="$1"; repo="$2"; command="$3"; work="$4"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false SSH_ASKPASS=/bin/false
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper= -c core.sshCommand=false -c protocol.ext.allow=never -c protocol.ssh.allow=never "$@"; }
say() { printf '${MARK}%s\\n' "$1"; }
# 2: the repository answered, without that branch; anything else: not public, or not reached.
g ls-remote --exit-code "$repo" "refs/heads/$branch" >/dev/null 2>&1; found=$?
[ "$found" -eq 2 ] && { say "refused branch"; exit 0; }
[ "$found" -eq 0 ] || { say "refused public"; exit 0; }
# That commit alone, none of the history; a SHA-256 repository too.
{ g clone -q --depth 1 --single-branch --no-tags --branch "$branch" -- "$repo" "$work/repo" &&
  sha=$(g -C "$work/repo" rev-parse --verify HEAD); } >/dev/null 2>&1 || { say "refused copy"; exit 0; }
say "sha $sha"
# Not before the supervisor read the mark, and took back the route's token: the command gets none of the gateway's access.
read -r _ || true
# Its errors in its output, on one pipe: in the order it wrote them, after the mark.
cd "$work/repo" && exec sh -c "$command" 2>&1 </dev/null
`;

/** What a refusal of the script's tells the person, in English: nobody's failure. */
const REFUSED: Record<string, string> = { public: CHECK_REFUSALS.public, branch: CHECK_REFUSALS.branch, copy: CHECK_REFUSALS.copy };
export const CHECK_STOPPING = CHECK_REFUSALS.stopping;
export const CHECK_NOT_STARTED = CHECK_REFUSALS.notStarted;
const NOT_STARTED = CHECK_NOT_STARTED;
/** A check runs only in a worker of its own under gVisor: a plain install, or a runner image on runc, runs none. */
export const CHECK_NO_SANDBOX = CHECK_REFUSALS.noSandbox;
/** Checks a runner runs at once: each holds a worker of its own. */
export const MAX_CHECKS = 4;
/** A check's folder: a tmpfs of this size in its worker, counted in the worker's memory; nothing it writes reaches the runner's disk. */
export const CHECK_SCRATCH = "2g";
/** How long a stopped check waits before removing its worker again, until its `docker run` ends. */
const RETRY_REMOVE_MS = 1000;
/** How long past its time limit a check's worker ends itself, its supervisor gone: the supervisor's own stop comes first. */
const KILL_MARGIN_MS = 30_000;
const NO_TIME = CHECK_REFUSALS.noTime;
export const CHECK_BUSY = CHECK_REFUSALS.busy;

/** The last `max` characters of what it wrote, storable: no NUL, no half of a pair. */
export class Tail {
  private text = "";
  private readonly decoder = new TextDecoder();
  private readonly max: number;
  constructor(max = MAX_CHECK_OUTPUT) {
    this.max = max;
  }
  push(chunk: Buffer | string): void {
    this.text += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    if (this.text.length > 2 * this.max) this.text = this.text.slice(-this.max);
  }
  value(): string {
    return this.text.slice(-this.max).toWellFormed().replaceAll("\u0000", "");
  }
}

export type CheckDeps = {
  /** The runner's first root: a check's scratch folder is under its `checks`. */
  root: string;
  sandbox: Sandbox;
  /** Removes a worker, retrying until its runtime says it is gone (`removed` in `sessions.ts`). */
  remove: (worker: Worker) => Promise<void>;
  /** The runner stopping: the check is stopped, and answered so. */
  signal?: AbortSignal;
  /** The runner's server, whose Git gateway a check sent with `gateway` clones through. */
  server?: string;
  /** Tests only: the clock. */
  now?: () => number;
};

/**
 * Runs `msg`'s check: its own scratch folder, then a worker of its own, stopped at its time limit, and everything it made
 * removed after.
 */
export async function runCheck(msg: CheckRunMessage, deps: CheckDeps): Promise<CheckRanMessage> {
  const now = deps.now ?? Date.now;
  const started = now();
  const ran = (fields: Partial<CheckRanMessage>): CheckRanMessage => ({ type: "check.ran", requestId: msg.requestId, durationMs: now() - started, ...fields });
  const checks = join(realOf(deps.root), "checks");
  await mkdir(checks, { recursive: true, mode: 0o700 });
  const work = join(checks, randomUUID());
  await mkdir(work, { mode: 0o700 });
  let worker: Worker | undefined;
  /** The check's gateway token, which the worker's git route adds while the script clones (`msg.gateway`). */
  let token: string | undefined;
  let removing: Promise<void> | undefined;
  // No `docker run` running: none started, or it ended, and its container, if Docker made one, with it.
  let settled = true;
  // Removed again until `docker run` ends: a removal that ran before Docker made the container found nothing to remove.
  const remove = () =>
    worker &&
    (removing ??= (async (made: Worker) => {
      for (;;) {
        await deps.remove(made);
        if (settled) return;
        // a function, not code from a string (a Semgrep eval false positive)
        // nosemgrep
        await new Promise((r) => setTimeout(r, RETRY_REMOVE_MS));
      }
    })(worker));
  try {
    let child: ChildProcessWithoutNullStreams;
    // What is left of its time limit, from when the runner took it: making its worker counts.
    // a number for a timer, not code from a string (a Semgrep eval false positive)
    // nosemgrep
    let left = msg.timeoutMs;
    try {
      // The scratch folder its only storage, a bounded tmpfs with no log on the host: no run folder. No model route, no
      // key; the public internet only (`publicOnly`, as a tool's worker): it runs a Job's commit. Through the gateway (a Job
      // that holds private code), its git goes by the supervisor, which adds the check's token, and it reaches only the names listed.
      const { gateway } = msg;
      if (gateway && !deps.server) return ran({ error: NOT_STARTED });
      // Taken back once the clone is done (its mark), before the command runs.
      token = gateway?.token;
      worker = await deps.sandbox.worker(work, join(work, ".cli"), [], {
        ...{ model: false, publicOnly: true, scratch: CHECK_SCRATCH },
        ...(gateway ? { git: { server: deps.server!, token: () => token }, narrowing: new Narrowing(gateway.narrow) } : {}),
      });
      // Stopped while its worker was made: nothing runs.
      if (deps.signal?.aborted) return ran({ error: CHECK_STOPPING });
      left = msg.timeoutMs - (now() - started);
      if (left <= 0) return ran({ error: NO_TIME });
      // Its deadline in the worker too, its first process: a supervisor that dies past it leaves nothing running.
      const deadline = `${Math.ceil((left + KILL_MARGIN_MS) / 1000)}s`;
      settled = false;
      child = worker.probe(["timeout", "-s", "KILL", deadline, "sh", "-c", CHECK_SCRIPT, "check", msg.branch, msg.repository, msg.command, work]);
    } catch {
      settled = true;
      return ran({ error: NOT_STARTED });
    }
    // Ended once the mark is read (below), which lets the script run the command; ended by the script's own end too.
    child.stdin.on("error", () => undefined);
    const tail = new Tail();
    let head = "";
    let mark: string | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      if (mark !== undefined) return tail.push(chunk);
      head += chunk.toString("utf8");
      const end = head.indexOf("\n");
      if (end < 0 && head.length < 4096) return;
      const line = end < 0 ? head : head.slice(0, end);
      mark = line.startsWith(MARK) ? line.slice(MARK.length) : "";
      token = undefined;
      child.stdin.end("\n");
      if (end >= 0) tail.push(head.slice(end + 1));
    });
    // Only the script's own, before the mark: git's words, never shown.
    child.stderr.resume();
    let timedOut = false;
    let stopping = false;
    // Its worker gone, with every process it held: confirmed, retried until it is.
    const stop = () => void remove();
    // a function, not code from a string (a Semgrep eval false positive)
    // nosemgrep
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, left);
    const onStop = () => {
      stopping = true;
      stop();
    };
    if (deps.signal?.aborted) onStop();
    else deps.signal?.addEventListener("abort", onStop, { once: true });
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", () => {
        settled = true;
        resolve(null);
      });
      // Ended by a signal (out of memory, say): its code as a shell gives it.
      child.on("close", (code, signal) => {
        settled = true;
        resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : null));
      });
    });
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onStop);
    if (stopping) return ran({ error: CHECK_STOPPING });
    const why = mark?.startsWith("refused ") ? mark.slice("refused ".length) : undefined;
    // Through the gateway, a repository that answered nothing wasn't served: it may well not be public.
    const refused = why && (msg.gateway && why === "public" ? CHECK_REFUSALS.served : REFUSED[why]);
    if (refused) return ran({ error: refused });
    const sha = mark?.startsWith("sha ") ? mark.slice(4) : undefined;
    if (!sha || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return ran({ error: timedOut ? NO_TIME : NOT_STARTED });
    if (timedOut) return ran({ sha, timedOut: true, output: tail.value() });
    if (exitCode === null || exitCode < 0 || exitCode > 255) return ran({ error: NOT_STARTED });
    return ran({ sha, exitCode, output: tail.value() });
  } finally {
    await remove();
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
