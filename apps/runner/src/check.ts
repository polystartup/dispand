// A "Done when" check on a commit (protocol 66, docs/security/sessions.md): the command a person set, run on a clean copy
// of a run folder's branch, apart from any session, in a worker of its own (the sessions' route, no model key, nothing of
// the workspace's secrets, the run folder read-only): only on a runner with a sandbox. What it reports: the commit it checked,
// the exit code and the end of the output, or why it couldn't run. Never a path of the runner's, nor git's own words.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { type CheckRanMessage, type CheckRunMessage, MAX_CHECK_OUTPUT } from "@dispand/runner-protocol";
import { realOf } from "./boundary.ts";
import type { Sandbox, Worker } from "./sandbox/worker.ts";

/** What the script says before anything of the command's: the commit it copied, or why it stopped. */
const MARK = "::dispand-check:: ";

/**
 * Runs in the worker (or the process): reads the branch's commit with git that runs nothing of the repository's own (no
 * hook, no fsmonitor, no credential, no global or system config), checks the copy is the named repository's and that
 * repository is public (listed with no credential), clones that commit alone into the scratch folder, says it, then
 * runs the command there. `$1` the copy, `$2` the branch, `$3` the repository, `$4` the command, `$5` the scratch folder.
 */
export const CHECK_SCRIPT = `
set -u
src="$1"; branch="$2"; repo="$3"; command="$4"; work="$5"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false SSH_ASKPASS=/bin/false GIT_NO_LAZY_FETCH=1
g() { git -c safe.directory='*' -c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper= -c core.sshCommand=false -c protocol.ext.allow=never -c protocol.ssh.allow=never "$@"; }
say() { printf '${MARK}%s\\n' "$1"; }
norm() { printf '%s' "$1" | sed -e 's#/$##' -e 's#[.]git$##'; }
origin=$(g -C "$src" config --get remote.origin.url 2>/dev/null) || { say "refused origin"; exit 0; }
[ "$(norm "$origin")" = "$(norm "$repo")" ] || { say "refused origin"; exit 0; }
g ls-remote --exit-code "$repo" HEAD >/dev/null 2>&1 || { say "refused public"; exit 0; }
sha=$(g -C "$src" rev-parse --verify --quiet "refs/heads/$branch^{commit}") || { say "refused branch"; exit 0; }
# That commit alone, none of the copy's history: the branch fetched one commit deep, then checked it is the one read.
{ g init -q "$work/repo" && g -C "$work/repo" fetch -q --no-tags --depth 1 "file://$src" "refs/heads/$branch" &&
  [ "$(g -C "$work/repo" rev-parse FETCH_HEAD)" = "$sha" ] && g -C "$work/repo" checkout -q --detach "$sha"; } >/dev/null 2>&1 || { say "refused copy"; exit 0; }
say "sha $sha"
# Its errors in its output, on one pipe: in the order it wrote them, after the mark.
cd "$work/repo" && exec sh -c "$command" 2>&1
`;

/** What a refusal of the script's tells the person, in English: nobody's failure. */
const REFUSED: Record<string, string> = {
  origin: "The check couldn't run: the run folder holds no copy of that repository at that place.",
  public: "The check couldn't run: the repository isn't public, or couldn't be reached. Checks run only on public repositories for now.",
  branch: "The check couldn't run: that branch has no commit in the run folder's copy.",
  copy: "The check couldn't run: the runner couldn't copy the commit.",
};
export const CHECK_STOPPING = "The check couldn't run: the runner is stopping. Run the Job again once it's back.";
export const CHECK_NO_FOLDER = "The check couldn't run: this runner no longer has the Job's run folder.";
export const CHECK_NOT_STARTED = "The check couldn't run: the runner couldn't start it.";
const NOT_STARTED = CHECK_NOT_STARTED;
/** A check runs only in a worker of its own: a plain install, which has no sandbox, runs none. */
export const CHECK_NO_SANDBOX = "The check couldn't run: this runner has no sandbox. Checks run only on a runner image.";
/** Checks a runner runs at once: each holds a worker of its own. */
export const MAX_CHECKS = 4;
export const CHECK_BUSY = `The check couldn't run: its runner already runs ${MAX_CHECKS} checks. Run the Job again later.`;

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
  /** The runner's first root: run folders are under its `runs`, a check's scratch folder under its `checks`. */
  root: string;
  sandbox: Sandbox;
  /** Removes a worker, retrying until its runtime says it is gone (`removed` in `sessions.ts`). */
  remove: (worker: Worker) => Promise<void>;
  /** The runner stopping: the check is stopped, and answered so. */
  signal?: AbortSignal;
  /** Tests only: the clock. */
  now?: () => number;
};

/**
 * Runs `msg`'s check in the run folder `folder` (its real path, checked by the caller): its own scratch folder, then a
 * worker or a process of its own, stopped at its time limit, and everything it made removed after.
 */
export async function runCheck(msg: CheckRunMessage, folder: string, deps: CheckDeps): Promise<CheckRanMessage> {
  const now = deps.now ?? Date.now;
  const started = now();
  const ran = (fields: Partial<CheckRanMessage>): CheckRanMessage => ({ type: "check.ran", requestId: msg.requestId, durationMs: now() - started, ...fields });
  const src = msg.directory === "." ? folder : join(folder, msg.directory);
  // The copy's own path, in the run folder: no link on the way out of it.
  if (realOf(src) !== src || !lstatSync(src, { throwIfNoEntry: false })?.isDirectory()) return ran({ error: REFUSED.origin });
  const checks = join(realOf(deps.root), "checks");
  await mkdir(checks, { recursive: true, mode: 0o700 });
  const work = join(checks, randomUUID());
  await mkdir(work, { mode: 0o700 });
  let worker: Worker | undefined;
  let removing: Promise<void> | undefined;
  const remove = () => (worker ? (removing ??= deps.remove(worker)) : undefined);
  try {
    let child: ChildProcessWithoutNullStreams;
    const argv = ["sh", "-c", CHECK_SCRIPT, "check", src, msg.branch, msg.repository, msg.command, work];
    try {
      // The run folder read-only; the scratch folder its only writable one. No model route, no key; the public internet
      // only (`publicOnly`, as a tool's worker): it runs a Job's commit.
      worker = await deps.sandbox.worker(work, join(work, ".cli"), [folder], { model: false, publicOnly: true });
      // Stopped while its worker was made: nothing runs.
      if (deps.signal?.aborted) return ran({ error: CHECK_STOPPING });
      child = worker.probe(argv);
    } catch {
      return ran({ error: NOT_STARTED });
    }
    child.stdin.end();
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
      if (end >= 0) tail.push(head.slice(end + 1));
    });
    // Only the script's own, before the mark: git's words, never shown.
    child.stderr.resume();
    let timedOut = false;
    let stopping = false;
    // Its worker gone, with every process it held: confirmed, retried until it is.
    const stop = () => void remove();
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, msg.timeoutMs);
    const onStop = () => {
      stopping = true;
      stop();
    };
    if (deps.signal?.aborted) onStop();
    else deps.signal?.addEventListener("abort", onStop, { once: true });
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      // Ended by a signal (out of memory, say): its code as a shell gives it.
      child.on("close", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : null)));
    });
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onStop);
    if (stopping) return ran({ error: CHECK_STOPPING });
    const refused = mark?.startsWith("refused ") ? REFUSED[mark.slice("refused ".length)] : undefined;
    if (refused) return ran({ error: refused });
    const sha = mark?.startsWith("sha ") ? mark.slice(4) : undefined;
    if (!sha || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))
      return ran({ error: timedOut ? "The check couldn't run: it didn't start within its time limit." : NOT_STARTED });
    if (timedOut) return ran({ sha, timedOut: true, output: tail.value() });
    if (exitCode === null || exitCode < 0 || exitCode > 255) return ran({ error: NOT_STARTED });
    return ran({ sha, exitCode, output: tail.value() });
  } finally {
    await remove();
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
