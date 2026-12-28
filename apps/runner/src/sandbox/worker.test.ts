import fs from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { addressOn, detectRuntime, Sandbox } from "./worker.ts";

const IMAGE = `worker@sha256:${"0".repeat(64)}`;

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "worker-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in for the docker client: `script` in sh, with its arguments. */
async function dockerDouble(dir: string, script: string) {
  const path = join(dir, "docker");
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}

test("a supervisor id a full disk kept from being written leaves no empty file, and is made once there is room", async () => {
  const dir = await scratch();
  // A sandbox refuses to run as root, which a container's tests may.
  const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
  onTestFinished(() => uid.mockRestore());
  const sandbox = new Sandbox({ image: IMAGE, runtime: "runc", stateDir: dir, stateSource: dir, docker: await dockerDouble(dir, "exit 0") });
  const { writeSync } = fs;
  const restore = () => {
    fs.writeSync = writeSync;
    syncBuiltinESMExports();
  };
  onTestFinished(restore);
  // As on a full disk: the file is created, its bytes don't fit.
  fs.writeSync = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  await expect(sandbox.sweep()).rejects.toThrow("ENOSPC");
  restore();
  await expect(readFile(join(dir, ".supervisor-id"))).rejects.toThrow("ENOENT");
  expect(await sandbox.sweep()).toBe(0);
  expect((await readFile(join(dir, ".supervisor-id"), "utf8")).trim()).toMatch(/^[0-9a-f-]{36}$/);
});

test("an empty supervisor id, left by a full disk or a kill, is replaced by one id for every caller", async () => {
  const dir = await scratch();
  const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
  onTestFinished(() => uid.mockRestore());
  const path = join(dir, ".supervisor-id");
  await writeFile(path, "");
  const docker = await dockerDouble(dir, `[ "$1" != ps ] || echo "$4" >> "${dir}/asked"`);
  const sandbox = new Sandbox({ image: IMAGE, runtime: "runc", stateDir: dir, stateSource: dir, docker });
  expect(await Promise.all([sandbox.sweep(), sandbox.sweep()])).toEqual([0, 0]);
  const id = (await readFile(path, "utf8")).trim();
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(new Set((await readFile(join(dir, "asked"), "utf8")).trim().split("\n"))).toEqual(new Set([`label=dispand.runner.supervisor=${id}`]));
});

test("a supervisor id that holds something else still stops every worker, untouched", async () => {
  const dir = await scratch();
  const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
  onTestFinished(() => uid.mockRestore());
  await writeFile(join(dir, ".supervisor-id"), "not an id\n");
  const sandbox = new Sandbox({ image: IMAGE, runtime: "runc", stateDir: dir, stateSource: dir, docker: await dockerDouble(dir, "exit 0") });
  await expect(sandbox.sweep()).rejects.toThrow("isn't a supervisor id");
  expect(await readFile(join(dir, ".supervisor-id"), "utf8")).toBe("not an id\n");
});

/** Fails the first `times` runs of `docker <command>` in `dir`. */
const failFirst = (dir: string, command: string, times: number) =>
  `if [ "$1" = ${command} ]; then echo x >> "${dir}/${command}"; [ "$(wc -l < "${dir}/${command}")" -gt ${times} ] || exit 1; fi`;

test.each([
  ["the probe fails at first", "run", 2, "runsc"],
  ["Docker doesn't answer at first", "info", 2, "runsc"],
  ["the probe never passes", "run", 1000, "runc"],
])("a host with gVisor registered, when %s", async (_name, command, times, runtime) => {
  const dir = await scratch();
  const docker = await dockerDouble(dir, `${failFirst(dir, command, times)}\n[ "$1" != info ] || echo '{"runc":{},"runsc":{}}'`);
  expect(await detectRuntime(IMAGE, docker, 1)).toBe(runtime);
});

test("a host with gVisor registered never settles on runc while its disk is full", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const dir = await scratch();
  // More failures than a start's tries, in Docker's own words, then room again.
  const full = `echo x >> "${dir}/run"; [ "$(wc -l < "${dir}/run")" -gt 8 ] || { echo "docker: Error response from daemon: mkdir /var/lib/docker/overlay2/x: no space left on device." >&2; exit 125; }`;
  const docker = await dockerDouble(dir, `if [ "$1" = run ]; then ${full}; else echo '{"runc":{},"runsc":{}}'; fi`);
  expect(await detectRuntime(IMAGE, docker, 1)).toBe("runsc");
});

test("a host without gVisor is told at once, with no probe", async () => {
  const dir = await scratch();
  const docker = await dockerDouble(dir, `echo "$1" >> "${dir}/asked"\necho '{"runc":{}}'`);
  expect(await detectRuntime(IMAGE, docker, 1)).toBe("runc");
  expect(await readFile(join(dir, "asked"), "utf8")).toBe("info\n");
});

test("a worker's address is read once it runs, kept, and given no more once its removal starts, a lookup under way included", async () => {
  const dir = await scratch();
  const docker = await dockerDouble(dir, `echo x >> "${dir}/calls"; [ -e "${dir}/running" ] || exit 1; sleep 0.3; echo 198.19.0.3`);
  const own = addressOn(docker, "dispand-worker-x", false);
  expect(await own.read()).toBeUndefined();
  await writeFile(join(dir, "running"), "");
  expect(await own.read()).toBe("198.19.0.3");
  expect(await own.read()).toBe("198.19.0.3");
  expect((await readFile(join(dir, "calls"), "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
  // Requests together share one lookup.
  const shared = addressOn(docker, "dispand-worker-z", false);
  await Promise.all([shared.read(), shared.read(), shared.read()]);
  expect((await readFile(join(dir, "calls"), "utf8")).split("\n").filter(Boolean)).toHaveLength(3);
  own.revoke();
  expect(await own.read()).toBeUndefined();
  // Revoked while a first lookup runs: its answer is dropped.
  const late = addressOn(docker, "dispand-worker-y", false);
  const reading = late.read();
  late.revoke();
  expect(await reading).toBeUndefined();
  expect(await addressOn(docker, "n", true).read()).toBeUndefined();
});
