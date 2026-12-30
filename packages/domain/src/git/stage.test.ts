import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { PUSH_LIMITS, stagePush, stagingStep } from "./stage.ts";

const ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Agent",
  GIT_AUTHOR_EMAIL: "agent@example.com",
  GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.com",
};

function git(cwd: string, args: string[], input?: string | Buffer): Buffer {
  const r = spawnSync("git", args, { cwd, env: { ...ENV, HOME: cwd }, input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout;
}
const sha = (cwd: string, rev: string) => git(cwd, ["rev-parse", rev]).toString().trim();

/** A host with `main` (two files), and a clone of it to work in. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "stage-"));
  onTestFinished(() => void spawnSync("/bin/rm", ["-rf", root]));
  const src = join(root, "src");
  git(root, ["init", "-q", "-b", "main", src]);
  writeFileSync(join(src, "README.md"), "hello\n");
  writeFileSync(join(src, "big.txt"), "line\n".repeat(5000));
  git(src, ["add", "."]);
  git(src, ["commit", "-qm", "first"]);
  git(root, ["clone", "-q", "--bare", src, join(root, "host.git")]);
  const work = join(root, "work");
  git(root, ["clone", "-q", join(root, "host.git"), work]);
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(work, path, ".."), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    git(work, ["add", "-A"]);
    git(work, ["commit", "-qm", message]);
    return sha(work, "HEAD");
  };
  // As git push makes it: thin, against what the host has.
  const thinPack = (newSha: string, against: string[]) =>
    git(work, ["pack-objects", "--thin", "--stdout", "--revs", "-q"], `${newSha}\n${against.map((a) => `^${a}`).join("\n")}\n`);
  const stage = (o: { tip: string | null; newSha: string; pack: Buffer; replacing?: Parameters<typeof stagePush>[0]["replacing"]; checkPaths?: string[] }) =>
    stagePush({
      remote: `file://${join(root, "host.git")}`,
      authorization: "Basic eA==",
      defaultTip: sha(work, "origin/main"),
      // As the host advertises them now.
      advertised: git(join(root, "host.git"), ["for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads"])
        .toString()
        .split("\n")
        .filter(Boolean)
        .map((l) => ({ branch: l.split(" ")[0]!, sha: l.split(" ")[1]! })),
      insecure: true,
      ...o,
    });
  return { root, work, commit, thinPack, stage, main: sha(work, "origin/main") };
}

test("every changed path of a push is on the card with its own line counts: names with tabs or a line break, beside a rename", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/names"]);
  s.commit("Odd names", { "\tlead.txt": "a\n", "mid\tdle.txt": "b\nc\n", "new\nline.txt": "d\ne\nf\n" });
  git(s.work, ["mv", "README.md", "docs.md"]);
  git(s.work, ["commit", "-qm", "Move"]);
  const head = sha(s.work, "HEAD");
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.fileCount).toBe(4);
  expect(staged.summary.files).toHaveLength(4);
  expect(staged.summary.files).toEqual(
    expect.arrayContaining([
      { path: "\tlead.txt", added: 1, removed: 0, status: "A" },
      { path: "mid\tdle.txt", added: 2, removed: 0, status: "A" },
      { path: "new\nline.txt", added: 3, removed: 0, status: "A" },
      { path: "docs.md", from: "README.md", added: 0, removed: 0, status: "R" },
    ]),
  );
});

test("a push that changes the tests or what runs them is flagged `check`, by file names only", async () => {
  const s = setup();
  s.commit("Scripts", { "package.json": '{"scripts":{"test":"vitest"},"version":"1"}\n', "web/package.json": '{"version":"1"}\n' });
  git(s.work, ["push", "-q", "origin", "HEAD:main"]);
  const main = sha(s.work, "HEAD");
  git(s.work, ["checkout", "-qb", "dispand/tests"]);
  s.commit("Change the tests", {
    "src/a.test.ts": "x\n",
    "tests/fixture.json": "{}\n",
    Makefile: "test:\n",
    "web/vitest.config.ts": "x\n",
    "scripts/check.sh": "x\n",
    "src/app.ts": "x\n",
    "package.json": '{"scripts":{"test":"vitest"},"version":"2"}\n',
    "web/package.json": '{"version":"1","scripts":{"test":"true"}}\n',
    // Past what is read for its scripts: counted as changed.
    "big/package.json": `{"scripts":{},"pad":"${"x".repeat(256 * 1024)}"}\n`,
  });
  // A script changed in one commit and put back in the next still lands in the history.
  s.commit("Change a script", { "api/package.json": '{"scripts":{"test":"true"}}\n' });
  const tip = s.commit("Put it back", { "api/package.json": "{}\n" });
  const staged = await s.stage({ tip: null, newSha: tip, pack: s.thinPack(tip, [main]), checkPaths: ["scripts/check.sh"] });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(
    staged.summary.flags
      .filter((f) => f.flag === "check")
      .map((f) => f.path)
      .sort((a, b) => a.localeCompare(b)),
  ).toEqual([
    "api/package.json",
    "big/package.json",
    "Makefile",
    "scripts/check.sh",
    "src/a.test.ts",
    "tests/fixture.json",
    "web/package.json",
    "web/vitest.config.ts",
  ]);
});

test("a staging git fails names its command for the log, never git's words, and git runs no maintenance of its own", async () => {
  const s = setup();
  const head = sha(s.work, "HEAD");
  const bin = mkdtempSync(join(s.root, "bin-"));
  // A git that notes how it was run, then fails.
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> "${join(bin, "args")}"\necho "fatal: /secret/path" >&2\nexit 1\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  onTestFinished(() => void (process.env.PATH = path));
  process.env.PATH = `${bin}:${path}`;
  const failed = await s.stage({ tip: null, newSha: head, pack: Buffer.alloc(0) }).catch((err: unknown) => err);
  expect(stagingStep(failed)).toBe("git init");
  expect(String(failed)).not.toContain("secret");
  expect(readFileSync(join(bin, "args"), "utf8")).toContain("maintenance.auto=false");
  expect(stagingStep(new Error("ENOENT"))).toBe("staging");
});

test("a new branch is staged from a thin pack: its commits, files and flags, and a pack that holds its objects", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/fix"]);
  s.commit("Fix the readme", { "README.md": "hello, world\n", "big.txt": "line\n".repeat(4999) + "changed\n" });
  const newSha = s.commit("Add CI", {
    ".github/workflows/ci.yml": "on: push\n",
    "data.bin": "version https://git-lfs.github.com/spec/v1\noid sha256:x\nsize 1\n",
    // A pointer with extension records, longer than a plain one.
    "ext.bin": `version https://git-lfs.github.com/spec/v1\next-0-foo sha256:${"a".repeat(64)}\next-1-bar sha256:${"b".repeat(64)}\noid sha256:${"c".repeat(64)}\nsize 12345\n`,
  });
  symlinkSync("README.md", join(s.work, "link"));
  git(s.work, ["add", "link"]);
  git(s.work, ["commit", "-qm", "Link"]);
  const head = sha(s.work, "HEAD");
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.base).toBe(s.main);
  expect(staged.summary.commitCount).toBe(3);
  expect(staged.summary.commits.map((c) => c.subject)).toEqual(["Link", "Add CI", "Fix the readme"]);
  expect(staged.summary.commits[1]).toMatchObject({ sha: newSha, author: "Agent" });
  expect(staged.summary.files).toEqual(
    expect.arrayContaining([
      { path: "README.md", added: 1, removed: 1, status: "M" },
      { path: ".github/workflows/ci.yml", added: 1, removed: 0, status: "A" },
    ]),
  );
  expect(staged.summary.flags).toEqual(
    expect.arrayContaining([
      { flag: "ci-config", path: ".github/workflows/ci.yml" },
      { flag: "lfs-pointer", path: "data.bin" },
      { flag: "lfs-pointer", path: "ext.bin" },
      { flag: "symlink", path: "link" },
    ]),
  );
  // The kept pack, with the host's objects, is the whole branch.
  const check = mkdtempSync(join(s.root, "check-"));
  git(check, ["init", "-q", "--bare"]);
  git(check, ["fetch", "-q", join(s.root, "host.git"), "main"]);
  git(check, ["index-pack", "--stdin"], staged.pack);
  git(check, ["fsck", "--connectivity-only", head]);
});

test("an update must fast-forward the host's real tip, hold every object, and stay within the limits", async () => {
  const s = setup();
  const one = s.commit("One", { "a.txt": "a\n" });
  // A push claiming an old tip the host doesn't have is the gateway's to refuse; here, a pack against the host's tip.
  const update = await s.stage({ tip: s.main, newSha: one, pack: s.thinPack(one, [s.main]) });
  expect(update).toMatchObject({ base: s.main, summary: { commitCount: 1 } });

  // The host moved on: the push is no fast-forward of it.
  const other = join(s.root, "other");
  git(s.root, ["clone", "-q", join(s.root, "host.git"), other]);
  writeFileSync(join(other, "b.txt"), "b\n");
  git(other, ["add", "."]);
  git(other, ["commit", "-qm", "Theirs"]);
  git(other, ["push", "-q", "origin", "main"]);
  const moved = sha(other, "HEAD");
  expect(await s.stage({ tip: moved, newSha: one, pack: s.thinPack(one, [s.main]) })).toEqual({
    refused: expect.stringContaining("isn't a fast-forward"),
  });

  // A pack that lacks an object it needs (as a partial clone's would).
  const two = s.commit("Two", { "c.txt": "c\n" });
  const partial = git(s.work, ["pack-objects", "--stdout", "-q"], `${two}\n${sha(s.work, `${two}^{tree}`)}\n`);
  expect(await s.stage({ tip: s.main, newSha: two, pack: partial })).toEqual({ refused: expect.stringContaining("objects Dispand doesn't have") });
  // Bytes that aren't a pack.
  expect(await s.stage({ tip: s.main, newSha: two, pack: Buffer.from("not a pack") })).toEqual({ refused: expect.stringContaining("couldn't be read") });
});

test("a file past the host's most is refused even when a later commit of the push removes it", async () => {
  const s = setup();
  const was = PUSH_LIMITS.fileBytes;
  PUSH_LIMITS.fileBytes = 1000;
  onTestFinished(() => void (PUSH_LIMITS.fileBytes = was));
  s.commit("Add a large file", { "big.bin": "x".repeat(2000) });
  git(s.work, ["rm", "-q", "big.bin"]);
  git(s.work, ["commit", "-qm", "Remove it"]);
  const head = sha(s.work, "HEAD");
  expect(await s.stage({ tip: s.main, newSha: head, pack: s.thinPack(head, [s.main]) })).toEqual({ refused: expect.stringContaining("larger than 100 MiB") });
});

test("a new branch from another branch than the default is staged on that one: the commits it builds on are fetched, and counted from", async () => {
  const s = setup();
  // The host has `release`, ahead of main; the Job branches from it.
  git(s.work, ["checkout", "-qb", "release"]);
  const release = s.commit("Prepare the release", { "CHANGELOG.md": "1.0\n", ".github/workflows/release.yml": "on: push\n" });
  git(s.work, ["push", "-q", "origin", "release"]);
  git(s.work, ["checkout", "-qb", "dispand/hotfix"]);
  const head = s.commit("Fix the release", { "README.md": "fixed\n" });
  // As git pushes it to Dispand's discovery (`no-thin`): without what any branch the host advertised holds, and no delta on it.
  const pack = git(s.work, ["pack-objects", "--revs", "--stdout", "-q"], `${head}\n^${s.main}\n^${release}\n`);
  const staged = await s.stage({ tip: null, newSha: head, pack });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.base).toBe(release);
  expect(staged.summary.commitCount).toBe(1);
  expect(staged.summary.files).toEqual([{ path: "README.md", added: 1, removed: 1, status: "M" }]);
  // The card names the branch it grew from, and flags the CI configuration it carries from it, which no commit of the push changed.
  expect(staged.summary.from).toBe("release");
  expect(staged.summary.flags).toEqual([{ flag: "ci-config", path: ".github/workflows/release.yml" }]);

  // Once the host no longer advertises it, the commit it builds on is no base: the push is refused, not cut short.
  git(join(s.root, "host.git"), ["branch", "-D", "release"]);
  expect(await s.stage({ tip: null, newSha: head, pack })).toEqual({
    refused: expect.stringContaining("objects Dispand doesn't have"),
  });
});

test("the flags read every new commit: a file added then removed, and a workflow renamed away, are on the card", async () => {
  const s = setup();
  s.commit("Add CI", { ".github/workflows/ci.yml": "on: push\n" });
  git(s.work, ["push", "-q", "origin", "main"]);
  const main = sha(s.work, "origin/main");
  git(s.work, ["checkout", "-qb", "dispand/tidy"]);
  s.commit("Add a key", { "secret.env": "TOKEN=abc\n" });
  git(s.work, ["rm", "-q", "secret.env"]);
  mkdirSync(join(s.work, "archive"));
  git(s.work, ["mv", ".github/workflows/ci.yml", "archive/ci.yml"]);
  git(s.work, ["commit", "-qm", "Tidy"]);
  const head = sha(s.work, "HEAD");
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.files).toEqual([{ path: "archive/ci.yml", from: ".github/workflows/ci.yml", added: 0, removed: 0, status: "R" }]);
  expect(staged.summary.flags).toEqual(
    expect.arrayContaining([
      { flag: "in-history", path: "secret.env" },
      { flag: "ci-config", path: ".github/workflows/ci.yml" },
    ]),
  );
  expect(staged.summary.flags).not.toContainEqual({ flag: "in-history", path: ".github/workflows/ci.yml" });
});

test("an earlier version of a file the push keeps is flagged: overwriting a key doesn't take it out of the history", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/config"]);
  s.commit("Add a key", { "config.json": '{"token":"abc"}\n' });
  const head = s.commit("Drop the key", { "config.json": "{}\n", "notes.md": "only once\n" });
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.flags).toEqual([{ flag: "in-history", path: "config.json" }]);
});

test("a path with a line break is flagged rather than looked up line by line, and the others stay unflagged", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/odd"]);
  const blob = git(s.work, ["hash-object", "-w", "--stdin"], "odd\n").toString().trim();
  git(s.work, ["update-index", "--add", "--cacheinfo", `100644,${blob},a\nb.txt`]);
  git(s.work, ["commit", "-qm", "Odd"]);
  const head = s.commit("Plain", { "plain.txt": "plain\n" });
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.flags).toEqual([{ flag: "in-history", path: "a\nb.txt" }]);
});

test("the card's summary is bounded: a long subject is cut, a path too long to show whole is refused", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/long"]);
  const head = s.commit("x".repeat(5000), { "README.md": "long\n" });
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.commits[0]!.subject).toHaveLength(300);
  expect(staged.summary.commits[0]!.subject.endsWith("…")).toBe(true);
  // Never between the halves of a character outside the basic plane.
  const emoji = s.commit(`${"x".repeat(298)}😀 and more`, { "README.md": "emoji\n" });
  const cut = await s.stage({ tip: null, newSha: emoji, pack: s.thinPack(emoji, [s.main]) });
  if ("refused" in cut) throw new Error(cut.refused);
  expect(cut.summary.commits[0]!.subject).toBe(`${"x".repeat(298)}…`);
  const deep = Array.from({ length: 12 }, () => "d".repeat(100)).join("/");
  // Through the index: no file system takes a path that long.
  const blob = git(s.work, ["hash-object", "-w", "--stdin"], "deep\n").toString().trim();
  git(s.work, ["update-index", "--add", "--cacheinfo", `100644,${blob},${deep}/f.txt`]);
  git(s.work, ["commit", "-qm", "Deep"]);
  const far = sha(s.work, "HEAD");
  expect(await s.stage({ tip: null, newSha: far, pack: s.thinPack(far, [s.main]) })).toEqual({
    refused: expect.stringContaining("longer than 1024 characters"),
  });
});

/** `PUSH_LIMITS` with `changed` for this test only. */
function limits(changed: Partial<typeof PUSH_LIMITS>) {
  const was = { ...PUSH_LIMITS };
  Object.assign(PUSH_LIMITS, changed);
  onTestFinished(() => void Object.assign(PUSH_LIMITS, was));
}

test("a push past a limit is refused in words: too many commits, or nothing new", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/many"]);
  s.commit("One", { "a.txt": "1\n" });
  const head = s.commit("Two", { "b.txt": "2\n" });
  const stage = () => s.stage({ tip: null, newSha: head, pack: s.thinPack(head, [s.main]) });
  limits({ commits: 1 });
  expect(await stage()).toEqual({ refused: expect.stringContaining("2 new commits, more than 1") });
  limits({ commits: 1000 });
  // The default branch's own tip: nothing new to stage.
  expect(await s.stage({ tip: null, newSha: s.main, pack: s.thinPack(s.main, []) })).toEqual({ refused: "The push has no new commit." });
});

test("a submodule, a large file and a branch of its own history are on the card; past the flags it shows, the push is refused", async () => {
  const s = setup();
  limits({ largeFile: 100 });
  git(s.work, ["checkout", "-q", "--orphan", "dispand/own"]);
  git(s.work, ["rm", "-rq", "--cached", "."]);
  const head = s.commit("Its own", { ".gitmodules": '[submodule "x"]\n', "large.txt": "y".repeat(500) });
  const staged = await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, []) });
  if ("refused" in staged) throw new Error(staged.refused);
  // Of no branch the host has: counted from nothing.
  expect(staged.base).toBeNull();
  expect(staged.summary.flags).toEqual(
    expect.arrayContaining([
      { flag: "submodule", path: ".gitmodules" },
      { flag: "large-file", path: "large.txt" },
    ]),
  );
  limits({ summaryFiles: 1 });
  expect(await s.stage({ tip: null, newSha: head, pack: s.thinPack(head, []) })).toEqual({
    refused: expect.stringContaining("more than 1 files to look at twice"),
  });
});

test("a merge into the branch from the default one flags what it brings in, though no first-parent diff shows it", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/feat"]);
  const feat = s.commit("Feature", { "feature.txt": "f\n" });
  git(s.work, ["push", "-q", "origin", "dispand/feat"]);
  git(s.work, ["checkout", "-q", "main"]);
  s.commit("Add CI", { ".github/workflows/ci.yml": "on: push\n" });
  git(s.work, ["push", "-q", "origin", "main"]);
  // On main, the branch merged in: main is the first parent, the branch the second.
  git(s.work, ["merge", "-q", "--no-edit", "dispand/feat"]);
  const merge = sha(s.work, "HEAD");
  const main = sha(s.work, "origin/main");
  const staged = await s.stage({ tip: feat, newSha: merge, pack: s.thinPack(merge, [main, feat]) });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.files).toEqual([{ path: ".github/workflows/ci.yml", added: 1, removed: 0, status: "A" }]);
  expect(staged.summary.flags).toEqual([{ flag: "ci-config", path: ".github/workflows/ci.yml" }]);
});

test.skipIf(process.platform !== "linux")("a push's pack file is closed however git ends", async () => {
  const s = setup();
  const packs = () =>
    readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`).includes("/push.pack");
      } catch {
        return false;
      }
    });
  // Not a pack: git stops at its first bytes, long before it read the rest.
  const staged = await s.stage({ tip: null, newSha: s.main, pack: Buffer.alloc(8 * 1024 * 1024, "x") });
  expect(staged).toMatchObject({ refused: expect.any(String) });
  await expect.poll(packs, { timeout: 2000 }).toEqual([]);
});

test("a branch replaced by a rewritten push counts from the tip it merges into, and names the files whose changes differ, binary ones by content", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/r"]);
  s.commit("Change", { "README.md": "hello, changed\n", "logo.bin": "\0one\0" });
  const published = sha(s.work, "HEAD");
  git(s.work, ["push", "-q", "origin", "HEAD:refs/heads/dispand/r"]);
  const replacing = { onto: "main", ontoTip: s.main, oldBase: s.main, oldCommits: 1 };
  const replace = async (r = replacing) => {
    const head = sha(s.work, "HEAD");
    const staged = await s.stage({ tip: published, newSha: head, pack: s.thinPack(head, [s.main, published]), replacing: r });
    if ("refused" in staged) throw new Error(staged.refused);
    return staged;
  };
  // Amended on the same main: only the new commit counts, and the same changes say so.
  git(s.work, ["commit", "-q", "--amend", "-m", "Change, reworded"]);
  const reworded = await replace();
  expect(reworded.summary).toMatchObject({
    commitCount: 1,
    commits: [{ subject: "Change, reworded" }],
    replaces: { sha: published, commits: 1, onto: "main", differs: [] },
  });
  expect(reworded.base).toBe(s.main);
  // The binary file's content changed, with nothing else: it differs.
  writeFileSync(join(s.work, "logo.bin"), "\0two\0");
  git(s.work, ["commit", "-q", "--amend", "-am", "Change"]);
  expect((await replace()).summary.replaces!.differs).toEqual(["logo.bin"]);
  // Built on another branch than the one it merges into: refused, whatever it builds on.
  const refused = await s.stage({
    tip: published,
    newSha: sha(s.work, "HEAD"),
    pack: s.thinPack(sha(s.work, "HEAD"), [s.main, published]),
    replacing: { ...replacing, onto: "release", ontoTip: published },
  });
  expect(refused).toEqual({ refused: "The push doesn't build on release as it is now: rebase it onto release and push again." });
  // Without leave to replace it, a rewritten push is no fast-forward.
  expect(await s.stage({ tip: published, newSha: sha(s.work, "HEAD"), pack: s.thinPack(sha(s.work, "HEAD"), [s.main, published]) })).toEqual({
    refused: "The push isn't a fast-forward of the branch: fetch it, rebase onto it and push again.",
  });
});

test("the same edit made at another place of a file isn't the same change", async () => {
  const s = setup();
  const block = "same\n".repeat(3);
  git(s.work, ["checkout", "-qb", "dispand/twice"]);
  const file = (first: string, second: string) => `${block}${first}\n${block}${"x\n".repeat(10)}${block}${second}\n${block}`;
  s.commit("Blocks", { "twice.txt": file("foo", "foo") });
  git(s.work, ["push", "-q", "origin", "HEAD:main"]);
  git(s.work, ["fetch", "-q", "origin"]);
  const main = sha(s.work, "origin/main");
  s.commit("Edit", { "twice.txt": file("bar", "foo") });
  const published = sha(s.work, "HEAD");
  git(s.work, ["push", "-q", "origin", "HEAD:refs/heads/dispand/twice"]);
  git(s.work, ["reset", "-q", "--hard", main]);
  s.commit("Edit", { "twice.txt": file("foo", "bar") });
  const head = sha(s.work, "HEAD");
  const staged = await s.stage({
    tip: published,
    newSha: head,
    pack: s.thinPack(head, [main, published]),
    replacing: { onto: "main", ontoTip: main, oldBase: main, oldCommits: 1 },
  });
  if ("refused" in staged) throw new Error(staged.refused);
  expect(staged.summary.replaces!.differs).toEqual(["twice.txt"]);
});
