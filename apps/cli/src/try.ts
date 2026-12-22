// `npx dispand try`: a disposable demo workspace on this computer, in the browser. Its server
// (`try/server.ts`) is a bundle of its own next to this one, loaded only here.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { preflight } from "./check.ts";
import type { Run } from "./io.ts";
import { nodeCheck } from "./node.ts";
import { Stop } from "./stop.ts";

const PREFIX = "dispand-try-";
/** In each demo's directory: the process that runs it, so the next start knows whether it is left over. */
const OWNER_FILE = "pid";

/** Whether process `pid` still runs (a process we may not signal runs too). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes the demos' directories in `root` whose process is gone (a crash, a closed terminal, a
 * Windows Ctrl-C that skipped the exit handler). Only directories with our prefix and a pid file:
 * nothing else in the temporary folder is touched.
 */
export function sweep(root: string, alive = running): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(root)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(root, name);
    let pid: number;
    try {
      pid = Number(readFileSync(join(dir, OWNER_FILE), "utf8"));
    } catch {
      continue;
    }
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/**
 * Settings of the person's own Dispand, telemetry and providers' keys: the demo reads none of them
 * (its settings are its own), and its process drops them before any of its code loads.
 */
export function scrub(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (/^(DISPAND_|OTEL_|BETTER_AUTH_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_)|^(DATABASE_URL|PORT|HOST)$|_API_KEY$/i.test(name)) delete env[name];
  }
}

/**
 * Whether Node sends this process's HTTP through the environment's proxy (`NODE_USE_ENV_PROXY`,
 * `--use-env-proxy`): set at start, it would carry the demo's calls to itself, sign-in included, to
 * the proxy, and it can't be turned off from inside.
 */
export function proxied(env: NodeJS.ProcessEnv, execArgv: string[]): boolean {
  return env.NODE_USE_ENV_PROXY === "1" || execArgv.includes("--use-env-proxy") || (env.NODE_OPTIONS ?? "").includes("--use-env-proxy");
}

/** `npx dispand try [--no-open]`. */
export const run: Run = async (args, io) => {
  const { values } = parseArgs({ args, options: { "no-open": { type: "boolean" } } });
  // Nothing here leaves this computer: the demo needs no network.
  await preflight(io, "Checking what the demo needs:", [
    async () => nodeCheck(process.versions.node, process.platform, process.env),
    async () =>
      proxied(process.env, process.execArgv)
        ? {
            status: "problem",
            found: "Node.js sends HTTP through your proxy, and the demo talks to itself on this computer.",
            fix: "Run it with Node's proxy support off: without NODE_USE_ENV_PROXY=1, and without --use-env-proxy in NODE_OPTIONS.",
          }
        : undefined,
  ]);
  scrub(process.env);
  sweep(tmpdir());
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  writeFileSync(join(dir, OWNER_FILE), String(process.pid));
  // Every way out removes it.
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  // Ctrl-C ends it at once, before the server's graceful stop (registered later) can wait on its
  // Jobs or open pages: its database is in memory and its files are deleted anyway.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      io.say("Stopping the demo and deleting its data…");
      process.exit(0);
    });
  io.say("Starting a demo of Dispand on this computer: a made-up coffee roaster, with scripted agents.");
  const started = Date.now();
  const server = (await import(new URL("./try/server/server.mjs", import.meta.url).href)) as typeof import("./try/server.ts");
  const { url, signIn } = await server.start(dir).catch((err: unknown) => {
    // The bundle is minified: its message, not its code, is what helps.
    throw new Stop(`The demo didn't start: ${err instanceof Error ? err.message : String(err)}`);
  });
  const opened = !values["no-open"] && (await io.open(signIn));
  io.say(
    [
      `Ready in ${Math.round((Date.now() - started) / 1000)} s: ${url}`,
      opened ? "It opened in your browser, signed in." : `Open this link to sign in (once): ${signIn}`,
      "",
      "Everything here is made up, and the agents' replies are scripted: no model is called, and nothing leaves this",
      "computer unless you add something from the internet yourself. An approval waits in the Inbox: approve it",
      "and watch its Job finish.",
      "Press Ctrl-C to stop: the demo and its data are deleted.",
      "",
      "To run Dispand for real: https://github.com/polystartup/dispand/blob/main/docs/user/self-hosting/install.md",
    ].join("\n"),
  );
  // Until Ctrl-C: the server keeps the process alive, and its stop exits.
};
