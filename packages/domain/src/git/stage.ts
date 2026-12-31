import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createReadStream, type ReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isCheckFile, scriptsChanged, scriptsOf } from "./check-files.ts";
import { logError } from "../log.ts";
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
  staged: 10,
  /** What the card lists, then "and N more". */
  summaryCommits: 200,
  summaryFiles: 1000,
  /** A push's body, to arrive whole: read before it takes a slot, in room kept for it (`inBodyRoom`). */
  uploadMs: 5 * 60 * 1000,
  /** A package.json read for its scripts, and all of a push's together: past either, one counts as changed unread. */
  manifest: 256 * 1024,
  manifests: 4 * 1024 * 1024,
  /** Everything one staging may take. */
  timeoutMs: 5 * 60 * 1000,
  /** What its git may write on disk: the host's tips, the pack, the kept pack. */
  diskBytes: 1024 * 1024 * 1024,
};

/** Stagings and publications at once, for the install: each runs git on up to 100 MiB, and holds its pack (read before, `uploadMs`). */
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

/** Push bodies held at once, for the install, in bytes as each announces itself: two of the largest, one a workspace. */
const BODIES_AT_ONCE = 2;
let held = 0;
const heldBy = new Map<string, number>();

/** Runs `work` with `bytes` of room for a push's body, from the time it starts arriving until it is let go; null when there isn't. */
export async function inBodyRoom<T>(workspaceId: string, bytes: number, work: () => Promise<T>): Promise<T | null> {
  const largest = PUSH_LIMITS.packBytes + 1024 * 1024;
  const mine = heldBy.get(workspaceId) ?? 0;
  if (held + bytes > BODIES_AT_ONCE * largest || mine + bytes > largest) return null;
  held += bytes;
  heldBy.set(workspaceId, mine + bytes);
  try {
    return await work();
  } finally {
    held -= bytes;
    const left = (heldBy.get(workspaceId) ?? bytes) - bytes;
    if (left > 0) heldBy.set(workspaceId, left);
    else heldBy.delete(workspaceId);
  }
}

/** `in-history`: changed in a new commit, not in the result, so its content lands in the branch's history only. */
export type PushFlag = "ci-config" | "submodule" | "large-file" | "symlink" | "lfs-pointer" | "in-history" | "check";
export type PushSummary = {
  commits: { sha: string; subject: string; author: string }[];
  /** All the new commits, past what `commits` lists. */
  commitCount: number;
  /** `from`: a renamed file's old path. */
  files: { path: string; from?: string; added: number | null; removed: number | null; status: "A" | "M" | "D" | "R" | "T" }[];
  fileCount: number;
  flags: { flag: PushFlag; path: string }[];
  /** A new branch grown from another branch than the default one: that branch, whose changes it carries too. */
  from?: string;
  /**
   * A branch whose history was rewritten (`StageInput.replacing`): the commit it replaces and how many commits that one had
   * past the branch it merges into, which that branch is (its commits and files above count from it), and the files whose
   * changes differ from the replaced commit's; none when it is the same changes on a newer base.
   */
  replaces?: { sha: string; commits: number; onto: string; differs: string[] };
  /** Staged for the repository's default branch, by an agent a person let push there (`git/push.ts`). */
  defaultBranch?: true;
};

export type StageInput = {
  /** The repository on the host, `https://host/owner/name.git`. */
  remote: string;
  /** As git sends it to the host (`Basic …`). */
  authorization: string;
  /** The branch's tip on the host now, null for a new branch; and the default branch's, a new branch's likely base. */
  tip: string | null;
  defaultTip: string | null;
  /** Every branch the host advertised, and its tip: the only commits a thin pack may build on past those two (`stagePush`). */
  advertised: { branch: string; sha: string }[];
  newSha: string;
  pack: Uint8Array;
  /**
   * The branch may be replaced by a push that isn't a fast-forward of it (`git/push.ts` decides): the branch it merges into,
   * its tip, and where the replaced commit grew from it, with how many commits it had past it. Without it, a push must be one.
   */
  replacing?: { onto: string; ontoTip: string | null; oldBase: string; oldCommits: number };
  /** Why the branch may not be replaced, when a push isn't a fast-forward of it and that isn't only because it must be one. */
  notReplaced?: string;
  /** The paths the Job's check command names (`commandPaths`): flagged with the tests and what runs them (`check`). */
  checkPaths?: string[];
  /** Tests only: a host on plain http, or a local path. */
  insecure?: boolean;
};

export type Staged = { pack: Buffer; summary: PushSummary; base: string | null };

class Refusal extends Error {}
/** Git's own words stay here: they may name local paths. Read only to tell what the host answered. */
class GitFailed extends Error {
  override name = "GitFailed";
  constructor(
    readonly command: string,
    readonly stderr: string,
  ) {
    super(`git ${command} failed`);
  }
}

/** Which step of a staging failed, for its log: the git command (one of ours, never git's words), else the staging itself. */
export const stagingStep = (err: unknown): string => (err instanceof GitFailed ? `git ${err.command}` : "staging");
const SHA = /^[0-9a-f]{40}$/;
/** What git may write out: the kept pack, completed, may pass the pushed one a little. */
const MAX_OUTPUT = 128 * 1024 * 1024;
/** What the card keeps of a commit's subject and author name, and the longest path it shows (`summarize`). */
const MAX_SUBJECT = 300;
const MAX_AUTHOR = 100;
const MAX_PATH = 1024;
// Never between the two halves of a character: a lone one is refused when the summary is stored.
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : text);
/** The most commits a thin pack may build on past the host's tips it was told of (`stagePush`). */
const MAX_MORE_BASES = 16;
const UNACCOUNTED = "The push refers to objects Dispand doesn't have: fetch the branch, rebase onto it so it holds every file, and push again.";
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
    const r = input.replacing;
    const bases = [...new Set([input.tip, input.defaultTip, r?.ontoTip, r?.oldBase].filter((s): s is string => !!s))];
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
    const missingFrom = async (have: string[]) =>
      (await git(["rev-list", "--objects", "--missing=print", input.newSha, ...have.map((b) => `^${b}`)], repo))
        .toString()
        .split("\n")
        .filter((l) => l.startsWith("?"))
        .map((l) => l.slice(1).trim());
    // A thin pack builds on any branch the host advertised: a new branch from another one than the default, say. The
    // commits it names but doesn't hold are fetched too, one commit deep, as the tips were.
    let missing = await missingFrom(bases);
    // Only a branch tip the host advertises cuts the review short: a commit it still serves by its id alone (a deleted
    // branch's) is no base, so what it holds stays missing and the push is refused.
    const tips = missing.filter((m) => SHA.test(m) && input.advertised.some((a) => a.sha === m));
    const more = tips.length <= MAX_MORE_BASES ? tips : [];
    if (more.length) {
      await git(["fetch", "-q", "--depth", "1", "--no-tags", "--", input.remote, ...more], repo, { refuse: UNACCOUNTED });
      missing = await missingFrom([...bases, ...more]);
    }
    // Every object of the new commits is here or on the host: a partial clone's missing files are refused, so what is
    // approved is all of what lands.
    if (missing.length) throw new Refusal(UNACCOUNTED);
    const replaced = !!input.tip && !(await isAncestor(git, repo, input.tip, input.newSha));
    if (replaced && !r) throw new Refusal(input.notReplaced ?? "The push isn't a fast-forward of the branch: fetch it, rebase onto it and push again.");
    // Replacing it: it must build on the tip of the branch it merges into, and what lands counts from there alone, never from
    // the commit it replaces nor from another branch, so the card's base is the one it names.
    if (replaced && !(r!.ontoTip && (await isAncestor(git, repo, r!.ontoTip, input.newSha))))
      throw new Refusal(`The push doesn't build on ${r!.onto} as it is now: rebase it onto ${r!.onto} and push again.`);
    const counted = replaced ? [r!.ontoTip!] : [input.tip, input.defaultTip, ...more];
    const not = [...new Set(counted.filter((b): b is string => !!b))].map((b) => `^${b}`);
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
    // What the card counts from: the branch's tip, else the first of what it grew from (the default branch first); replacing
    // it, the tip of the branch it merges into.
    let base = replaced ? r!.ontoTip : input.tip;
    for (const from of input.tip ? [] : [input.defaultTip, ...more])
      if (from && (await isAncestor(git, repo, from, input.newSha))) {
        base = from;
        break;
      }
    const summary = await summarize(git, repo, { newSha: input.newSha, not, base, commitCount, named: input.checkPaths ?? [] });
    if (replaced)
      summary.replaces = {
        sha: input.tip!,
        commits: r!.oldCommits,
        onto: r!.onto,
        differs: await differs(git, repo, [r!.oldBase, input.tip!], [base!, input.newSha]),
      };
    // Grown from another branch than the default: the card names it, and flags the CI configuration it carries from it,
    // which would run on the new branch though no commit of the push changed it.
    if ((!input.tip || replaced) && base && input.defaultTip && base !== input.defaultTip) {
      summary.from = replaced ? r!.onto : (input.advertised.find((a) => a.sha === base)?.branch ?? base);
      const carried = (await git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", input.defaultTip, base], repo)).toString("utf8").split("\0");
      for (const path of carried.filter((path) => isCiConfig(path)))
        if (!summary.flags.some((f) => f.flag === "ci-config" && f.path === path)) summary.flags.push({ flag: "ci-config", path });
      if (summary.flags.length > PUSH_LIMITS.summaryFiles)
        throw new Refusal(`The push has more than ${PUSH_LIMITS.summaryFiles} files to look at twice: split the work into smaller pushes.`);
    }
    // Without what publishing fetches again (the tip, and the base): the pack holds the rest, whatever else was excluded here.
    const kept = [...new Set([input.tip, base].filter((b): b is string => !!b))].map((b) => `^${b}`);
    const pack = await git(["pack-objects", "--revs", "--stdout", "-q"], repo, { input: `${input.newSha}\n${kept.join("\n")}\n` });
    return { pack, summary, base };
  } catch (err) {
    if (err instanceof Refusal) return { refused: err.message };
    throw err;
  } finally {
    // A cleanup that fails leaves a temp folder, never the push refused: what was staged is staged.
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => logError("git push staging not removed", err));
  }
}

type Git = (args: string[], cwd: string, o?: { stdin?: string; input?: string; refuse?: string }) => Promise<Buffer>;

const isCiConfig = (path: string) => path.startsWith(".github/workflows/") || path === ".gitlab-ci.yml";

/** A `--raw` record's status line: modes, objects and a status, then its path(s) as the records after it. */
const RAW = /^:[0-7]{6} [0-7]{6} [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z][0-9]{0,3}$/;
const UNREAD = "The push's changed files couldn't all be read for the card: nothing was staged.";

/**
 * Each file's changes between two commits, as a rebase keeps them: without blob ids but for a binary file, whose diff shows
 * no content, so its new content's id stands for it.
 */
async function changesByFile(git: Git, repo: string, [from, to]: [string, string]): Promise<Map<string, string>> {
  const out = (await git(["diff", "--no-color", "--no-ext-diff", "--no-renames", "--no-textconv", "--full-index", "-U3", from, to], repo)).toString("latin1");
  const files = new Map<string, string>();
  for (const part of out.split(/^(?=diff --git )/m).filter(Boolean)) {
    const [head, ...lines] = part.split("\n");
    const binary = lines.some((l) => l.startsWith("Binary files ") || l === "GIT binary patch");
    files.set(
      head!,
      lines
        // A hunk keeps its line numbers: the same edit at another place of a file is another change. Moved by a change of the base
        // above it, it reads as changed too, which only asks to read it again.
        .map((l) => (l.startsWith("index ") ? (binary ? l.slice(l.indexOf("..")) : null) : l))
        .filter((l) => l !== null)
        .join("\n"),
    );
  }
  return files;
}

/** The paths whose changes differ between the replaced range and the new one; none when the push is the same changes rebased. */
async function differs(git: Git, repo: string, old: [string, string], now: [string, string]): Promise<string[]> {
  const [before, after] = [await changesByFile(git, repo, old), await changesByFile(git, repo, now)];
  const heads = [...new Set([...before.keys(), ...after.keys()])].filter((h) => before.get(h) !== after.get(h));
  // `diff --git a/<path> b/<path>`: its new path, as the card lists files.
  return heads.slice(0, PUSH_LIMITS.summaryFiles).map((h) => h.slice(h.indexOf(" b/") + 3));
}

const isAncestor = (git: Git, repo: string, ancestor: string, of: string) =>
  git(["merge-base", "--is-ancestor", ancestor, of], repo).then(
    () => true,
    () => false,
  );

/** The text of each package.json blob up to `PUSH_LIMITS.manifest` bytes, and all of them up to `PUSH_LIMITS.manifests`, in two gits. */
async function manifestTexts(git: Git, repo: string, blobs: string[]): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  const asked = [...new Set(blobs.filter((b) => SHA.test(b) && !/^0+$/.test(b)))];
  if (!asked.length) return texts;
  const checked = (await git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], repo, { input: asked.join("\n") + "\n" }))
    .toString()
    .split("\n");
  let total = 0;
  const wanted = asked.filter((_, i) => {
    const [, type, size] = (checked[i] ?? "").split(" ");
    const n = Number(size);
    if (type !== "blob" || !(n <= PUSH_LIMITS.manifest) || total + n > PUSH_LIMITS.manifests) return false;
    total += n;
    return true;
  });
  if (!wanted.length) return texts;
  const out = await git(["cat-file", "--batch"], repo, { input: wanted.join("\n") + "\n" });
  for (let at = 0; at < out.length;) {
    const end = out.indexOf(10, at);
    const [sha, , size] = out.subarray(at, end).toString("latin1").split(" ");
    const length = Number(size);
    texts.set(sha!, out.subarray(end + 1, end + 1 + length).toString("utf8"));
    at = end + 1 + length + 1;
  }
  return texts;
}

async function summarize(
  git: Git,
  repo: string,
  { newSha, not, base, commitCount, named }: { newSha: string; not: string[]; base: string | null; commitCount: number; named: string[] },
): Promise<PushSummary> {
  const log = (await git(["log", "-z", `--max-count=${PUSH_LIMITS.summaryCommits}`, "--format=%H%x00%an%x00%s", newSha, ...not], repo)).toString("utf8");
  const fields = log.split("\0");
  const commits: PushSummary["commits"] = [];
  // A subject or a name past its cap is cut on the card: the commits land as they are, and their sha names them whole.
  for (let i = 0; i + 2 < fields.length; i += 3)
    commits.push({ sha: fields[i]!.trim(), author: cut(fields[i + 1]!, MAX_AUTHOR), subject: cut(fields[i + 2]!, MAX_SUBJECT) });
  // From the base, else from nothing: a branch of its own history lists all it holds.
  const from = base ?? (await git(["hash-object", "-t", "tree", "--stdin"], repo, { input: "" })).toString().trim();
  const raw = (await git(["diff-tree", "-r", "-z", "-M", "--raw", "--no-commit-id", from, newSha], repo)).toString("utf8").split("\0");
  const numstat = (await git(["diff-tree", "-r", "-z", "-M", "--numstat", "--no-commit-id", from, newSha], repo)).toString("utf8").split("\0");
  const entries: { status: string; newMode: string; oldBlob: string; newBlob: string; path: string; from?: string }[] = [];
  for (let i = 0; i < raw.length - 1;) {
    if (!RAW.test(raw[i]!) || raw[i + 1] === undefined) throw new Refusal(UNREAD);
    const [, newMode, oldBlob, newBlob, status] = raw[i]!.slice(1).split(" ") as [string, string, string, string, string];
    const renamed = status.startsWith("R") || status.startsWith("C");
    entries.push({ status: status[0]!, newMode, oldBlob, newBlob, path: raw[renamed ? i + 2 : i + 1]!, ...(renamed ? { from: raw[i + 1]! } : {}) });
    i += renamed ? 3 : 2;
  }
  // Each file's line counts, in the order `--raw` listed it: a path may hold tabs, so a line splits at its first two only, and
  // a rename's ends empty before its old and new paths. A record that doesn't match its file stages nothing.
  const counts = entries.map(() => [null, null] as [number | null, number | null]);
  const n = (s: string) => (s === "-" ? null : Number(s));
  let at = 0;
  for (const [i, e] of entries.entries()) {
    const line = numstat[at] ?? "";
    const first = line.indexOf("\t");
    const second = first < 0 ? -1 : line.indexOf("\t", first + 1);
    const path = second < 0 ? null : line.slice(second + 1);
    const matches = e.from ? path === "" && numstat[at + 1] === e.from && numstat[at + 2] === e.path : path === e.path;
    if (!matches) throw new Refusal(UNREAD);
    counts[i] = [n(line.slice(0, first)), n(line.slice(first + 1, second))];
    at += e.from ? 3 : 1;
  }
  if (at !== numstat.length - 1) throw new Refusal(UNREAD);
  // The flags read every new commit, not only the result: what a commit adds and a later one removes still lands in the
  // branch's history (`--no-renames`: a renamed file is its old path removed and its new one added, both read).
  const history = (await git(["log", "-z", "--raw", "--no-renames", "--no-abbrev", "--diff-merges=first-parent", "--format=", newSha, ...not], repo))
    .toString("utf8")
    .split("\0");
  const changes: { status: string; newMode: string; oldBlob: string; newBlob: string; path: string }[] = [];
  for (let i = 0; i + 1 < history.length; i += 2) {
    const head = history[i]!.replace(/^\n+/, "");
    if (!head.startsWith(":")) break;
    const [, newMode, oldBlob, newBlob, status] = head.slice(1).split(" ");
    changes.push({ status: status![0]!, newMode: newMode!, oldBlob: oldBlob!, newBlob: newBlob!, path: history[i + 1]! });
  }
  // And the result itself, against the base: what a merge brings in from another parent is in no first-parent diff.
  const result = entries.flatMap((e) => [
    { status: e.status, newMode: e.newMode, oldBlob: e.oldBlob, newBlob: e.newBlob, path: e.path },
    ...(e.from ? [{ status: "D", newMode: "000000", oldBlob: e.oldBlob, newBlob: "", path: e.from }] : []),
  ]);
  const read = [...changes.map((e) => ({ ...e, history: true })), ...result.map((e) => ({ ...e, history: false }))];
  const blobs = [...new Set(read.filter((e) => e.status !== "D" && SHA.test(e.newBlob) && e.newMode !== "160000").map((e) => e.newBlob))];
  const sizes = new Map<string, number>();
  if (blobs.length) {
    const checked = (await git(["cat-file", "--batch-check=%(objectname) %(objectsize)"], repo, { input: blobs.join("\n") + "\n" })).toString();
    for (const line of checked.split("\n")) {
      const [sha, size] = line.split(" ");
      if (sha && size) sizes.set(sha, Number(size));
    }
  }
  // Content a commit wrote that neither the result nor the base holds at that path, an earlier version of a file the
  // result keeps included: it lands in the history only.
  // A path with a line break can't be asked one per line: it stays unheld, so flagged, never hidden.
  const paths = [...new Set(changes.filter((e) => e.status !== "D" && !e.path.includes("\n")).map((e) => e.path))];
  const held = new Set<string>();
  if (paths.length) {
    const revs = [newSha, ...(base ? [base] : [])];
    const asked = paths.flatMap((path) => revs.map((r) => `${r}:${path}`));
    const answered = (await git(["cat-file", "--batch-check=%(objectname)"], repo, { input: asked.join("\n") + "\n" })).toString().split("\n");
    asked.forEach((a, i) => {
      if (SHA.test(answered[i] ?? "")) held.add(`${a.slice(a.indexOf(":") + 1)}\0${answered[i]}`);
    });
  }
  // Every file smaller than an LFS pointer may be (Git LFS's own limit: under 1024 bytes) read once, in one git.
  const small = [
    ...new Set(
      read.filter((e) => e.status !== "D" && e.newMode !== "120000" && e.newMode !== "160000" && (sizes.get(e.newBlob) ?? 1024) < 1024).map((e) => e.newBlob),
    ),
  ];
  const pointers = new Set<string>();
  if (small.length) {
    const out = await git(["cat-file", "--batch"], repo, { input: small.join("\n") + "\n" });
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at);
      const [sha, , size] = out.subarray(at, end).toString("latin1").split(" ");
      const length = Number(size);
      if (
        out
          .subarray(end + 1, end + 1 + length)
          .toString("latin1")
          .startsWith("version https://git-lfs.github.com/spec/")
      )
        pointers.add(sha!);
      at = end + 1 + length + 1;
    }
  }
  const flagged = new Map<string, PushSummary["flags"][number]>();
  const flag = (f: PushFlag, path: string) => flagged.set(`${f}\0${path}`, { flag: f, path });
  for (const e of read) {
    if (isCiConfig(e.path)) flag("ci-config", e.path);
    // By name only: a hint that the tests or what runs them changed, never a proof they didn't.
    if (isCheckFile(e.path, named)) flag("check", e.path);
    if (e.history && e.status !== "D" && !held.has(`${e.path}\0${e.newBlob}`)) flag("in-history", e.path);
    if (e.status === "D") continue;
    if (e.newMode === "160000" || e.path === ".gitmodules") flag("submodule", e.path);
    if (e.newMode === "120000") flag("symlink", e.path);
    const size = sizes.get(e.newBlob) ?? 0;
    if (size > PUSH_LIMITS.fileBytes) throw new Refusal(`${e.path} is larger than 100 MiB, more than the host takes: keep large files out of the branch.`);
    if (size > PUSH_LIMITS.largeFile) flag("large-file", e.path);
    else if (pointers.has(e.newBlob)) flag("lfs-pointer", e.path);
  }
  // A package.json decides what a check runs only through its scripts: flagged when a commit or the result changes them.
  const manifests = read.filter((e) => e.path === "package.json" || e.path.endsWith("/package.json"));
  const texts = await manifestTexts(
    git,
    repo,
    manifests.flatMap((e) => [e.oldBlob, e.newBlob]),
  );
  // No blob is no file, so no scripts; one not read (too big, past the total, or not a blob) counts as changed.
  const textOf = (blob: string) => (!blob || /^0+$/.test(blob) ? null : (texts.get(blob) ?? ""));
  // Each blob's scripts read once, however often it appears.
  const scripts = new Map<string, string | null>();
  const scriptsAt = (blob: string) => (scripts.has(blob) ? scripts.get(blob)! : (scripts.set(blob, scriptsOf(textOf(blob))), scripts.get(blob)!));
  for (const e of manifests) if (scriptsChanged(scriptsAt(e.oldBlob), scriptsAt(e.newBlob))) flag("check", e.path);
  // Every flag is on the card, or the push is refused: none is cut.
  if (flagged.size > PUSH_LIMITS.summaryFiles)
    throw new Refusal(`The push has more than ${PUSH_LIMITS.summaryFiles} files to look at twice: split the work into smaller pushes.`);
  const flags = [...flagged.values()];
  // A path is never cut: the card names each file as it lands, so a longer one is refused.
  const long = [...entries.flatMap((e) => (e.from ? [e.path, e.from] : [e.path])), ...changes.map((e) => e.path)].find((p) => p.length > MAX_PATH);
  if (long) throw new Refusal(`The push has a path longer than ${MAX_PATH} characters (${long.slice(0, 60)}…): shorten it.`);
  const files = entries.slice(0, PUSH_LIMITS.summaryFiles).map((e, i) => {
    const [added, removed] = counts[i]!;
    const status = (["A", "M", "D", "R", "T"].includes(e.status) ? e.status : e.status === "C" ? "A" : "M") as PushSummary["files"][number]["status"];
    return { path: e.path, ...(e.from && status === "R" ? { from: e.from } : {}), added, removed, status };
  });
  return { commits, commitCount, files, fileCount: entries.length, flags };
}

/** Git, run as `plugins/git.ts` runs it, with the host's credential in its environment (never on its command line). */
/** Git's settings for the server's own git: no hooks, no other protocol, no maintenance, and its memory and packing bounded. */
function gitConfig(insecure = false): string[] {
  return [
    "protocol.allow=never",
    "protocol.https.allow=always",
    ...(insecure ? ["protocol.http.allow=always", "protocol.file.allow=always"] : []),
    "http.followRedirects=false",
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    // No maintenance after a fetch: git would run it detached, out of the call's limits, in the folder being removed.
    "maintenance.auto=false",
    "gc.auto=0",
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
}

/**
 * The server's own git, run as `gitIn` runs it (its settings, its memory limit, in a process group of its own) for a command
 * whose output streams: `git upload-pack` serving a check (`staged-serve.ts`). Nothing of the tool's credential is in it.
 */
export function streamingGit(root: string, args: string[]): ChildProcessByStdio<Writable, Readable, null> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" };
  return spawn("/bin/sh", ["-c", `ulimit -v ${GIT_MEMORY_KB} 2>/dev/null; exec git "$@"`, "git", ...gitConfig(false), ...args], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  }); // NOSONAR: the operator's own PATH
}

function gitIn(root: string, input: Pick<StageInput, "authorization" | "insecure">, deadline: number, signal?: AbortSignal): Git {
  const config = gitConfig(input.insecure);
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
      let file: ReadStream | undefined;
      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        file?.destroy();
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
      // The file stream owns its file: however git ends (early, killed, never started), the pipeline or `finish` closes it.
      if (o.stdin) {
        file = createReadStream(o.stdin);
        pipeline(file, child.stdin).catch(() => undefined);
      } else child.stdin.end(o.input ?? "");
    });
}

/** One branch of a publication: its staged pack, pushed as `newSha` only while the branch is still at `oldSha` (or still absent). */
export type PublishedBranch = {
  branch: string;
  /** The branch's tip on the host when it was staged, null for a new branch: the push lands only on it. */
  oldSha: string | null;
  base: string | null;
  newSha: string;
  /** Its staged pack, read when it is indexed; null once it is gone. */
  pack: () => Promise<Uint8Array | null>;
};

export type PublishInput = Pick<StageInput, "remote" | "authorization" | "insecure"> & {
  branches: PublishedBranch[];
  /** The call's: once it aborts, nothing more is sent. */
  signal?: AbortSignal;
};

/**
 * Sends staged pushes to the host: their objects, with the host's tips they build on, in one atomic push of every branch,
 * each only while it is still at its `oldSha` (or still absent), so exactly what was approved lands, or nothing does.
 */
export async function publishPack(input: PublishInput): Promise<{ ok: true } | { refused: string; lost?: true }> {
  const root = await mkdtemp(join(tmpdir(), "dispand-publish-"));
  const repo = join(root, "repo.git");
  const git = gitIn(root, input, Date.now() + PUSH_LIMITS.timeoutMs, input.signal);
  let pushing = false;
  try {
    await stagedObjects(git, root, repo, input);
    const leases = input.branches.map((b) => `--force-with-lease=refs/heads/${b.branch}:${b.oldSha ?? ""}`);
    const refs = input.branches.map((b) => `${b.newSha}:refs/heads/${b.branch}`);
    pushing = true;
    // Atomic: the host takes every branch or none, so a stack never lands in part.
    await git(["push", "-q", "--no-verify", ...(refs.length > 1 ? ["--atomic"] : []), ...leases, "--", input.remote, ...refs], repo);
    return { ok: true };
  } catch (err) {
    // Stopped or timed out while pushing: the host may have taken it before git heard back.
    if (err instanceof Refusal) return { refused: err.message, ...(pushing ? { lost: true as const } : {}) };
    // A failure git doesn't explain may come after the host took the push: nobody knows whether it landed.
    if (err instanceof GitFailed && err.command === "push")
      return unexplained(err.stderr)
        ? { refused: pushRefusal(err.stderr), lost: true as const }
        : { refused: refusedBranch(input.branches, err.stderr) + pushRefusal(err.stderr) };
    throw err;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Which branch of a stack the host refused, by the names Dispand gave it (the others fail as "atomic push failed"). */
function refusedBranch(branches: PublishedBranch[], stderr: string): string {
  if (branches.length < 2) return "";
  const lines = stderr.split("\n").filter((l) => l.includes("!") && !l.includes("atomic push failed"));
  const failed = branches.filter((b) => lines.some((l) => l.includes(`-> ${b.branch} (`)));
  return failed.length ? `Nothing was pushed, because of ${failed.map((b) => b.branch).join(", ")}. ` : "Nothing was pushed. ";
}

/** The staged objects of `branches` in a new bare repository `repo` under `root`, with the host's commits they build on (fetched, one deep). */
async function stagedObjects(git: Git, root: string, repo: string, input: { remote: string; branches: PublishedBranch[] }): Promise<void> {
  await git(["init", "-q", "--bare", "--template=", repo], root);
  const bases = [...new Set(input.branches.flatMap((b) => [b.oldSha, b.base]).filter((s): s is string => !!s))];
  if (bases.length)
    await git(["fetch", "-q", "--depth", "1", "--no-tags", "--", input.remote, ...bases], repo, {
      refuse: "The branch it built on isn't on the host any more: fetch, rebase and push again.",
    });
  for (const [i, b] of input.branches.entries()) {
    const packFile = join(root, `staged-${i}.pack`);
    const pack = await b.pack();
    if (!pack)
      throw new Refusal(input.branches.length > 1 ? `The staged push of ${b.branch} is gone: push it again.` : "The staged push is gone: push it again.");
    await writeFile(packFile, pack, { mode: 0o600 });
    await git(["index-pack", "--stdin", "--fsck-objects"], repo, { stdin: packFile, refuse: "The staged push couldn't be read: push it again." });
  }
}

/**
 * A staged push as a bare repository in `root` (`root/repo.git`), its branch at the staged commit, for a check to fetch
 * (`git/staged-serve.ts`): built as `publishPack` builds it, and nothing is sent.
 */
export async function stagedRepository(
  input: Omit<PublishInput, "branches"> & { root: string; branch: PublishedBranch },
): Promise<string | { refused: string }> {
  const repo = join(input.root, "repo.git");
  const git = gitIn(input.root, input, Date.now() + PUSH_LIMITS.timeoutMs, input.signal);
  try {
    await stagedObjects(git, input.root, repo, { remote: input.remote, branches: [input.branch] });
    await git(["update-ref", `refs/heads/${input.branch.branch}`, input.branch.newSha], repo);
    return repo;
  } catch (err) {
    if (err instanceof Refusal) return { refused: err.message };
    if (err instanceof GitFailed) return { refused: "The staged push couldn't be read: push it again." };
    throw err;
  }
}

/** Why the host refused a push, in words for the agent: never the host's own text, which may hold anything. */
export function pushRefusal(stderr: string): string {
  if (/stale info|fetch first|non-fast-forward|already exists/i.test(stderr))
    return "The branch changed on the host since this push was staged: fetch it, rebase onto it and push again.";
  if (/protected branch|GH006|GH013|rule violations/i.test(stderr))
    return "The host refused the push: the branch is protected or a repository rule forbids it.";
  if (/workflow/i.test(stderr)) return "The host refused the push: the tool's token may not change workflow files.";
  if (/permission|denied|403|not found|authentication/i.test(stderr)) return "The host refused the push: the tool's account can't push to this repository.";
  return "The host refused the push.";
}
const unexplained = (stderr: string) => pushRefusal(stderr) === "The host refused the push.";
