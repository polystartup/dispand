// The packed `npx dispand try`, end to end, as a visitor runs it: `node test/try-smoke.mjs <dispand-x.y.z.tgz>`.
// In an empty directory, with an empty home and temporary folder and someone's Dispand settings,
// telemetry endpoint and provider keys in the environment, it waits for the sign-in link, signs in,
// approves the waiting invoice, sees order #1042 turn Invoiced, stops the demo and checks that
// nothing is left behind and that the demo never reached past this computer (no-network.mjs).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import console from "node:console";
import process from "node:process";
import { setTimeout } from "node:timers";
import { pathToFileURL, URL } from "node:url";

const tarball = resolve(process.argv[2] ?? "");
if (!existsSync(tarball)) throw new Error("usage: node test/try-smoke.mjs <dispand tarball>");
const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "try-smoke-"));
const [cwd, home, temp, cache] = ["cwd", "home", "tmp", "npm-cache"].map((name) => join(root, name));
for (const dir of [cwd, home, temp, cache]) mkdirSync(dir);
const guardLog = join(root, "guard.log");

// Unreachable addresses (TEST-NET-1): the demo must ignore every one of them.
const hostile = {
  DATABASE_URL: "postgres://user:pw@192.0.2.1:5432/dispand",
  PORT: "1",
  HOST: "0.0.0.0",
  BETTER_AUTH_URL: "http://192.0.2.1",
  BETTER_AUTH_SECRET: "not-the-demo's",
  DISPAND_SERVER: "https://192.0.2.1",
  DISPAND_PUSH_URL: "https://192.0.2.1",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://192.0.2.1:4318",
  OTEL_TRACES_EXPORTER: "otlp",
  ANTHROPIC_API_KEY: "sk-ant-not-real",
  ANTHROPIC_BASE_URL: "http://192.0.2.1",
  OPENAI_API_KEY: "sk-not-real",
  OPENAI_BASE_URL: "http://192.0.2.1",
  // A proxy, which the demo must not use (Node's own proxy support is off: with it, the demo refuses to start).
  HTTP_PROXY: "http://192.0.2.1:3128",
  HTTPS_PROXY: "http://192.0.2.1:3128",
};
const env = {
  ...process.env,
  ...hostile,
  HOME: home,
  USERPROFILE: home,
  TMPDIR: temp,
  TEMP: temp,
  TMP: temp,
  npm_config_cache: cache,
  npm_config_update_notifier: "false",
  // npx installs the local tarball, which bundles everything: online, npm first spends about 75 s on
  // requests (the audit) that the unreachable proxy above never answers.
  npm_config_offline: "true",
  TRY_GUARD_LOG: guardLog,
  NODE_OPTIONS: `--import=${pathToFileURL(resolve(import.meta.dirname, "no-network.mjs")).href}`,
};

const started = Date.now();
const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
const args = ["--yes", "--package", tarball, "dispand", "try", "--no-open"];
// On Windows `npx` is a `.cmd` script, which needs a shell: npm's own script, run by this Node, doesn't.
const npxCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
const npx = (stdio) => (windows ? spawn(process.execPath, [npxCli, ...args], { cwd, env, stdio }) : spawn("npx", args, { cwd, env, detached: true, stdio }));
// Ctrl-C signals the terminal's whole process group: npx and the demo under it. Windows has no
// signal to send another process, so its stop is a kill of the tree, and the next start sweeps.
const stop = (proc) => {
  if (windows) return void spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"]);
  try {
    process.kill(-proc.pid, "SIGINT");
  } catch (err) {
    // The whole group is gone already (a demo that didn't start).
    if (err.code !== "ESRCH") throw err;
  }
};
const child = npx(["ignore", "pipe", "pipe"]);
let output = "";
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
const exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));

async function until(what, check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${output}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

try {
  const link = await until("the sign-in link", () => /sign in \(once\): (http:\/\/127\.0\.0\.1:\d+\/try\/\S+)/.exec(output)?.[1], 300_000);
  console.log(`[smoke] link after ${seconds()}`);
  const origin = new URL(link).origin;
  const signIn = await globalThis.fetch(link, { redirect: "manual" });
  if (signIn.status !== 303) throw new Error(`sign-in link answered ${signIn.status}`);
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if ((await globalThis.fetch(link, { redirect: "manual" })).status === 303) throw new Error("the sign-in link worked twice");
  const rpc = async (path, input) => {
    const res = await globalThis.fetch(`${origin}/api/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": "orpc", origin, cookie },
      body: JSON.stringify({ json: input }),
    });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()).json;
  };
  const question = await until("the waiting approval", async () => (await rpc("questions/list", { status: "pending" }))[0], 120_000);
  console.log(`[smoke] approval waiting after ${seconds()}`);
  await rpc("questions/answer", { questionId: question.id, answer: { kind: "permission", decision: "allow" } });
  const orders = (await rpc("tables/list", {})).find((t) => t.name === "Wholesale orders");
  await until(
    "order #1042 to turn Invoiced",
    async () => {
      const row = JSON.stringify((await rpc("rows/list", { tableId: orders.id })).rows.find((r) => JSON.stringify(r).includes("#1042")));
      return row.includes('"invoiced"');
    },
    60_000,
  );
  console.log(`[smoke] #1042 Invoiced after ${seconds()}`);
  // Every Job the demo started ends: the scripted ones say what they did, none is left open.
  await until("every Job to succeed", async () => (await rpc("runs/list", {})).every((run) => run.status === "succeeded"), 60_000);
  console.log(`[smoke] every Job succeeded after ${seconds()}`);
} finally {
  stop(child);
}
await exited;

const left = (dir) => readdirSync(dir).filter((name) => name.startsWith("dispand-try-"));
if (windows) {
  // A second start removes what the killed one left, then is stopped the same way.
  const again = npx(["ignore", "pipe", "inherit"]);
  let more = "";
  again.stdout.on("data", (c) => (more += c));
  await until("the second start", () => more.includes("sign in (once)"), 300_000);
  if (left(temp).length !== 1) throw new Error(`the second start didn't sweep the first's data: ${left(temp).join(", ")}`);
  stop(again);
  await new Promise((done) => again.on("exit", done));
} else {
  // npx ends at the signal; the demo deletes its data on its way out, which ends it.
  await until("the demo to delete its data", () => left(temp).length === 0, 30_000);
  console.log(`[smoke] data deleted after ${seconds()}`);
}
if (readdirSync(home).length) throw new Error(`written to the home directory: ${readdirSync(home).join(", ")}`);
if (readdirSync(cwd).length) throw new Error(`written to the working directory: ${readdirSync(cwd).join(", ")}`);
const lines = existsSync(guardLog) ? readFileSync(guardLog, "utf8").trim().split("\n") : [];
// One `armed` line per demo started (two on Windows).
const reached = lines.filter((line) => line !== "armed");
if (lines.length - reached.length !== (windows ? 2 : 1)) throw new Error("the no-network guard didn't run in every demo started");
if (reached.length) throw new Error(`the demo reached past this computer:\n${reached.join("\n")}`);
rmSync(root, { recursive: true, force: true });
console.log("[smoke] passed");
