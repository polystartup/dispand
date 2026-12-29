// A plugin's stdio server (code fetched from Dispand) runs in a worker of its own: its files
// read-only, its data folder writable, a scratch CLI home, and the worker's route out.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RunnerConfig } from "../config.ts";
import type { LocalServer } from "../mcp.ts";
import type { Launch as PluginLaunch } from "../plugin-servers.ts";
import { Told } from "../failure.ts";
import { removeFolder } from "../file-args.ts";
import type { Narrowing } from "./egress.ts";
import { type Sandbox, TOOL_NEEDS_GVISOR, type Worker } from "./worker.ts";

const exec = promisify(execFile);

/** The launch that starts the plugin in its worker (`docker run -i …`), for whoever started it before, and that worker's removal. */
export async function serveInWorker(
  sandbox: Sandbox,
  launch: PluginLaunch,
  root: string,
  /** A session's (`Narrowing`): the plugin's worker narrows with it. */
  narrowing?: Narrowing,
): Promise<{ launch: PluginLaunch & { secrets: string[]; inbox: string; outbox: string }; remove(): Promise<void> }> {
  const files = launch.env.PLUGIN_ROOT;
  const data = launch.env.PLUGIN_DATA;
  if (!files || !data) throw new Error("a plugin's launch names its folders");
  const cliHome = join(root, "cli", `plugin-${randomUUID()}`);
  // The Job files its calls are given (`file-args.ts`), copied by the proxy on the host: read-only in the worker, at the same path.
  const inbox = join(root, "cli", `plugin-in-${randomUUID()}`);
  // The files its server returns (`out-files.ts`): written there, named in a `resource_link`, taken by the proxy.
  const outbox = join(root, "cli", `plugin-out-${randomUUID()}`);
  await Promise.all([inbox, outbox].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));
  // The plugin may leave folders in its outbox the supervisor can't enter: opened up first, as the inbox is.
  // A tree too deep for full paths (ENAMETOOLONG) goes through `chmod -R`/`rm -rf`, which walk it relative to each folder;
  // what still stays is logged, never thrown: a worker's removal must end whatever the plugin left.
  const folders = () =>
    Promise.all([removeFolder(inbox), removeFolder(outbox)]).catch(async () => {
      await exec("chmod", ["-R", "u+rwx", inbox, outbox]).catch(() => undefined);
      await exec("rm", ["-rf", inbox, outbox]).catch((err: unknown) => console.error(`dispand-runner: a plugin's folders stay: ${String(err)}`));
    });
  // The network through its supervisor, but no model forwarder: a plugin never spends the runner's key.
  const worker = await sandbox
    .worker(data, cliHome, [files, inbox], { model: false, outbox, ...(narrowing ? { narrowing } : {}) })
    .catch(async (err: unknown) => {
      await folders();
      throw err;
    });
  // `PLUGIN_OUT` last: the plugin's own `env` doesn't move it.
  const run = worker.command([launch.command, ...launch.args], launch.cwd, { ...launch.env, PLUGIN_OUT: outbox });
  return {
    // Its own values stay the supervisor's to redact (they reach the worker by file only).
    launch: {
      command: run.command,
      args: run.args,
      env: run.env,
      cwd: data,
      inbox,
      outbox,
      secrets: Object.entries(launch.env).flatMap(([key, value]) => (key === "PLUGIN_ROOT" || key === "PLUGIN_DATA" ? [] : [value])),
    },
    remove: async () => {
      await worker.remove();
      await rm(cliHome, { recursive: true, force: true });
      await folders();
    },
  };
}

/** A runner tool whose config names its own image (`sandbox.image`). */
export type SandboxedTool = NonNullable<RunnerConfig["mcpServers"]>[string] & { sandbox: { image: string } };

/**
 * The launch that starts a runner tool in a worker of its own (`Sandbox.toolWorker`), from its
 * pinned image, with an empty scratch folder of its own as its only folder, and that worker's
 * removal, which takes the scratch folder too.
 */
export async function serveToolInWorker(
  sandbox: Sandbox,
  server: SandboxedTool,
  root: string,
  /** A session's: its worker, which the tool's route reaches at `localhost` (`EgressOptions.ownApp`). */
  ownApp?: () => Promise<string | undefined>,
  narrowing?: Narrowing,
): Promise<{ launch: PluginLaunch & { secrets: string[] }; remove(): Promise<void> }> {
  const scratch = join(root, "cli", `tool-${randomUUID()}`);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const remove = () => rm(scratch, { recursive: true, force: true });
  const env = server.env ?? {};
  let worker: Worker | undefined;
  try {
    const started = (worker = await sandbox.toolWorker(server.sandbox.image, scratch, ownApp, narrowing));
    const run = started.command([server.command, ...(server.args ?? [])], scratch, env);
    return {
      // Its own values stay the supervisor's to redact (they reach the worker by file only).
      launch: { command: run.command, args: run.args, env: run.env, cwd: scratch, secrets: Object.values(env) },
      remove: async () => {
        await started.remove();
        await remove();
      },
    };
  } catch (err) {
    // Its route and network too, when the worker was set up but its command couldn't be.
    await worker?.remove().catch(() => undefined);
    await remove();
    throw err;
  }
}

/**
 * How a listing or a poll starts one of the machine's own servers: on the machine as its config says, or in its own
 * worker from its image. Such a tool reads what the internet sends it: a poll never starts it.
 */
export async function startLocal(
  name: string,
  servers: RunnerConfig["mcpServers"],
  sandbox: Sandbox | undefined,
  root: string,
  poll = false,
): Promise<{ s: LocalServer; done: () => Promise<void> }> {
  const server = servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (!server) throw new Error(`this runner has no MCP server ${name} in its config`);
  if (!server.sandbox) return { s: server, done: async () => {} };
  if (poll) throw new Error("this runner tool runs in a worker of its own: it allows no polls on this runner");
  if (!sandbox) throw new Error(TOOL_NEEDS_GVISOR);
  // The runner's own words only: a folder's or Docker's error would name the runner's paths.
  const served = await serveToolInWorker(sandbox, server as SandboxedTool, root).catch((err: unknown) => {
    if (err instanceof Told) throw err;
    console.error(`dispand-runner: a runner tool's worker didn't start: ${(err as Error).message}`);
    throw new Error("this runner tool's worker didn't start: see the runner's log");
  });
  return { s: served.launch, done: () => served.remove().catch(() => undefined) };
}
