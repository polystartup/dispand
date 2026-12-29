import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { PUSH_LIMITS, stagePush } from "./stage.ts";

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
  const stage = (o: { tip: string | null; newSha: string; pack: Buffer }) =>
    stagePush({ remote: `file://${join(root, "host.git")}`, authorization: "Basic eA==", defaultTip: sha(work, "origin/main"), insecure: true, ...o });
  return { root, work, commit, thinPack, stage, main: sha(work, "origin/main") };
}

test("a new branch is staged from a thin pack: its commits, files and flags, and a pack that holds its objects", async () => {
  const s = setup();
  git(s.work, ["checkout", "-qb", "dispand/fix"]);
  s.commit("Fix the readme", { "README.md": "hello, world\n", "big.txt": "line\n".repeat(4999) + "changed\n" });
  const newSha = s.commit("Add CI", {
    ".github/workflows/ci.yml": "on: push\n",
    "data.bin": "version https://git-lfs.github.com/spec/v1\noid sha256:x\nsize 1\n",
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
