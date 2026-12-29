import { spawn } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sizeOf } from "../plugins/git.ts";

// A push, staged: the server's own git (as `plugins/git.ts` runs it: no hooks, no system or user config, https only, no
// redirect, no prompt) builds it in a temp bare repository from the host's real tips, never a value the push claims, and the
// pushed pack, completed against them and checked (`index-pack --fix-thin --fsck-objects`). It reads the commits and files
// for the card, and keeps the objects as one pack that `publish_branch` sends. Nothing reaches the host but fetches.

export const PUSH_LIMITS = {
  /** A push's pack, as it arrives. */
  packBytes: 100 * 1024 * 1024,
  /** New commits in one push. */
  commits: 1000,
  /** One file: the host refuses more. */
  fileBytes: 100 * 1024 * 1024,
  /** A file past this is flagged on the card. */
  largeFile: 10 * 1024 * 1024,
  /** Pushes staged and not yet published or dropped, a Job. */
  staged: 5,
  /** What the card lists, then "and N more". */
  summaryCommits: 200,
  summaryFiles: 1000,
  /** Everything one staging may take. */
  timeoutMs: 5 * 60 * 1000,
  /** What its git may write on disk: the host's tips, the pack, the kept pack. */
  diskBytes: 1024 * 1024 * 1024,
};

/** Stagings and publications at once, for the install: each runs git on up to 100 MiB, and holds its pack. */
const GIT_AT_ONCE = 2;
let busy = 0;

/** Runs `work` in one of the install's slots for git on a push; null, without running it, when none is free. */
export async function inGitSlot<T>(work: () => Promise<T>): Promise<T | null> {
  if (busy >= GIT_AT_ONCE) return null;
  busy++;
  try {
    return await work();
  } finally {
    busy--;
  }
}

export type PushFlag = "ci-config" | "submodule" | "large-file" | "symlink" | "lfs-pointer";
export type PushSummary = {
  commits: { sha: string; subject: string; author: string }[];
  /** All the new commits, past what `commits` lists. */
  commitCount: number;
  files: { path: string; added: number | null; removed: number | null; status: "A" | "M" | "D" | "R" | "T" }[];
  fileCount: number;
  flags: { flag: PushFlag; path: string }[];
};

export type StageInput = {
  /** The repository on the host, `https://host/owner/name.git`. */
  remote: string;
  /** As git sends it to the host (`Basic …`). */
  authorization: string;
  /** The branch's tip on the host now, null for a new branch; and the default branch's, a new branch's likely base. */
  tip: string | null;
  defaultTip: string | null;
  newSha: string;
  pack: Uint8Array;
  /** Tests only: a host on plain http, or a local path. */
  insecure?: boolean;
};

export type Staged = { pack: Buffer; summary: PushSummary; base: string | null };

class Refusal extends Error {}
/** Git's own words stay here: they may name local paths. Read only to tell what the host answered. */
class GitFailed extends Error {
  constructor(
    readonly command: string,
    readonly stderr: string,
  ) {
    super(`git ${command} failed`);
  }
}
const SHA = /^[0-9a-f]{40}$/;
/** What git may write out: the kept pack, completed, may pass the pushed one a little. */
const MAX_OUTPUT = 128 * 1024 * 1024;
/** The address space one git of a staging may take, in KiB (its pack windows above are kept small to fit). */
const GIT_MEMORY_KB = 1024 * 1024;

/** Stages `input`: its pack and summary, or a refusal in words for the agent. */
export async function stagePush(input: StageInput): Promise<Staged | { refused: string }> {
  const root = await mkdtemp(join(tmpdir(), "dispand-push-"));
  const repo = join(root, "repo.git");
  const deadline = Date.now() + PUSH_LIMITS.timeoutMs;
  const git = gitIn(root, input, deadline);
  try {
    await git(["init", "-q", "--bare", "--template=", repo], root);
    const bases = [...new Set([input.tip, input.defaultTip].filter((s): s is string => !!s))];
    // The host's tips, one commit deep, with their files: what a thin pack is completed against, and the summary's base.
    if (bases.length)
      await git(["fetch", "-q", "--depth", "1", "--no-tags", "--", input.remote, ...bases], repo, { refuse: "The host's branch couldn't be read: try again." });
    const packFile = join(root, "push.pack");
    await writeFile(packFile, input.pack, { mode: 0o600 });
    await git(["index-pack", "--stdin", "--fix-thin", "--fsck-objects", "--keep"], repo, {
      stdin: packFile,
      refuse: "The push's objects couldn't be read: fetch the branch, rebase onto it and push again.",
    });
    const type = (await git(["cat-file", "-t", input.newSha], repo, { refuse: "The push doesn't hold the commit it names." })).toString().trim();
    if (type !== "commit") throw new Refusal("The push doesn't name a commit.");
    const not = bases.map((b) => `^${b}`);
    // Every object of the new commits is here or on the host's tips: a merge of another branch, or a partial clone's
    // missing files, is refused, so what is approved is all of what lands.
    const missing = (await git(["rev-list", "--objects", "--missing=print", input.newSha, ...not], repo))
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("?"));
    if (missing.length)
      throw new Refusal("The push refers to objects Dispand doesn't have: fetch the branch, rebase onto it so it holds every file, and push again.");
    if (input.tip && !(await isAncestor(git, repo, input.tip, input.newSha)))
      throw new Refusal("The push isn't a fast-forward of the branch: fetch it, rebase onto it and push again.");
    // Every new file, in any of the new commits, not only the last one's: the host refuses a push holding one too large.
    const omitted = (
      await git(["rev-list", "--objects", `--filter=blob:limit=${PUSH_LIMITS.fileBytes + 1}`, "--filter-print-omitted", input.newSha, ...not], repo)
    )
      .toString()
      .split("\n")
      .some((l) => l.startsWith("~"));
    if (omitted) throw new Refusal("The push holds a file larger than 100 MiB, more than the host takes: keep large files out of the branch.");
    const commitCount = Number((await git(["rev-list", "--count", input.newSha, ...not], repo)).toString().trim());
    if (commitCount === 0) throw new Refusal("The push has no new commit.");
    if (commitCount > PUSH_LIMITS.commits)
      throw new Refusal(`The push has ${commitCount} new commits, more than ${PUSH_LIMITS.commits}: split the work into smaller pushes.`);
    const base = input.tip ?? (input.defaultTip && (await isAncestor(git, repo, input.defaultTip, input.newSha)) ? input.defaultTip : null);
    const summary = await summarize(git, repo, { newSha: input.newSha, not, base, commitCount });
    // Without what publishing fetches again (the tip, and the base): the pack holds the rest, whatever else was excluded here.
    const kept = [...new Set([input.tip, base].filter((b): b is string => !!b))].map((b) => `^${b}`);
    const pack = await git(["pack-objects", "--revs", "--stdout", "-q"], repo, { input: `${input.newSha}\n${kept.join("\n")}\n` });
    return { pack, summary, base };
  } catch (err) {
    if (err instanceof Refusal) return { refused: err.message };
    throw err;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type Git = (args: string[], cwd: string, o?: { stdin?: string; input?: string; refuse?: string }) => Promise<Buffer>;

const isAncestor = (git: Git, repo: string, ancestor: string, of: string) =>
  git(["merge-base", "--is-ancestor", ancestor, of], repo).then(
    () => true,
    () => false,
  );

async function summarize(
  git: Git,
  repo: string,
  { newSha, not, base, commitCount }: { newSha: string; not: string[]; base: string | null; commitCount: number },
): Promise<PushSummary> {
  const log = (await git(["log", "-z", `--max-count=${PUSH_LIMITS.summaryCommits}`, "--format=%H%x00%an%x00%s", newSha, ...not], repo)).toString("utf8");
  const fields = log.split("\0");
  const commits: PushSummary["commits"] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) commits.push({ sha: fields[i]!.trim(), author: fields[i + 1]!, subject: fields[i + 2]! });
  // From the base, else from nothing: a branch of its own history lists all it holds.
  const from = base ?? (await git(["hash-object", "-t", "tree", "--stdin"], repo, { input: "" })).toString().trim();
  const raw = (await git(["diff-tree", "-r", "-z", "-M", "--raw", "--no-commit-id", from, newSha], repo)).toString("utf8").split("\0");
  const numstat = (await git(["diff-tree", "-r", "-z", "-M", "--numstat", "--no-commit-id", from, newSha], repo)).toString("utf8").split("\0");
  const entries: { status: string; newMode: string; newBlob: string; path: string }[] = [];
  for (let i = 0; i < raw.length - 1;) {
    const [, newMode, , newBlob, status] = raw[i]!.slice(1).split(" ");
    const renamed = status!.startsWith("R") || status!.startsWith("C");
    entries.push({ status: status![0]!, newMode: newMode!, newBlob: newBlob!, path: raw[renamed ? i + 2 : i + 1]! });
    i += renamed ? 3 : 2;
  }
  const counts = new Map<string, [number | null, number | null]>();
  for (let i = 0; i < numstat.length - 1;) {
    const [added, removed, path] = numstat[i]!.split("\t");
    const n = (s: string | undefined) => (s === "-" || s === undefined ? null : Number(s));
    // A rename: the counts' line ends empty, then the old and the new path.
    if (path === "") {
      counts.set(numstat[i + 2]!, [n(added), n(removed)]);
      i += 3;
    } else {
      counts.set(path!, [n(added), n(removed)]);
      i += 1;
    }
  }
  const flags: PushSummary["flags"] = [];
  const blobs = entries.filter((e) => e.status !== "D" && SHA.test(e.newBlob) && e.newMode !== "160000");
  const sizes = new Map<string, number>();
  if (blobs.length) {
    const checked = (
      await git(["cat-file", "--batch-check=%(objectname) %(objectsize)"], repo, { input: blobs.map((b) => b.newBlob).join("\n") + "\n" })
    ).toString();
    for (const line of checked.split("\n")) {
      const [sha, size] = line.split(" ");
      if (sha && size) sizes.set(sha, Number(size));
    }
  }
  for (const e of entries) {
    if (e.path.startsWith(".github/workflows/") || e.path === ".gitlab-ci.yml") flags.push({ flag: "ci-config", path: e.path });
    if (e.status === "D") continue;
    if (e.newMode === "160000" || e.path === ".gitmodules") flags.push({ flag: "submodule", path: e.path });
    if (e.newMode === "120000") flags.push({ flag: "symlink", path: e.path });
    const size = sizes.get(e.newBlob) ?? 0;
    if (size > PUSH_LIMITS.fileBytes) throw new Refusal(`${e.path} is larger than 100 MiB, more than the host takes: keep large files out of the branch.`);
    if (size > PUSH_LIMITS.largeFile) flags.push({ flag: "large-file", path: e.path });
    else if (size < 200 && e.newMode !== "120000" && e.newMode !== "160000") {
      const head = await git(["cat-file", "blob", e.newBlob], repo);
      if (head.toString("latin1").startsWith("version https://git-lfs.github.com/spec/")) flags.push({ flag: "lfs-pointer", path: e.path });
    }
  }
  const files = entries.slice(0, PUSH_LIMITS.summaryFiles).map((e) => {
    const [added, removed] = counts.get(e.path) ?? [null, null];
    return { path: e.path, added, removed, status: (["A", "M", "D", "R", "T"].includes(e.status) ? e.status : "M") as PushSummary["files"][number]["status"] };
  });
  return { commits, commitCount, files, fileCount: entries.length, flags };
}

/** Git, run as `plugins/git.ts` runs it, with the host's credential in its environment (never on its command line). */
function gitIn(root: string, input: Pick<StageInput, "authorization" | "insecure">, deadline: number, signal?: AbortSignal): Git {
  const config = [
    "protocol.allow=never",
    "protocol.https.allow=always",
    ...(input.insecure ? ["protocol.http.allow=always", "protocol.file.allow=always"] : []),
    "http.followRedirects=false",
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "fetch.recurseSubmodules=false",
    "credential.helper=",
    "transfer.fsckObjects=true",
    // What git holds in memory to rebuild and pack objects, one thread at a time.
    "core.deltaBaseCacheLimit=64m",
    "core.bigFileThreshold=16m",
    "core.packedGitWindowSize=32m",
    "core.packedGitLimit=256m",
    "pack.windowMemory=256m",
    "pack.threads=1",
    "index.threads=1",
  ].flatMap((c) => ["-c", c]);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    LC_ALL: "C",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: ${input.authorization}`,
  };
  return (args, cwd, o = {}) =>
    new Promise((resolve, reject) => {
      // Under a hard memory limit where the system has one (Linux's `ulimit -v`): an object that inflates past it fails git, not the app.
      const child = spawn("/bin/sh", ["-c", `ulimit -v ${GIT_MEMORY_KB} 2>/dev/null; exec git "$@"`, "git", ...config, ...args], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      }); // NOSONAR: the operator's own PATH
      const out: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        signal?.removeEventListener("abort", stop);
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
        if (err) reject(err);
        else resolve(Buffer.concat(out));
      };
      const timer = setTimeout(() => finish(new Refusal("Staging the push took too long: push fewer changes at once.")), Math.max(0, deadline - Date.now()));
      // What it writes, measured as it goes: past the most, it stops.
      let measuring = false;
      const poll = setInterval(() => {
        if (measuring) return;
        measuring = true;
        void sizeOf(root, PUSH_LIMITS.diskBytes).then((size) => {
          measuring = false;
          if (size > PUSH_LIMITS.diskBytes) finish(new Refusal("The push, with the branch it builds on, is too large to stage: push fewer changes at once."));
        });
      }, 300);
      const stop = () => finish(new Refusal("The call was stopped."));
      if (signal?.aborted) stop();
      signal?.addEventListener("abort", stop, { once: true });
      child.stdout.on("data", (d: Buffer) => {
        size += d.length;
        if (size > MAX_OUTPUT) finish(new Refusal("The push is too large to stage: split the work into smaller pushes."));
        else out.push(d);
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (d: string) => {
        if (stderr.length < 16 * 1024) stderr += d;
      });
      child.on("error", () => finish(new Error("git couldn't start")));
      child.on("close", (code) => finish(code === 0 ? null : o.refuse ? new Refusal(o.refuse) : new GitFailed(args[0]!, stderr)));
      child.stdin.on("error", () => undefined);
      if (o.stdin)
        void open(o.stdin).then(
          (h) => h.createReadStream().pipe(child.stdin),
          () => child.stdin.end(),
        );
      else child.stdin.end(o.input ?? "");
    });
}

export type PublishInput = Pick<StageInput, "remote" | "authorization" | "insecure"> & {
  branch: string;
  /** The branch's tip on the host when it was staged, null for a new branch: the push lands only on it. */
  oldSha: string | null;
  base: string | null;
  newSha: string;
  pack: Uint8Array;
  /** The call's: once it aborts, nothing more is sent. */
  signal?: AbortSignal;
};

/**
 * Sends a staged push to the host: the staged objects, with the host's tips they build on, pushed as `newSha` to the branch
 * only while the branch is still at `oldSha` (or still absent), so exactly what was approved lands, or nothing does.
 */
export async function publishPack(input: PublishInput): Promise<{ ok: true } | { refused: string; lost?: true }> {
  const root = await mkdtemp(join(tmpdir(), "dispand-publish-"));
  const repo = join(root, "repo.git");
  const git = gitIn(root, input, Date.now() + PUSH_LIMITS.timeoutMs, input.signal);
  let pushing = false;
  try {
    await git(["init", "-q", "--bare", "--template=", repo], root);
    const bases = [...new Set([input.oldSha, input.base].filter((s): s is string => !!s))];
    if (bases.length)
      await git(["fetch", "-q", "--depth", "1", "--no-tags", "--", input.remote, ...bases], repo, {
        refuse: "The branch it built on isn't on the host any more: fetch, rebase and push again.",
      });
    const packFile = join(root, "staged.pack");
    await writeFile(packFile, input.pack, { mode: 0o600 });
    await git(["index-pack", "--stdin", "--fsck-objects"], repo, { stdin: packFile, refuse: "The staged push couldn't be read: push it again." });
    const ref = `refs/heads/${input.branch}`;
    pushing = true;
    await git(["push", "-q", "--no-verify", `--force-with-lease=${ref}:${input.oldSha ?? ""}`, "--", input.remote, `${input.newSha}:${ref}`], repo);
    return { ok: true };
  } catch (err) {
    // Stopped or timed out while pushing: the host may have taken it before git heard back.
    if (err instanceof Refusal) return { refused: err.message, ...(pushing ? { lost: true as const } : {}) };
    // A failure git doesn't explain may come after the host took the push: nobody knows whether it landed.
    if (err instanceof GitFailed && err.command === "push")
      return { refused: pushRefusal(err.stderr), ...(unexplained(err.stderr) ? { lost: true as const } : {}) };
    throw err;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Why the host refused a push, in words for the agent: never the host's own text, which may hold anything. */
function pushRefusal(stderr: string): string {
  if (/stale info|fetch first|non-fast-forward|already exists/i.test(stderr))
    return "The branch changed on the host since this push was staged: fetch it, rebase onto it and push again.";
  if (/protected branch|GH006|GH013|rule violations/i.test(stderr))
    return "The host refused the push: the branch is protected or a repository rule forbids it.";
  if (/workflow/i.test(stderr)) return "The host refused the push: the tool's token may not change workflow files.";
  if (/permission|denied|403|not found|authentication/i.test(stderr)) return "The host refused the push: the tool's account can't push to this repository.";
  return "The host refused the push.";
}
const unexplained = (stderr: string) => pushRefusal(stderr) === "The host refused the push.";
