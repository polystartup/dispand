import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { serveInWorker } from "./plugins.ts";
import type { Sandbox } from "./worker.ts";

const launch = (root: string) => ({
  command: "node",
  args: ["server.js"],
  cwd: join(root, "files"),
  env: { PLUGIN_ROOT: join(root, "files"), PLUGIN_DATA: join(root, "data"), API_KEY: "k1" },
});

/** A sandbox whose worker runs nothing: `fails` makes its start fail. */
function fakeSandbox(fails = false) {
  const remove = vi.fn(async () => undefined);
  const worker = vi.fn(async () => {
    if (fails) throw new Error("no docker");
    return {
      command: (argv: string[], _cwd: string, env: NodeJS.ProcessEnv) => ({ command: "docker", args: argv, env: env as Record<string, string> }),
      remove,
    };
  });
  return { sandbox: { worker } as unknown as Sandbox, worker, remove };
}

test("a plugin's worker mounts its files and an inbox of its own, read-only, writes to an outbox of its own, and its removal takes both", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-root-"));
  const { sandbox, worker, remove } = fakeSandbox();
  const served = await serveInWorker(sandbox, launch(root), root);
  expect(served.launch.inbox.startsWith(join(root, "cli", "plugin-in-"))).toBe(true);
  expect(worker).toHaveBeenCalledWith(join(root, "data"), expect.stringContaining(join(root, "cli", "plugin-")), [join(root, "files"), served.launch.inbox], {
    model: false,
    outbox: served.launch.outbox,
  });
  expect(served.launch.outbox.startsWith(join(root, "cli", "plugin-out-"))).toBe(true);
  expect(served.launch.env.PLUGIN_OUT).toBe(served.launch.outbox);
  expect(served.launch).toMatchObject({ command: "docker", args: ["node", "server.js"], cwd: join(root, "data"), secrets: ["k1"] });
  expect(await readdir(join(root, "cli"))).toContain(served.launch.inbox.split("/").pop());
  await served.remove();
  expect(remove).toHaveBeenCalled();
  expect(await readdir(join(root, "cli"))).toEqual([]);
});

test("a worker that doesn't start leaves no inbox or outbox behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-root-"));
  await expect(serveInWorker(fakeSandbox(true).sandbox, launch(root), root)).rejects.toThrow("no docker");
  expect(await readdir(join(root, "cli"))).toEqual([]);
});
