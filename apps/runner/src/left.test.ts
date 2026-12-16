import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { ownStateDir } from "./config.ts";
import { clearLeft } from "./left.ts";

const made: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function base() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "left-")));
  made.push(dir);
  return dir;
}

test("a start clears its runner's own files and those of a version that shared them, never another runner's nor the plugins' servers", async () => {
  const dir = await base();
  const shared = join(dir, "state");
  const mine = ownStateDir(shared, join(dir, "mine"));
  const other = ownStateDir(shared, join(dir, "other"));
  const left = (state: string) => ["sessions", "codex", "native-plugins"].map((folder) => join(state, folder, "left"));
  for (const path of [...left(shared), ...left(mine), ...left(other), join(shared, "plugins", "kept")]) await mkdir(path, { recursive: true });
  const { ownState } = await clearLeft(shared, join(dir, "mine"));
  expect(ownState).toBe(mine);
  expect([...left(shared), ...left(mine)].filter((path) => existsSync(path))).toEqual([]);
  expect([...left(other), join(shared, "plugins", "kept")].filter((path) => !existsSync(path))).toEqual([]);
});

test("files that can't be cleared are logged, and the runner starts all the same", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const dir = await base();
  await writeFile(join(dir, "state"), "not a folder");
  await clearLeft(join(dir, "state"), join(dir, "mine"));
  expect(logged).toHaveBeenCalledWith("dispand-runner: can't clear old copies of Codex:", expect.any(String));
});
