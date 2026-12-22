// `dispand self-host`: a lasting Dispand server on this machine, with Docker Compose. It writes the
// reference Compose project (`deploy/compose.yaml`, as this release has it), an override that keeps it on
// this machine's loopback, and a `.env` of secrets made here; starts it, waits for its health check and
// opens the owner's sign-up page. An install already there is started or opened, never rewritten.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, openSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Io, Run } from "./io.ts";
import { Stop } from "./stop.ts";

const DOCS = "https://github.com/polystartup/dispand/blob/main/docs/user/self-hosting";
/** `!override` in the override file needs it. */
const MIN_COMPOSE = "2.24.4";
/** Before it, neighbor hosts could reach a port published on the loopback (install.md). */
const SAFE_ENGINE = "28.3.3";
/** The two images and the first data, with room to spare. */
const MIN_FREE = 2 * 1024 ** 3;
/** How long the server gets to pass its own health check (`/api/health`, every 30 s). */
const WAIT_SECONDS = 300;
const SECRETS = ["DISPAND_AUTH_SECRET", "DISPAND_SECRET_KEY", "DISPAND_SETUP_CODE", "DISPAND_POSTGRES_PASSWORD"] as const;

/**
 * What Compose reads from the environment for this project: `COMPOSE_*` and every variable its files
 * (`compose.yaml` and our override) name, read from the files themselves so a new one is covered too. Left out of the commands it runs, so a shell
 * set up for another project can't change which files, project, port or secrets they use: `.env` alone decides.
 */
export function ambient(composeYaml: string) {
  const names = new Set([...composeYaml.matchAll(/\$\{([A-Za-z0-9_]+)/g)].map((m) => m[1]!));
  return (name: string) => name.startsWith("COMPOSE_") || names.has(name);
}

// 127.0.0.1, not localhost: the one address Docker publishes on, so nothing else on ::1 answers in its place.
export const OVERRIDE = `# Written by npx dispand self-host: Dispand on this machine only, at http://127.0.0.1:<DISPAND_PORT>.
# To expose it, put HTTPS in front of it: ${DOCS}/reverse-proxy.md
services:
  app:
    ports: !override
      - "127.0.0.1:\${DISPAND_PORT:?}:3000"
    environment:
      BETTER_AUTH_URL: http://127.0.0.1:\${DISPAND_PORT:?}
`;

/** What the flow does outside its own files: real ones in `hostIo`, fakes in tests. */
export type HostIo = {
  /** Runs a command; `quiet`: its output is returned instead of shown. A missing command is code 127. */
  run(file: string, args: string[], options?: { cwd?: string; quiet?: boolean }): Promise<{ code: number; out: string; err: string }>;
  /** Undefined when nobody answers (no terminal): the defaults hold. */
  ask: ((question: string) => Promise<string>) | undefined;
  /** False when no browser could be started. */
  open(url: string): Promise<boolean>;
  say(text: string): void;
  portFree(port: number): Promise<boolean>;
  /** Bytes free where `path` (or its closest existing parent) lives; undefined when unknown. */
  freeBytes(path: string): number | undefined;
};

export type SelfHostOptions = { dir: string; port: number; project: string; platform: string; composeYaml: string };

export function atLeast(version: string, min: string) {
  const a = version.replace(/^v/, "").split(/[.+-]/).map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]!;
  return true;
}

export function readEnv(text: string) {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) env[m[1]!] = m[2]!.trim();
  }
  return env;
}

/** Secrets as `install.md` makes them: the database password in hex (it goes in a URL), the key 32 bytes in base64. */
function newEnv(project: string, port: number) {
  const b64 = (n: number) => randomBytes(n).toString("base64");
  return [
    "# Written by npx dispand self-host. It holds the keys to everything this install stores: keep a copy apart",
    "# from your backups, and never replace it once the install has started.",
    `COMPOSE_PROJECT_NAME=${project}`,
    `DISPAND_PORT=${port}`,
    "DISPAND_HOST=127.0.0.1",
    `DISPAND_AUTH_SECRET=${b64(32)}`,
    `DISPAND_SECRET_KEY=${b64(32)}`,
    `DISPAND_SETUP_CODE=${randomBytes(24).toString("base64url")}`,
    `DISPAND_POSTGRES_PASSWORD=${randomBytes(24).toString("hex")}`,
    "",
  ].join("\n");
}

/** Where `writeOnce` stages a file; one left by a run cut short is removed by the next. */
const STAGED = /^(\.env|compose\.yaml|compose\.override\.yaml)\.\d+\.tmp$/;

/**
 * Never over an existing file (one there is from this install, or the person's). Written whole beside it,
 * then linked in, so a run cut short leaves it whole or absent. `secret`: readable by this account only
 * before anything is written to it.
 */
async function writeOnce(io: HostIo, platform: string, path: string, text: string, secret = false) {
  if (existsSync(path)) return;
  const tmp = `${path}.${process.pid}.tmp`;
  // Written through the handle made with it, so a file put in its place meanwhile never gets the text.
  const fd = openSync(tmp, "wx", secret ? 0o600 : 0o644);
  try {
    // On Windows the mode is ignored: only this account keeps access, or nothing is written.
    if (secret && platform === "win32") {
      const acl = await io.run("icacls", [tmp, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { quiet: true });
      if (acl.code !== 0)
        throw new Stop(`Couldn't make ${path} readable by your account only (icacls): nothing was written. Choose another folder with --dir.`);
    }
    writeFileSync(fd, text);
    linkSync(tmp, path);
  } finally {
    closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

async function checkDocker(io: HostIo, platform: string) {
  const engine = await io.run("docker", ["version", "--format", "{{.Server.Version}}"], { quiet: true });
  if (engine.code === 127)
    throw new Stop(
      "Docker isn't installed. Install Docker Desktop (macOS, Windows) or Docker Engine (Linux), https://docs.docker.com/get-started/get-docker/, then run this again.",
    );
  if (engine.code !== 0) {
    const why = engine.err.trim().split("\n").at(-1) ?? "";
    throw new Stop(
      `Docker isn't running, or doesn't let you in${why ? ` (${why})` : ""}. Start Docker Desktop, or on Linux the Docker service (sudo systemctl start docker) and check that your account may use it (docker version), then run this again.`,
    );
  }
  const compose = await io.run("docker", ["compose", "version", "--short"], { quiet: true });
  if (compose.code !== 0 || !atLeast(compose.out.trim(), MIN_COMPOSE))
    throw new Stop(
      `This needs Docker Compose ${MIN_COMPOSE} or later (docker compose version). Update Docker Desktop, or on Linux install the docker-compose-plugin package, then run this again.`,
    );
  // Installed elsewhere, the app would not be at this machine's 127.0.0.1, which the browser opens.
  // Docker resolves its own endpoint (DOCKER_CONTEXT, DOCKER_HOST, the current context) in what it inspects.
  const context = await io.run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { quiet: true });
  const endpoint = context.out.trim();
  if (context.code !== 0 || !/^(unix|npipe):\/\//.test(endpoint))
    throw new Stop(
      `Docker points to ${endpoint || "an endpoint it can't name"}, which may be another machine: this installs on this one. Switch to your local Docker (docker context use default, and unset DOCKER_CONTEXT and DOCKER_HOST if you set them), then run this again.`,
    );
  if (platform === "linux" && !atLeast(engine.out.trim(), SAFE_ENGINE))
    io.say(
      `Warning: Docker Engine ${engine.out.trim()} may let other hosts on your network reach a port kept on this machine. Update it to ${SAFE_ENGINE} or later.`,
    );
}

/** The project's services with their state, as Compose lists them (one JSON per line, or one array). */
async function services(io: HostIo, dir: string) {
  const ps = await io.run("docker", ["compose", "ps", "--all", "--format", "json"], { cwd: dir, quiet: true });
  if (ps.code !== 0) return [];
  return ps.out
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => JSON.parse(line) as object | object[]) as { Service: string; State: string; Health?: string }[];
}

export async function selfHost(io: HostIo, options: SelfHostOptions) {
  const { dir, platform, composeYaml } = options;
  let { port, project } = options;
  await checkDocker(io, platform);

  const envPath = join(dir, ".env");
  const existing = existsSync(envPath) ? readEnv(readFileSync(envPath, "utf8")) : undefined;
  if (existing) {
    const missing = [...SECRETS, "DISPAND_PORT", "COMPOSE_PROJECT_NAME"].filter((name) => !existing[name]);
    if (missing.length)
      throw new Stop(
        `${envPath} lacks ${missing.join(", ")}. This never makes new secrets for an install that may hold data: restore your copy of that file, then run this again.`,
      );
    if (Number(existing.DISPAND_PORT) !== port || existing.COMPOSE_PROJECT_NAME !== project)
      io.say(`Dispand is already installed in ${dir}: it keeps its port ${existing.DISPAND_PORT} and project ${existing.COMPOSE_PROJECT_NAME}.`);
    port = Number(existing.DISPAND_PORT);
    project = existing.COMPOSE_PROJECT_NAME!;
  } else {
    const label = `label=com.docker.compose.project=${project}`;
    const lists = [
      await io.run("docker", ["volume", "ls", "-q", "--filter", label], { quiet: true }),
      await io.run("docker", ["ps", "-aq", "--filter", label], { quiet: true }),
    ];
    // Unread, a project's data would look absent and get new secrets.
    if (lists.some((list) => list.code !== 0))
      throw new Stop(
        "Docker couldn't list its volumes and containers, so this can't tell whether Dispand is already there. Check docker volume ls, then run this again.",
      );
    const found = lists.flatMap((list) => list.out.split("\n")).filter((line) => line.trim());
    if (found.length)
      throw new Stop(
        [
          `A Compose project named ${project} already exists on this machine (containers or data volumes), and ${dir} holds no secrets for it.`,
          "This never gives existing data new secrets, and never deletes it. If it is your Dispand, start it from its own folder,",
          `or put its .env back in ${dir} and run this again. To install another Dispand beside it, choose --project <name> and --port <port>.`,
        ].join("\n"),
      );
    if (existsSync(dir) && readdirSync(dir).some((file) => !STAGED.test(file)))
      throw new Stop(`${dir} isn't empty and holds no Dispand install: choose another folder with --dir.`);
  }

  const appRunning = existing ? (await services(io, dir)).some((s) => s.Service === "app" && s.State === "running") : false;
  if (!appRunning) {
    if (!(await io.portFree(port)))
      throw new Stop(
        existing
          ? `Port ${port}, which this install uses, is taken by another program. Stop that program, or change DISPAND_PORT in ${envPath}, then run this again.`
          : `Port ${port} on this machine is taken by another program. Choose another with --port, for example --port ${port === 3080 ? 3090 : 3080}.`,
      );
    const free = io.freeBytes(dir);
    if (free !== undefined && free < MIN_FREE)
      throw new Stop(
        `Only ${(free / 1024 ** 3).toFixed(1)} GiB is free on the disk of ${dir}; Dispand needs 2 GiB to start. Free some space, then run this again.`,
      );
    if (existing && io.ask) {
      const yes = (await io.ask(`Dispand is installed in ${dir} but isn't running. Start it? [Y/n] `)).trim().toLowerCase();
      if (yes && yes !== "y" && yes !== "yes") throw new Stop(`Nothing changed. Start it later with: cd "${dir}" && docker compose up -d`);
    }
  }

  if (!existing) {
    io.say(`Installing Dispand in ${dir}.`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  for (const file of readdirSync(dir)) if (STAGED.test(file)) rmSync(join(dir, file), { force: true });
  if (!existing) await writeOnce(io, platform, envPath, newEnv(project, port), true);
  // Missing after a run cut short; else kept as they are, with the person's changes.
  await writeOnce(io, platform, join(dir, "compose.yaml"), composeYaml);
  await writeOnce(io, platform, join(dir, "compose.override.yaml"), OVERRIDE);

  io.say(appRunning ? "Dispand is running: checking its health." : "Starting Dispand. The first time, it downloads its images: a few minutes.");
  const up = await io.run("docker", ["compose", "up", "--detach", "--wait", "--wait-timeout", String(WAIT_SECONDS)], { cwd: dir });
  if (up.code !== 0) {
    const bad = (await services(io, dir)).filter((s) => s.State !== "running" || (s.Health && s.Health !== "healthy"));
    const names = bad.length ? bad.map((s) => s.Service) : ["app"];
    throw new Stop(
      [
        `Dispand didn't start: ${bad.map((s) => `${s.Service} is ${s.Health || s.State}`).join(", ") || "Compose failed"}. Its data and secrets are kept.`,
        "Read the logs, then run this again:",
        ...names.map((name) => `  cd "${dir}" && docker compose logs ${name}`),
        `Help: ${DOCS}/troubleshooting.md`,
      ].join("\n"),
    );
  }

  // `/setup` until the owner exists (a run cut short may not have got there), then the app sends it to the sign-in page.
  const url = `http://127.0.0.1:${port}/setup`;
  const opened = await io.open(url);
  io.say(
    [
      "",
      `Dispand is running at http://127.0.0.1:${port}, on this machine only. ${opened ? `Opened ${url} in your browser.` : `Open ${url} in your browser.`}`,
      "The first visit creates the owner account. It asks for a setup code: it is DISPAND_SETUP_CODE in",
      `  ${envPath}`,
      "Open that file to copy it. It isn't shown here, so it stays out of your terminal.",
      "",
      `Files: ${dir}`,
      "  compose.yaml, compose.override.yaml (this machine only), .env (the secrets, readable only by you).",
      "  Keep a copy of .env apart from your backups: without it the data can't be opened.",
      `From ${dir}:`,
      "  Stop:    docker compose stop",
      "  Start:   docker compose start",
      `  Update:  docker compose pull && docker compose up -d   (see ${DOCS}/upgrade.md)`,
      `  Back up: ${DOCS}/backup.md`,
      "  Remove:  docker compose down   (keeps the data; docker compose down --volumes deletes it for good)",
      `To reach it from other machines, put HTTPS in front of it: ${DOCS}/reverse-proxy.md`,
      "Next, add a runner for agents that use Claude Code or Codex: npx dispand runner",
    ].join("\n"),
  );
}

/** Whether nothing listens on `port` on 127.0.0.1. */
async function portFree(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function freeBytes(path: string) {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const stats = statfsSync(at);
    return stats.bavail * stats.bsize;
  } catch {
    return undefined;
  }
}

const hostIo = (
  interactive: boolean,
  ask: (question: string) => Promise<string>,
  open: (url: string) => Promise<boolean>,
  isAmbient: (name: string) => boolean,
): HostIo => ({
  run: (file, args, { cwd, quiet } = {}) =>
    new Promise((resolve) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !isAmbient(name)));
      const child = spawn(file, args, { cwd, env, stdio: ["ignore", quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk) => (out += chunk));
      child.stderr?.on("data", (chunk) => (err += chunk));
      child.on("error", (error: NodeJS.ErrnoException) => resolve({ code: error.code === "ENOENT" ? 127 : 1, out: "", err: "" }));
      child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    }),
  ask: interactive ? ask : undefined,
  open,
  say: (text) => console.log(text),
  portFree,
  freeBytes,
});

/** `deploy/compose.yaml` as this release has it, put in by `build.ts`. */
declare const COMPOSE_YAML: string;

/** `npx dispand self-host [--dir <folder>] [--port <port>] [--project <name>]`. */
export const run: Run = async (args, io: Io) => {
  const { values } = parseArgs({ args, options: { dir: { type: "string" }, port: { type: "string" }, project: { type: "string" } } });
  const port = Number(values.port ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Stop(`${values.port} isn't a port: choose one from 1 to 65535.`);
  const project = values.project ?? "dispand";
  // Compose's own rule for project names.
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Stop(`${project} isn't a Compose project name: lowercase letters, digits, - and _.`);
  const dir = resolve(values.dir ?? join(homedir(), ".dispand", "server"));
  await selfHost(
    hostIo(
      Boolean(process.stdin.isTTY),
      (question) => io.ask(question),
      (url) => io.open(url),
      ambient(COMPOSE_YAML + OVERRIDE),
    ),
    { dir, port, project, platform: platform(), composeYaml: COMPOSE_YAML },
  );
};
