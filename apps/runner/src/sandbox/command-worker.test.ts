import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { COMMAND_MAIN, startCommandWorker } from "./command-worker.ts";
import { Sandbox, type Worker } from "./worker.ts";

// A personal worker opens its own route through the supervisor, which only a real container can: here it is stood in for, as the gVisor tests open it for real.
const egress = vi.hoisted(() => ({ close: vi.fn(async () => undefined), opened: [] as { git?: unknown; relay?: unknown }[] }));
vi.mock("./egress.ts", async (original) => ({
  ...(await original<typeof import("./egress.ts")>()),
  openEgress: async (o: { git?: unknown; relay?: unknown }) => {
    egress.opened.push(o);
    return { origin: "http://127.0.0.1:3128", env: {}, baseUrl: () => undefined, close: egress.close };
  },
}));

const made: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A state folder and a Docker double (`inspect` answers `running`); every call is logged. */
async function setup(running = "true") {
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "state-")));
  made.push(stateDir);
  const docker = join(stateDir, "docker");
  const log = join(stateDir, "docker.log");
  await writeFile(
    docker,
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      `[ "$1" = inspect ] && { echo ${running}; exit 0; }`,
      '[ "$1 $2" = "container inspect" ] && exit 1',
      "exit 0",
      "",
    ].join("\n"),
  );
  await chmod(docker, 0o755);
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { stateDir, docker, calls };
}

const after = (args: string[], flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));

test("a command worker's only storage is the run folder and the read-only folders it is given: no transcripts, no Claude Code, no model route", async () => {
  const { stateDir, docker } = await setup();
  const sandbox = new Sandbox({
    image: "w",
    runtime: "runsc",
    stateDir,
    stateSource: stateDir,
    network: "none",
    owner: "test",
    docker,
    keys: { anthropic: "k" },
  });
  await sandbox.sweep();
  const [run, skills, plugin] = ["runs/r1", "skills", "plugin"].map((p) => join(stateDir, p));
  for (const dir of [run, skills, plugin]) await mkdir(dir!, { recursive: true });
  const worker = await sandbox.worker(run!, join(stateDir, "cli", "r1"), [skills!], {
    model: false,
    isCommandWorker: true,
    plugins: [{ pluginId: "p1", dir: plugin! }],
  });
  const { args } = worker.command(COMMAND_MAIN["claude-code"], run!, {});
  const binds = after(args, "--mount").filter((m) => m.startsWith("type=bind"));
  expect(binds).toEqual([
    expect.stringContaining(`dst=${run}`),
    expect.stringContaining(`dst=${skills},readonly`),
    expect.stringMatching(/dst=\/run\/plugins\/p1,readonly$/),
  ]);
  expect(args.join(" ")).not.toMatch(/claude-projects|codex-sessions|\/projects|\/sessions|claude-code/);
  expect(args.join(" ")).not.toMatch(/ANTHROPIC|OPENAI|CLAUDE_CODE_OAUTH_TOKEN/);
  expect(args.slice(-2)).toEqual(["/bin/sleep", "infinity"]);
  expect(worker.name).toMatch(/^dispand-worker-/);
  expect(worker.commands).toBeUndefined();
});

test("only a personal worker gets a command worker", async () => {
  const { stateDir, docker } = await setup();
  const sandbox = new Sandbox({ image: "w", runtime: "runsc", stateDir, stateSource: stateDir, network: "none", owner: "test", docker });
  await sandbox.sweep();
  await expect(sandbox.worker(stateDir, stateDir, [], { commands: "codex" })).rejects.toThrow("only a personal worker");
});

test("with personalInternet, a personal worker gets a command worker, removed with it; one whose docker run fails fails the worker's start", async () => {
  const { stateDir, docker, calls } = await setup();
  // Each worker's address on its network, and a removed container gone, as the runtime tells them.
  const addressed = join(stateDir, "docker-addressed");
  await writeFile(
    addressed,
    `#!/bin/sh\ncase "$*" in *IPAddress*) echo 198.19.0.2; exit 0;; "container inspect "*) echo "No such container" >&2; exit 1;; esac\nexec "${docker}" "$@"\n`,
  );
  const failing = join(stateDir, "docker-failing");
  await writeFile(failing, `#!/bin/sh\n[ "$1" = run ] && exit 125\nexec "${addressed}" "$@"\n`);
  for (const double of [addressed, failing]) await chmod(double, 0o755);
  const sandbox = (d: string) =>
    new Sandbox({ image: "w", runtime: "runsc", stateDir, stateSource: stateDir, owner: "test", docker: d, personalInternet: true });
  const run = join(stateDir, "runs", "r1");
  await mkdir(run, { recursive: true });
  const personal = { relay: () => {}, commands: "codex" as const, git: { server: "https://dispand.test", token: () => "dj_job" } };
  const ok = sandbox(addressed);
  await ok.sweep();
  egress.opened.length = 0;
  const worker = await ok.worker(run, join(stateDir, "cli", "r1"), [], personal);
  const commands = worker.commands!;
  // A Job's git goes through its server's gateway from either worker: the commands run in the command worker.
  expect(egress.opened.map((o) => ({ relay: !!o.relay, git: !!o.git }))).toEqual([
    { relay: true, git: true },
    { relay: false, git: true },
  ]);
  expect(commands.name).toMatch(/^dispand-worker-/);
  // No command goes there yet: a tool's route to the session's own app stays the session worker's.
  expect(await worker.address()).toBe("198.19.0.2");
  await worker.remove();
  expect((await calls()).filter((c) => c.includes(commands.name) && /^(rm|container rm)/.test(c))).not.toEqual([]);
  const broken = sandbox(failing);
  await broken.sweep();
  egress.close.mockClear();
  await expect(broken.worker(run, join(stateDir, "cli", "r1"), [], personal)).rejects.toThrow("docker exited with 125");
  // Its route closes with it.
  expect(egress.close).toHaveBeenCalled();
});

/** A worker double whose `command` runs `argv` through the Docker double. */
function workerDouble(docker: string) {
  const removed = vi.fn(async () => undefined);
  const worker = {
    name: "dispand-worker-cmd",
    command: (argv: string[]) => ({ command: docker, args: ["run", ...argv], env: { PATH: process.env.PATH ?? "" } }),
    remove: removed,
    address: async () => "198.19.1.3",
  } as unknown as Worker;
  return { worker, removed };
}

test("a command worker starts its one process and is handed over once Docker says it runs; removed once, whoever asks", async () => {
  const { docker, calls } = await setup();
  const { worker, removed } = workerDouble(docker);
  const commands = await startCommandWorker(async () => worker, "codex", "/runs/r1", { docker });
  expect(commands.name).toBe("dispand-worker-cmd");
  // The servers its commands start listen there: a tool's route to the session's own app leads to it.
  expect(await commands.address()).toBe("198.19.1.3");
  // The double says it runs at once: its `run` may log its call just after.
  await vi.waitFor(async () =>
    expect(await calls()).toEqual(expect.arrayContaining([`run ${COMMAND_MAIN.codex.join(" ")}`, "inspect -f {{.State.Running}} dispand-worker-cmd"])),
  );
  await Promise.all([commands.remove(), commands.remove()]);
  expect(removed).toHaveBeenCalledTimes(1);
});

test("a command worker that never runs fails its session's start, and is removed", async () => {
  const { docker } = await setup("false");
  const { worker, removed } = workerDouble(docker);
  await expect(startCommandWorker(async () => worker, "claude-code", "/runs/r1", { docker, startMs: 300 })).rejects.toThrow("didn't start");
  expect(removed).toHaveBeenCalledTimes(1);
});

test("a failed start fails only once its worker's removal is confirmed, tried again until then", async () => {
  const { docker } = await setup("false");
  const { worker, removed } = workerDouble(docker);
  removed.mockRejectedValueOnce(new Error("docker didn't answer"));
  await expect(startCommandWorker(async () => worker, "claude-code", "/runs/r1", { docker, startMs: 300, retryMs: 10 })).rejects.toThrow("didn't start");
  expect(removed).toHaveBeenCalledTimes(2);
});

test("a failed removal can be tried again", async () => {
  const { docker } = await setup();
  const { worker, removed } = workerDouble(docker);
  const commands = await startCommandWorker(async () => worker, "codex", "/runs/r1", { docker });
  removed.mockRejectedValueOnce(new Error("docker didn't answer"));
  await expect(commands.remove()).rejects.toThrow("docker didn't answer");
  await commands.remove();
  expect(removed).toHaveBeenCalledTimes(2);
});

test("a Docker client that can't start fails the session's start at once, and the worker is removed", async () => {
  const { docker } = await setup();
  const { worker, removed } = workerDouble(join(tmpdir(), "no-such-docker"));
  const started = Date.now();
  await expect(startCommandWorker(async () => worker, "codex", "/runs/r1", { docker, startMs: 30_000 })).rejects.toThrow(/ENOENT/);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(removed).toHaveBeenCalledTimes(1);
});

test("a docker run that fails ends the start at once", async () => {
  const { stateDir, docker } = await setup("false");
  const failing = join(stateDir, "docker-failing");
  await writeFile(failing, `#!/bin/sh\n[ "$1" = run ] && exit 125\nexec "${docker}" "$@"\n`);
  await chmod(failing, 0o755);
  const { worker, removed } = workerDouble(failing);
  const started = Date.now();
  await expect(startCommandWorker(async () => worker, "codex", "/runs/r1", { docker, startMs: 30_000 })).rejects.toThrow("docker exited with 125");
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(removed).toHaveBeenCalledTimes(1);
});

test("Claude Code's command worker gives the session's worker its shell prefix, read-only, and a channel that ends with it", async () => {
  const { stateDir, docker } = await setup();
  const { worker } = workerDouble(docker);
  const commands = await startCommandWorker(async () => worker, "claude-code", "/runs/r1", { docker, host: "127.0.0.1", stateDir });
  expect(commands.env).toEqual({
    CLAUDE_CODE_SHELL_PREFIX: "/run/dispand-commands/run",
    DISPAND_COMMANDS: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
  });
  expect(commands.mounts).toEqual([
    { dir: join(stateDir, "command-prefix"), dst: "/run/dispand-commands" },
    ...["/tmp/.bash_profile", "/tmp/.bash_login", "/tmp/.profile", "/tmp/.bashrc"].map((dst) => ({ dir: join(stateDir, "command-prefix", "empty"), dst })),
  ]);
  expect(await readFile(join(stateDir, "command-prefix", "run"), "utf8")).toContain("env -u NODE_OPTIONS");
  expect(await readFile(join(stateDir, "command-prefix", "empty"), "utf8")).toBe("");
  await commands.remove();
  await expect(fetch(`${commands.env.DISPAND_COMMANDS}/run`, { method: "POST" })).rejects.toThrow();
});

test("Codex's command worker gives no shell prefix", async () => {
  const { stateDir, docker } = await setup();
  const { worker } = workerDouble(docker);
  const commands = await startCommandWorker(async () => worker, "codex", "/runs/r1", { docker, stateDir });
  expect(commands).toMatchObject({ env: {}, mounts: [] });
});

test("Codex's command worker gives the session's worker its exec server's address and a channel for plugin hooks, which close with it", async () => {
  const { stateDir, docker } = await setup();
  const { worker } = workerDouble(docker);
  const commands = await startCommandWorker(async () => worker, "codex", "/runs/r1", { docker, host: "127.0.0.1", stateDir });
  expect(commands.env).toEqual({
    CODEX_EXEC_SERVER_URL: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+$/),
    DISPAND_COMMANDS: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
  });
  expect(commands.mounts[0]).toEqual({ dir: join(stateDir, "command-prefix"), dst: "/run/dispand-commands" });
  const url = commands.env.CODEX_EXEC_SERVER_URL!.replace("ws:", "http:");
  await fetch(url).then((r) => expect(r.status).toBe(426));
  await commands.remove();
  await expect(fetch(url)).rejects.toThrow();
  await expect(fetch(`${commands.env.DISPAND_COMMANDS}/run`, { method: "POST" })).rejects.toThrow();
});
