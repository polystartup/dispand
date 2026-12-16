import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { executable, npmCodex, ownCodex } from "../fixtures/npm-codex.ts";
import { unlock } from "../skills.ts";
import { CodexCopies } from "./standalone.ts";

let base: string;
let home: string;
let copies: CodexCopies;
const kept = () => readdir(join(base, "copies")).catch(() => [] as string[]);
const copyOf = (path: string) => dirname(dirname(path));

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "codex-copies-")));
  home = join(base, ".codex");
  copies = new CodexCopies(join(base, "copies"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await unlock(base);
    await rm(base, { recursive: true, force: true });
  });
});

test("the whole release is copied, its links as they are, and nothing of the copy can be written", async () => {
  const { launcher, program } = await ownCodex(home, "1.0.0");
  const { path } = await copies.use(launcher, [home]);
  const dir = copyOf(path);
  expect(path).toBe(join(dir, "bin", "codex"));
  expect(dirname(dir)).toBe(join(base, "copies"));
  expect((await readdir(dir)).sort()).toEqual(["bin", "codex", "codex-package.json", "codex-path"]);
  expect(await readlink(join(dir, "codex"))).toBe(join("bin", "codex"));
  for (const entry of [".", "bin", "bin/codex", "codex-path", "codex-path/rg", "codex-package.json"])
    expect((await lstat(join(dir, entry))).mode & 0o222, entry).toBe(0);
  expect((await stat(path)).mode & 0o111).toBe(0o111);
  // A file of its own, so nothing done to the copy reaches the hidden one.
  expect((await stat(path)).ino).not.toBe((await stat(program)).ino);
  expect((await stat(program)).mode & 0o200).toBe(0o200);
});

test("sessions share one copy, those starting at once too; it stays for the next one", async () => {
  const { launcher } = await ownCodex(home, "1.0.0");
  const used = await Promise.all([1, 2, 3].map(() => copies.use(launcher, [home])));
  expect(new Set(used.map((u) => u.path)).size).toBe(1);
  for (const { done } of used) await done();
  expect((await copies.use(launcher, [home])).path).toBe(used[0]!.path);
  expect(await kept()).toHaveLength(1);
});

test("an update, or a reinstall of the same release, gets a copy of its own; the old one goes with its last session", async () => {
  const { launcher, dir } = await ownCodex(home, "1.0.0", "old");
  const [a, b] = [await copies.use(launcher, [home]), await copies.use(launcher, [home])];
  await ownCodex(home, "1.1.0", "new");
  const c = await copies.use(launcher, [home]);
  expect(await readFile(c.path, "utf8")).toBe("new");
  await a.done();
  await a.done();
  expect(await readFile(b.path, "utf8")).toBe("old");
  await b.done();
  expect(await kept()).toEqual([basename(copyOf(c.path))]);
  await c.done();
  // Nobody runs it any more: gone as soon as the next one is made.
  await rm(dir, { recursive: true });
  await ownCodex(home, "1.0.0", "again");
  const d = await copies.use(launcher, [home]);
  expect(await readFile(d.path, "utf8")).toBe("again");
  expect(await kept()).toEqual([basename(copyOf(d.path))]);
});

test("a copy that changed since it was made runs no other session", async () => {
  const { launcher } = await ownCodex(home, "1.0.0", "codex");
  const first = await copies.use(launcher, [home]);
  // Written in place, its modes put back as they were.
  await chmod(first.path, 0o755);
  await writeFile(first.path, "other");
  await chmod(first.path, 0o555);
  const second = await copies.use(launcher, [home]);
  expect(second.path).not.toBe(first.path);
  expect(await readFile(second.path, "utf8")).toBe("codex");
  // A file added beside it counts too.
  await chmod(dirname(second.path), 0o755);
  await writeFile(join(dirname(second.path), "added"), "");
  expect((await copies.use(launcher, [home])).path).not.toBe(second.path);
});

test("any other Codex runs from where it is: outside the hidden folders, or not a release's", async () => {
  const { launcher } = await npmCodex(join(base, "prefix"));
  const own = await ownCodex(home, "1.0.0");
  // A program put by hand in the home: copying its folder could copy a login out with it.
  const byHand = await executable(join(home, "bin", "codex"));
  for (const [path, hidden] of [
    [launcher, [home]],
    [own.launcher, [join(base, "elsewhere")]],
    [byHand, [home]],
  ] as const)
    expect((await copies.use(path, [...hidden])).path).toBe(path);
  expect(await kept()).toEqual([]);
});

test("a home reached through a link is hidden all the same", async () => {
  const { launcher } = await ownCodex(home, "1.0.0");
  await symlink(home, join(base, "linked"));
  expect((await copies.use(launcher, [join(base, "linked")])).path).not.toBe(launcher);
});

test("a copy that fails is said without a path, leaves nothing, and the next start tries again", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { launcher } = await ownCodex(home, "1.0.0");
  await writeFile(join(base, "copies"), "");
  await expect(copies.use(launcher, [home])).rejects.toThrow("check the free disk space on this machine");
  expect(error).toHaveBeenCalledOnce();
  await rm(join(base, "copies"));
  await copies.use(launcher, [home]);
  expect(await kept()).toHaveLength(1);
});

test("what a previous run left is removed, read-only as it is", async () => {
  const { launcher } = await ownCodex(home, "1.0.0");
  await copies.use(launcher, [home]);
  await new CodexCopies(join(base, "copies")).clear();
  expect(await kept()).toEqual([]);
  await mkdir(join(base, "copies"));
  expect((await copies.use(launcher, [home])).path).toContain(join(base, "copies"));
});
