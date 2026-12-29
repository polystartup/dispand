import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { serveToolInWorker, startLocal } from "./plugins.ts";
import { Sandbox, TOOL_LIMITS, TOOL_NEEDS_GVISOR } from "./worker.ts";

const IMAGE = `mcr.example/playwright/mcp@sha256:${"a".repeat(64)}`;

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A state folder and a Docker double: `held` says whether it holds the image; every call is logged. */
async function setup({ runtime = "runsc", held = true, pulls = true, volumes = 0, network = "none" } = {}) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "state-")));
  made.push(stateDir);
  const docker = join(stateDir, "docker");
  const log = join(stateDir, "docker.log");
  await writeFile(
    docker,
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      '[ "$1 $2" = "container inspect" ] && { echo "No such container" >&2; exit 1; }',
      `[ "$1 $2" = "image inspect" ] && { ${held ? `echo ${volumes}; exit 0` : "exit 1"}; }`,
      `[ "$1" = pull ] && exit ${pulls ? 0 : 1}`,
      "exit 0",
      "",
    ].join("\n"),
  );
  await chmod(docker, 0o755);
  const sandbox = new Sandbox({
    image: "w",
    runtime,
    stateDir,
    stateSource: stateDir,
    ...(network ? { network } : {}),
    owner: "test",
    docker,
    keys: { anthropic: "k" },
  });
  await sandbox.sweep();
  return { sandbox, stateDir, calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n") };
}

const after = (args: string[], flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));

test("a runner tool's worker runs its pinned image with its command as entrypoint, its scratch folder a tmpfs, and the tool limits", async () => {
  const { sandbox, stateDir } = await setup();
  const served = await serveToolInWorker(
    sandbox,
    { command: "node", args: ["/app/cli.js", "--isolated"], env: { TOKEN: "tool-secret" }, sandbox: { image: IMAGE } },
    stateDir,
  );
  const { args } = served.launch;
  const scratch = served.launch.cwd;
  expect(scratch.startsWith(join(stateDir, "cli", "tool-"))).toBe(true);
  expect(existsSync(scratch)).toBe(true);
  // The image, then only its own arguments: the command is its entrypoint.
  expect(args.slice(-3)).toEqual([IMAGE, "/app/cli.js", "--isolated"]);
  expect(after(args, "--entrypoint")).toEqual(["node"]);
  expect(after(args, "--pull")).toEqual(["never"]);
  expect(after(args, "--log-driver")).toEqual(["none"]);
  expect(after(args, "--memory")).toEqual([TOOL_LIMITS.memory]);
  expect(after(args, "--pids-limit")).toEqual([String(TOOL_LIMITS.pids)]);
  // No bind mount at all (no transcripts, no Claude Code, no run folder): its scratch folder is a bounded tmpfs.
  expect(after(args, "--mount").filter((m) => m.startsWith("type=bind"))).toEqual([]);
  expect(after(args, "--mount")).toContain(`type=tmpfs,dst=${scratch},tmpfs-mode=1777,tmpfs-size=${TOOL_LIMITS.scratch}`);
  expect(after(args, "--workdir")).toEqual([scratch]);
  // No model route: no base URL, no key of the runner's.
  expect(args.join(" ")).not.toMatch(/ANTHROPIC_BASE_URL|ANTHROPIC_API_KEY/);
  expect(args).not.toContain("tool-secret");
  // Each proxy variable is the runner's to set, none left for the Docker client's configuration to fill.
  const set = new Set(after(args, "-e").map((e) => e.slice(0, e.indexOf("="))));
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "FTP_PROXY", "ALL_PROXY"]) expect([set.has(k), set.has(k.toLowerCase())]).toEqual([true, true]);
  expect(served.launch.secrets).toEqual(["tool-secret"]);
  await served.remove();
  expect(existsSync(scratch)).toBe(false);
});

test("a runner tool's worker is refused off gVisor and for an image not pinned by digest, its scratch folder gone", async () => {
  const runc = await setup({ runtime: "runc" });
  await expect(serveToolInWorker(runc.sandbox, { command: "node", sandbox: { image: IMAGE } }, runc.stateDir)).rejects.toThrow(TOOL_NEEDS_GVISOR);
  expect(existsSync(join(runc.stateDir, "cli")) ? (await import("node:fs")).readdirSync(join(runc.stateDir, "cli")) : []).toEqual([]);
  const { sandbox, stateDir } = await setup();
  await mkdir(join(stateDir, "s"), { recursive: true });
  await expect(sandbox.toolWorker("mcr.example/playwright/mcp:latest", join(stateDir, "s"))).rejects.toThrow("pinned by its digest");
});

test("an image that declares a volume is refused: Docker would back it with the host's disk", async () => {
  const { sandbox, stateDir, calls } = await setup({ volumes: 1 });
  await mkdir(join(stateDir, "s"), { recursive: true });
  await expect(sandbox.toolWorker(IMAGE, join(stateDir, "s"))).rejects.toThrow("declares a volume");
  expect((await calls()).some((c) => c.startsWith("run ") || c.startsWith("pull "))).toBe(false);
});

test("an image Docker doesn't hold yet isn't started: the tool says so and a pull starts", async () => {
  const { sandbox, stateDir, calls } = await setup({ held: false });
  await mkdir(join(stateDir, "s"), { recursive: true });
  await expect(sandbox.toolWorker(IMAGE, join(stateDir, "s"))).rejects.toThrow("isn't ready yet");
  await expect(sandbox.toolWorker(IMAGE, join(stateDir, "s"))).rejects.toThrow("isn't ready yet");
  await vi.waitFor(async () => expect((await calls()).filter((c) => c === `pull -q ${IMAGE}`).length).toBeGreaterThan(0));
  // Waits for that pull to end, so its "ready" log line can't land in a later test's console spy.
  await sandbox.pull([IMAGE]);
  expect((await calls()).some((c) => c.startsWith("run "))).toBe(false);
});

test("the runner's config takes a tool's image only pinned by digest, and nothing else under sandbox", async () => {
  const dir = await mkdtemp(join("/var/tmp", "config-"));
  made.push(dir);
  const path = join(dir, "config.json");
  const load = async (sandbox: unknown) => {
    await writeFile(path, JSON.stringify({ server: "https://dispand.lan", roots: ["/srv/work"], mcpServers: { browser: { command: "node", sandbox } } }));
    return () => loadConfig(path);
  };
  expect((await load({ image: IMAGE }))().mcpServers?.browser?.sandbox).toEqual({ image: IMAGE });
  for (const bad of [
    { image: "mcr.example/playwright/mcp:v1" },
    { image: `x@sha256:${"a".repeat(63)}` },
    { image: IMAGE, memory: "8g" },
    { image: `${IMAGE} --privileged` },
  ])
    expect(await load(bad), JSON.stringify(bad)).toThrow();
});

test("a poll never starts a runner tool with its own image, and a listing off the container runner is refused", async () => {
  const { sandbox, stateDir, calls } = await setup();
  const browser = { command: "node", sandbox: { image: IMAGE } };
  const servers = { browser, fetch: { command: "uvx", args: ["mcp-server-fetch"] } };
  const before = (await calls()).length;
  await expect(startLocal("browser", servers, sandbox, stateDir, true)).rejects.toThrow("allows no polls");
  // Not a call to Docker: no image check, no network, no worker.
  expect((await calls()).length).toBe(before);
  await expect(startLocal("browser", servers, undefined, stateDir)).rejects.toThrow(TOOL_NEEDS_GVISOR);
  await expect(startLocal("gone", servers, sandbox, stateDir)).rejects.toThrow("has no MCP server gone");
  // A server without an image starts on the machine, as before.
  expect((await startLocal("fetch", servers, sandbox, stateDir, true)).s).toBe(servers.fetch);
});

test("a runner tool with its own image starts in its worker through startLocal, and a setup error is told in the runner's words only", async () => {
  const { sandbox, stateDir } = await setup();
  const servers = { browser: { command: "node", args: ["/app/cli.js"], sandbox: { image: IMAGE } }, bare: { command: "/entry", sandbox: { image: IMAGE } } };
  const { s, done } = await startLocal("browser", servers, sandbox, stateDir);
  expect(s.args?.slice(-2)).toEqual([IMAGE, "/app/cli.js"]);
  await done();
  expect(existsSync(s.cwd!)).toBe(false);
  // No arguments: the image alone, after its entrypoint.
  const bare = await startLocal("bare", servers, sandbox, stateDir);
  expect(bare.s.args?.at(-1)).toBe(IMAGE);
  await bare.done();
  // The runner's own words come through as they are.
  const pulling = await setup({ held: false });
  await expect(startLocal("browser", servers, pulling.sandbox, pulling.stateDir)).rejects.toThrow("isn't ready yet");
  // A root it can't make its scratch folder in: the error, which names the runner's paths, stays in its log.
  const file = join(stateDir, "not-a-folder");
  await writeFile(file, "");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(startLocal("browser", servers, sandbox, file)).rejects.toThrow(/^this runner tool's worker didn't start: see the runner's log$/);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("not-a-folder"));
  error.mockRestore();
});

test("the tools' images are pulled at start once the host passed the self-test, and never off gVisor", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const servers = [{ sandbox: { image: IMAGE } }, { sandbox: { image: IMAGE } }, {}];
    const held = await setup({ held: false });
    held.sandbox.pullTools([{}], true);
    held.sandbox.pullTools(servers, false);
    held.sandbox.pullTools(servers, true);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`dispand-runner: a runner tool's image is ready: ${IMAGE}`));
    expect((await held.calls()).filter((c) => c.startsWith("pull "))).toEqual([`pull -q ${IMAGE}`]);
    const failing = await setup({ held: false, pulls: false });
    await failing.sandbox.pull([IMAGE]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("couldn't be pulled"));
    const runc = await setup({ runtime: "runc" });
    runc.sandbox.pullTools(servers, true);
    expect(error).toHaveBeenCalledWith(`dispand-runner: ${TOOL_NEEDS_GVISOR}`);
    expect((await runc.calls()).some((c) => c.startsWith("pull "))).toBe(false);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("a tool's worker gets a public-only route with no model key: one never opens off a supervisor in a container", async () => {
  // Neither the host's addresses nor a container here: the route is refused, after the worker's options were set.
  const { sandbox, stateDir, calls } = await setup({ network: "" });
  await mkdir(join(stateDir, "s"), { recursive: true });
  await expect(sandbox.toolWorker(IMAGE, join(stateDir, "s"))).rejects.toThrow("no worker starts");
  expect((await calls()).some((c) => c.startsWith("run ") && c.includes(IMAGE))).toBe(false);
});

test("a check's worker keeps nothing on the host's disk: its folder a bounded tmpfs, no transcripts, no log", async () => {
  const { sandbox, stateDir } = await setup();
  const work = join(stateDir, "checks", "c1");
  await mkdir(work, { recursive: true });
  const worker = await sandbox.worker(work, join(work, ".cli"), [], { model: false, publicOnly: true, scratch: "2g" });
  const { args } = worker.command(["sh", "-c", "true"], work, {});
  expect(after(args, "--log-driver")).toEqual(["none"]);
  expect(after(args, "--mount").filter((m) => m.startsWith("type=bind"))).toEqual([]);
  // Executable: a check runs the repository's own scripts there.
  expect(after(args, "--tmpfs")).toContain(`${work}:rw,exec,nosuid,nodev,size=2g,mode=1777`);
  expect(existsSync(join(work, ".cli"))).toBe(false);
  await worker.remove();
});
