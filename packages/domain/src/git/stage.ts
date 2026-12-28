import { spawn } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
};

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
const SHA = /^[0-9a-f]{40}$/;
/** What git may write out: the kept pack, completed, may pass the pushed one a little. */
const MAX_OUTPUT = 128 * 1024 * 1024;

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
function gitIn(root: string, input: StageInput, deadline: number): Git {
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
      const child = spawn("git", [...config, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true }); // NOSONAR: the operator's own PATH
      const out: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
        if (err) reject(err);
        else resolve(Buffer.concat(out));
      };
      const timer = setTimeout(() => finish(new Refusal("Staging the push took too long: push fewer changes at once.")), Math.max(0, deadline - Date.now()));
      child.stdout.on("data", (d: Buffer) => {
        size += d.length;
        if (size > MAX_OUTPUT) finish(new Refusal("The push is too large to stage: split the work into smaller pushes."));
        else out.push(d);
      });
      child.stderr.resume();
      child.on("error", () => finish(new Error("git couldn't start")));
      child.on("close", (code) => finish(code === 0 ? null : o.refuse ? new Refusal(o.refuse) : new Error(`git ${args[0]} failed`)));
      child.stdin.on("error", () => undefined);
      if (o.stdin)
        void open(o.stdin).then(
          (h) => h.createReadStream().pipe(child.stdin),
          () => child.stdin.end(),
        );
      else child.stdin.end(o.input ?? "");
    });
}
