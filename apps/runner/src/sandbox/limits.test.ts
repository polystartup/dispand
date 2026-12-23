import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { loadConfig } from "../config.ts";
import { limitFlags, Sandbox, WORKER_LIMITS } from "./worker.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A worker's `docker run` arguments, with `limits` from the runner's config. */
async function workerArgs(limits?: ConstructorParameters<typeof Sandbox>[0]["limits"]) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "state-")));
  made.push(stateDir);
  await mkdir(join(stateDir, "runs", "s1"), { recursive: true });
  const docker = join(stateDir, "docker");
  // Docker as far as a worker's command needs: no container left, and none there once removed.
  await writeFile(docker, '#!/bin/sh\n[ "$1 $2" = "container inspect" ] && { echo "No such container" >&2; exit 1; }\nexit 0\n');
  await chmod(docker, 0o755);
  const sandbox = new Sandbox({
    image: "w",
    runtime: "runsc",
    stateDir,
    stateSource: stateDir,
    network: "none",
    owner: "test",
    docker,
    ...(limits ? { limits } : {}),
  });
  await sandbox.sweep();
  const worker = await sandbox.worker(join(stateDir, "runs", "s1"), join(stateDir, "cli", "s1"));
  const { args } = worker.command(["claude"], join(stateDir, "runs", "s1"), {});
  await worker.remove();
  return args;
}

const after = (args: string[], flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));

test("every worker has memory, CPU, process and tmpfs limits, the defaults unless the runner's config sets them", async () => {
  const cpus = String(Math.min(WORKER_LIMITS.cpus, (await import("node:os")).availableParallelism()));
  const defaults = await workerArgs();
  expect(after(defaults, "--memory")).toEqual(["4g"]);
  expect(after(defaults, "--memory-swap")).toEqual(["4g"]);
  expect(after(defaults, "--cpus")).toEqual([cpus]);
  expect(after(defaults, "--pids-limit")).toEqual(["4096"]);
  expect(after(defaults, "--tmpfs")).toEqual(["/tmp:size=1g"]);
  const tmpfs = after(defaults, "--mount").filter((m) => m.startsWith("type=tmpfs"));
  expect(tmpfs).toHaveLength(2);
  for (const mount of tmpfs) expect(mount).toMatch(/,tmpfs-size=1g$/);
  const own = await workerArgs({ memory: "8g", pids: 512, tmpfs: "256m" });
  expect(after(own, "--memory")).toEqual(["8g"]);
  expect(after(own, "--pids-limit")).toEqual(["512"]);
  expect(after(own, "--cpus")).toEqual([cpus]);
  expect(after(own, "--tmpfs")).toEqual(["/tmp:size=256m"]);
});

test("a worker never asks for more CPUs than the host has, which Docker refuses", () => {
  expect(after(limitFlags({ cpus: 8 }, 1), "--cpus")).toEqual(["1"]);
  expect(after(limitFlags({ cpus: 0.5 }, 4), "--cpus")).toEqual(["0.5"]);
});

test("the runner's config takes only sizes Docker reads, nothing that adds a mount option", async () => {
  const dir = await mkdtemp(join("/var/tmp", "config-"));
  made.push(dir);
  const path = join(dir, "config.json");
  const load = async (workerLimits: unknown) => {
    await writeFile(path, JSON.stringify({ server: "https://dispand.lan", roots: ["/srv/work"], workerLimits }));
    return () => loadConfig(path);
  };
  expect((await load({ memory: "6g", cpus: 1.5, pids: 2048, tmpfs: "512m" }))().workerLimits).toEqual({ memory: "6g", cpus: 1.5, pids: 2048, tmpfs: "512m" });
  for (const bad of [{ tmpfs: "1g,dst=/etc" }, { memory: "-1" }, { cpus: 0.001 }, { pids: 10 }, { swap: "1g" }])
    expect(await load(bad), JSON.stringify(bad)).toThrow();
});
