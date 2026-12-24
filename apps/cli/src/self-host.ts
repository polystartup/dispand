// `dispand self-host`: a lasting Dispand server on this machine, with Docker Compose. It writes the
// reference Compose project (`deploy/compose.yaml`, as this release has it), an override that keeps it on
// this machine's loopback, and a `.env` of secrets made here; starts it, waits for its health check and
// opens the owner's sign-up page. An install already there is started or opened, never rewritten.
// With `--domain`, the override is `deploy/compose.https.yaml` instead: Caddy, published on ports 80 and 443,
// serves the name over HTTPS with a certificate it gets and renews; an install on this machine only gains it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { closeSync, existsSync, linkSync, openSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { connect, createServer } from "node:net";
import { homedir, networkInterfaces, platform, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { command, preflight, type Out, type Result } from "./check.ts";
import { freeBytes, type Io, type Run } from "./io.ts";
import { nodeCheck } from "./node.ts";
import { Stop } from "./stop.ts";

const DOCS = "https://github.com/polystartup/dispand/blob/main/docs/user/self-hosting";
/** `!override` in the override file needs it. */
const MIN_COMPOSE = "2.24.4";
/** Before it, neighbor hosts could reach a port published on the loopback (install.md). */
const SAFE_ENGINE = "28.3.3";
/** The two images unpacked (the app's 1.24 GB, PostgreSQL's 0.68 GB in December 2026) and the first data. */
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
export type HostIo = Out & {
  /** Runs a command; `quiet`: its output is returned instead of shown. A missing command is code 127. */
  run(file: string, args: string[], options?: { cwd?: string; quiet?: boolean }): Promise<{ code: number; out: string; err: string }>;
  /** Undefined when nobody answers (no terminal): the defaults hold. */
  ask: ((question: string) => Promise<string>) | undefined;
  /** False when no browser could be started. */
  open(url: string): Promise<boolean>;
  /** Whether nothing listens on `port` here. */
  portFree(port: number): Promise<boolean>;
  /** The addresses `name` resolves to here; none when it doesn't. */
  resolve(name: string): Promise<string[]>;
  /** This machine's own addresses, loopback left out. */
  addresses(): string[];
  /** Whether `https://<host>/api/health`, asked of this machine's port 443, answers 200 with a valid certificate within `seconds`. */
  secure(host: string, seconds: number): Promise<boolean>;
  /** Bytes free where `path` (or its closest existing parent) lives; undefined when unknown. */
  freeBytes(path: string): number | undefined;
};

/**
 * `domain`: the name to serve over HTTPS, from `--domain`. `httpsOverride`: `deploy/compose.https.yaml` as this
 * release has it, written as the override of an install with a domain.
 */
export type SelfHostOptions = {
  dir: string;
  port: number;
  project: string;
  platform: string;
  composeYaml: string;
  httpsOverride: string;
  domain?: string | undefined;
};

/** A name a certificate can be issued for: lowercase labels, the last one not a number (so no IP address). */
export const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** How long the certificate gets to arrive after the start: Caddy asks for it at once. */
const CERT_SECONDS = 120;

export function atLeast(version: string, min: string) {
  const a = version.replace(/^v/, "").split(/[.+-]/).map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]!;
  return true;
}

/** Quotes and comments are left out of the values, as Compose does. After `A= `, parseEnv takes the next line as the value. */
export const readEnv = (text: string) => parseEnv(text.replace(/[ \t]+$/gm, "")) as Record<string, string>;

/** Secrets as `install.md` makes them: the database password in hex (it goes in a URL), the key 32 bytes in base64. */
function newEnv(project: string, port: number, host = "127.0.0.1") {
  const b64 = (n: number) => randomBytes(n).toString("base64");
  return [
    "# Written by npx dispand self-host. It holds the keys to everything this install stores: keep a copy apart",
    "# from your backups, and never replace it once the install has started.",
    `COMPOSE_PROJECT_NAME=${project}`,
    `DISPAND_PORT=${port}`,
    `DISPAND_HOST=${host}`,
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
 * Never over an existing file (one there is from this install, or the person's), unless `replace`. Written whole
 * beside it, then linked (or renamed) in, so a run cut short leaves it whole: absent, as it was, or new.
 * `secret`: readable by this account only before anything is written to it.
 */
async function writeOnce(io: HostIo, platform: string, path: string, text: string, { secret = false, replace = false } = {}) {
  if (!replace && existsSync(path)) return;
  const tmp = `${path}.${process.pid}.tmp`;
  // Written through the handle made with it, so a file put in its place meanwhile never gets the text.
  let fd = openSync(tmp, "wx", secret ? 0o600 : 0o644);
  try {
    // On Windows the mode is ignored: only this account keeps access, or nothing is written.
    if (secret && platform === "win32") {
      const acl = await io.run("icacls", [tmp, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { quiet: true });
      if (acl.code !== 0)
        throw new Stop(`Couldn't make ${path} readable by your account only (icacls): nothing was written. Choose another folder with --dir.`);
    }
    writeFileSync(fd, text);
    closeSync(fd);
    fd = -1;
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  } finally {
    if (fd >= 0) closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

/** Docker and Compose, as `install.md` asks for them, on this machine; `usable`: the next checks can ask it. */
/** `usable`: Docker and Compose can run the project; `daemon`: Docker alone answers on this machine. */
async function dockerChecks(io: HostIo, platform: string, https: boolean): Promise<{ usable: boolean; daemon: boolean; results: Result[] }> {
  const desktop = platform === "darwin" || platform === "win32";
  const engine = await io.run("docker", ["version", "--format", "{{.Server.Version}}"], { quiet: true });
  if (engine.code === 127) {
    const page = { darwin: "desktop/setup/install/mac-install/", win32: "desktop/setup/install/windows-install/" }[platform] ?? "engine/install/";
    return {
      usable: false,
      daemon: false,
      results: [
        {
          status: "problem",
          found: "Docker isn't installed.",
          fix: `Install ${desktop ? "Docker Desktop" : "Docker Engine"}: https://docs.docker.com/${page}`,
        },
      ],
    };
  }
  if (engine.code !== 0) {
    const why = engine.err.trim().split("\n").at(-1) ?? "";
    return {
      usable: false,
      daemon: false,
      results: [
        {
          status: "problem",
          found: `Docker is installed but isn't running, or doesn't let you in${why ? ` (${why})` : ""}.`,
          fix: desktop
            ? "Start Docker Desktop."
            : `Start it (${command("sudo systemctl start docker")}), and check that your account may use it (${command("docker version")}).`,
        },
      ],
    };
  }
  const version = engine.out.trim();
  const results: Result[] = [];
  // Installed elsewhere, the app would not be at this machine's 127.0.0.1, which the browser opens.
  // Docker resolves its own endpoint (DOCKER_CONTEXT, DOCKER_HOST, the current context) in what it inspects.
  const context = await io.run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { quiet: true });
  const endpoint = context.out.trim();
  if (context.code !== 0 || !/^(unix|npipe):\/\//.test(endpoint))
    results.push({
      status: "problem",
      found: `Docker points to ${endpoint || "an endpoint it can't name"}, which may be another machine: this installs on this one.`,
      fix: `Switch to your local Docker: ${command("docker context use default")}, and unset DOCKER_CONTEXT and DOCKER_HOST if you set them.`,
    });
  // With Caddy, the app has an IPv6 address on the project's network: an older Engine may route other hosts to it directly.
  else if (https && !atLeast(version, SAFE_ENGINE))
    results.push({
      status: "problem",
      found: `Docker Engine ${version} may let other hosts reach the app without going through Caddy.`,
      fix: `Update it to ${SAFE_ENGINE} or later.`,
    });
  else if (platform === "linux" && !atLeast(version, SAFE_ENGINE))
    results.push({
      status: "warning",
      found: `Docker Engine ${version} may let other hosts on your network reach a port kept on this machine.`,
      fix: `Update it to ${SAFE_ENGINE} or later.`,
    });
  else results.push({ status: "ok", found: `Docker ${version}, on this machine` });
  const compose = await io.run("docker", ["compose", "version", "--short"], { quiet: true });
  const composeVersion = compose.code === 0 ? compose.out.trim() : "";
  results.push(
    atLeast(composeVersion || "0", MIN_COMPOSE)
      ? { status: "ok", found: `Docker Compose ${composeVersion}` }
      : {
          status: "problem",
          found: `${composeVersion ? `Docker Compose ${composeVersion}` : "Docker Compose isn't installed"}: this needs ${MIN_COMPOSE} or later.`,
          fix: desktop ? "Update Docker Desktop." : "Install or update the docker-compose-plugin package.",
        },
  );
  return { usable: results.every((result) => result.status !== "problem"), daemon: context.code === 0 && /^(unix|npipe):\/\//.test(endpoint), results };
}

/** The images `compose.yaml` names, with `${NAME:-default}` as `.env` sets it. */
export function images(composeYaml: string, env: Record<string, string> = {}) {
  return [...composeYaml.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) =>
    m[1]!.replace(/\$\{(\w+):-([^}]*)\}/g, (_, name: string, fallback: string) => env[name] || fallback),
  );
}

/**
 * Each image is already here, or its registry has it (`docker manifest inspect`: no download). A warning when not:
 * this asks from here, and Docker may pull through a proxy or mirror of its own.
 */
async function imagesCheck(io: HostIo, composeYaml: string, env?: Record<string, string>): Promise<Result> {
  const missing: string[] = [];
  let toDownload = 0;
  for (const image of images(composeYaml, env)) {
    if ((await io.run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { quiet: true })).code === 0) continue;
    toDownload++;
    if ((await io.run("docker", ["manifest", "inspect", image], { quiet: true })).code !== 0) missing.push(image);
  }
  const named = (list: string[]) => list.map((image) => image.replace(/@sha256:\w+$/, "")).join(" and ");
  if (missing.length) {
    const registries = [...new Set(missing.map((image) => (/^[^/]+\.[^/]+\//.test(image) ? image.split("/")[0]! : "Docker Hub")))];
    return {
      status: "warning",
      found: `${named(missing)} may not download: ${registries.join(" and ")} didn't answer here.`,
      fix: `If starting fails, check that this machine reaches ${registries.join(" and ")}, and Docker's proxy settings if you use one.`,
    };
  }
  return { status: "ok", found: toDownload ? "Its images can be downloaded (about 0.4 GB)" : "Its images are already here" };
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

/** Whether `host` resolves to an address of this machine, which the certificate needs. */
async function nameCheck(io: HostIo, host: string): Promise<Result> {
  const found = await io.resolve(host);
  if (!found.length)
    return {
      status: "problem",
      found: `${host} doesn't resolve to an address yet, so no certificate can be issued for it.`,
      fix: "Point its DNS record (A, and AAAA for IPv6) to this machine's public address, wait until it resolves, then run this again.",
    };
  const mine = io.addresses();
  const elsewhere = found.filter((address) => !mine.includes(address));
  if (!elsewhere.length) return { status: "ok", found: `${host} points to this machine (${found.join(", ")})` };
  // Behind a router or a cloud's NAT, the public address is on neither interface: only the person knows.
  return {
    status: "warning",
    found: `${host} points to ${elsewhere.join(", ")}, which isn't an address of this machine.`,
    fix: "If that address is your router's or your cloud's and it forwards ports 80 and 443 here, go on. Otherwise correct the name's DNS record: the certificate can't arrive until it points here.",
  };
}

/** Ports 80 and 443, which Caddy publishes: free, or held by this install's own Caddy. */
async function httpsPortsCheck(io: HostIo, running: { Service: string; State: string }[]): Promise<Result> {
  // Its own Caddy holds them on a rerun.
  if (running.some((s) => s.Service === "caddy" && s.State === "running")) return { status: "ok", found: "Caddy is running on ports 80 and 443" };
  const taken = [];
  for (const p of [80, 443]) if (!(await io.portFree(p))) taken.push(p);
  if (!taken.length) return { status: "ok", found: "Ports 80 and 443 are free" };
  return {
    status: "problem",
    found: `${taken.length > 1 ? "Ports 80 and 443 are" : `Port ${taken[0]} is`} taken by another program: Caddy needs 80 and 443 to get the certificate and serve Dispand.`,
    fix: `Stop that program (a web server already on this machine?), or put Dispand behind it instead: ${DOCS}/reverse-proxy.md`,
  };
}

/** `.env`'s text with `DISPAND_HOST` set to `host`, every other line kept. */
function withHost(text: string, host: string) {
  const line = `DISPAND_HOST=${host}`;
  return /^\s*DISPAND_HOST=.*$/m.test(text) ? text.replace(/^\s*DISPAND_HOST=.*$/m, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
}

/** An install whose `.env` names a domain but that has no override: how it is reached can't be told. */
function unclear(envPath: string, overridePath: string, host: string): Result {
  return {
    status: "problem",
    found: `${envPath} serves Dispand at ${host}, but ${overridePath} is missing, so this can't tell how it is reached.`,
    fix: `To serve it with Caddy, run this again with ${command(`--domain ${host}`)}. For your own proxy, put your compose.override.yaml back.`,
  };
}

/**
 * `docker compose up`, waiting for health. `recreate`: until its Caddy runs, an install may still have its old network,
 * which gaining Caddy rebuilds (IPv6 on); restarted rather than recreated, the containers would keep a stale name
 * resolver and the app would no longer find PostgreSQL.
 */
function upArgs(recreate: boolean) {
  return ["compose", "up", "--detach", "--wait", "--wait-timeout", String(WAIT_SECONDS), ...(recreate ? ["--force-recreate"] : [])];
}

export async function selfHost(io: HostIo, options: SelfHostOptions) {
  const { dir, platform, composeYaml, httpsOverride, domain } = options;
  let { port, project } = options;

  const envPath = join(dir, ".env");
  const existing = existsSync(envPath) ? readEnv(readFileSync(envPath, "utf8")) : undefined;
  const missing = existing ? [...SECRETS, "DISPAND_PORT", "COMPOSE_PROJECT_NAME"].filter((name) => !existing[name]) : [];
  const keeps = existing && !missing.length && (Number(existing.DISPAND_PORT) !== port || existing.COMPOSE_PROJECT_NAME !== project);
  if (existing && !missing.length) {
    port = Number(existing.DISPAND_PORT);
    project = existing.COMPOSE_PROJECT_NAME!;
  }
  const overridePath = join(dir, "compose.override.yaml");
  const override = existing && existsSync(overridePath) ? readFileSync(overridePath, "utf8") : undefined;
  // Ours by its first line, so a release's newer file, or the person's additions below it, still count.
  const httpsInstall = override?.split("\n")[0] === httpsOverride.split("\n")[0];
  // Never from `.env`'s name alone: an install of the person's may have its own proxy, which Caddy would bypass.
  /** Served by our Caddy: asked now, or so installed. */
  const https = Boolean(domain) || httpsInstall;
  const host = domain ?? (https ? existing?.DISPAND_HOST : undefined);
  /** The override of an install on this machine only, as this command wrote it: replaced to add the domain. */
  const toHttps = Boolean(domain) && override === OVERRIDE;
  let docker = false;
  let daemon = false;
  let appRunning = false;
  let caddyRunning = false;
  await preflight(io, "Checking what the server needs:", [
    async () => nodeCheck(process.versions.node, process.platform, process.env),
    async () => {
      const checked = await dockerChecks(io, platform, https);
      docker = checked.usable;
      daemon = checked.daemon;
      return checked.results;
    },
    // An install's own compose.yaml, kept as it is, names the images it starts.
    async () =>
      docker
        ? imagesCheck(
            io,
            (existing && existsSync(join(dir, "compose.yaml")) ? readFileSync(join(dir, "compose.yaml"), "utf8") : composeYaml) +
              (httpsInstall ? override : https ? httpsOverride : ""),
            existing,
          )
        : undefined,
    async (): Promise<Result> => {
      if (missing.length)
        return {
          status: "problem",
          found: `${envPath} lacks ${missing.join(", ")}. This never makes new secrets for an install that may hold data.`,
          fix: "Restore your copy of that file.",
        };
      // A name but no override: Caddy cut short, or the person's own proxy. Either guess could open or break a way in.
      if (existing && !domain && override === undefined && existing.DISPAND_HOST && existing.DISPAND_HOST !== "127.0.0.1")
        return unclear(envPath, overridePath, existing.DISPAND_HOST);
      // Never over the person's own changes: they may hold their own proxy.
      if (existing && domain && override !== undefined && !toHttps && !httpsInstall)
        return {
          status: "problem",
          found: `${overridePath} holds changes of yours, so this won't replace it to serve ${domain}.`,
          fix: `Move it aside and run this again (its changes are then yours to add back), or serve Dispand through your own proxy: ${DOCS}/reverse-proxy.md`,
        };
      if (existing)
        return {
          status: "ok",
          found:
            (!keeps
              ? `Dispand is installed in ${dir}`
              : https
                ? `Dispand is installed in ${dir}: it keeps its project ${project}`
                : `Dispand is installed in ${dir}: it keeps its port ${port} and project ${project}`) +
            (domain && existing.DISPAND_HOST !== domain ? `, and gains https://${domain}: its data and secrets stay` : ""),
        };
      if (daemon) {
        const label = `label=com.docker.compose.project=${project}`;
        const lists = [
          await io.run("docker", ["volume", "ls", "-q", "--filter", label], { quiet: true }),
          await io.run("docker", ["ps", "-aq", "--filter", label], { quiet: true }),
        ];
        // Unread, a project's data would look absent and get new secrets.
        if (lists.some((list) => list.code !== 0))
          return {
            status: "problem",
            found: "Docker couldn't list its volumes and containers, so this can't tell whether Dispand is already there.",
            fix: `Check ${command("docker volume ls")}.`,
          };
        if (lists.flatMap((list) => list.out.split("\n")).some((line) => line.trim()))
          return {
            status: "problem",
            found: `A Compose project named ${project} already exists on this machine (containers or data volumes), and ${dir} holds no secrets for it. This never gives existing data new secrets, and never deletes it.`,
            fix: `If it is your Dispand, start it from its own folder, or put its .env back in ${dir}. To install another Dispand beside it, choose ${command("--project <name>")} and ${command("--port <port>")}.`,
          };
      }
      if (existsSync(dir) && readdirSync(dir).some((file) => !STAGED.test(file)))
        return { status: "problem", found: `${dir} isn't empty and holds no Dispand install.`, fix: "Choose another folder with --dir." };
      return { status: "ok", found: `Installs in ${dir}` };
    },
    async () => (host ? nameCheck(io, host) : undefined),
    async (): Promise<Result | Result[] | undefined> => {
      // Without Compose, an install's state can't be read: its own port would look taken. Its Compose problem already stops.
      if (existing && !docker) return undefined;
      const running = existing ? await services(io, dir) : [];
      caddyRunning = running.some((s) => s.Service === "caddy" && s.State === "running");
      appRunning = running.some((s) => s.Service === "app" && s.State === "running");
      if (https) return httpsPortsCheck(io, running);
      if (appRunning) return { status: "ok", found: `Dispand is running on port ${port}` };
      if (await io.portFree(port)) return { status: "ok", found: `Port ${port} is free` };
      return existing
        ? {
            status: "problem",
            found: `Port ${port}, which this install uses, is taken by another program.`,
            fix: `Stop that program, or change DISPAND_PORT in ${envPath}.`,
          }
        : {
            status: "problem",
            found: `Port ${port} is taken by another program.`,
            fix: `Choose another with --port, for example ${command(`--port ${port === 3080 ? 3090 : 3080}`)}.`,
          };
    },
    async (): Promise<Result | undefined> => {
      const free = appRunning || (existing && !docker) ? undefined : io.freeBytes(dir);
      if (free === undefined) return undefined;
      const gib = `${(free / 1024 ** 3).toFixed(1)} GiB`;
      return free < MIN_FREE
        ? { status: "problem", found: `${gib} free on the disk of ${dir}: Dispand needs 2 GiB to start.`, fix: "Free some space." }
        : { status: "ok", found: `${gib} free on the disk of ${dir}` };
    },
  ]);

  if (existing && !appRunning && io.ask) {
    const yes = (await io.ask(`Dispand is installed in ${dir} but isn't running. Start it? [Y/n] `)).trim().toLowerCase();
    if (yes && yes !== "y" && yes !== "yes") throw new Stop(`Nothing changed. Start it later with: cd "${dir}" && docker compose up -d`);
  }

  if (!existing) {
    io.say(`Installing Dispand in ${dir}.`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  for (const file of readdirSync(dir)) if (STAGED.test(file)) rmSync(join(dir, file), { force: true });
  if (!existing) await writeOnce(io, platform, envPath, newEnv(project, port, domain), { secret: true });
  else if (domain && existing.DISPAND_HOST !== domain)
    await writeOnce(io, platform, envPath, withHost(readFileSync(envPath, "utf8"), domain), { secret: true, replace: true });
  // Missing after a run cut short; else kept as they are, with the person's changes.
  await writeOnce(io, platform, join(dir, "compose.yaml"), composeYaml);
  await writeOnce(io, platform, overridePath, https ? httpsOverride : OVERRIDE, { replace: toHttps });

  io.say(appRunning ? "Dispand is running: checking its health." : "Starting Dispand. The first time, it downloads its images: a few minutes.");
  const up = await io.run("docker", upArgs(https && !caddyRunning), { cwd: dir });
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

  await opened(io, { dir, envPath, address: https ? `https://${host}` : `http://127.0.0.1:${port}`, https });
}

/** With a domain, waits for its certificate; then opens the owner's sign-up and says what is where. */
async function opened(io: HostIo, { dir, envPath, address, https }: { dir: string; envPath: string; address: string; https: boolean }) {
  if (https) {
    io.say(`Waiting for ${address} and its certificate.`);
    const secure = await io.secure(new URL(address).hostname, CERT_SECONDS);
    if (!secure)
      throw new Stop(
        [
          `Dispand is running, but ${address} didn't answer with a valid certificate within ${CERT_SECONDS / 60} minutes. Its data and secrets are kept.`,
          "Most often the name doesn't point to this machine yet, or ports 80 and 443 can't be reached from the internet. Caddy keeps",
          "trying on its own; read why it can't get the certificate, then run this again:",
          `  cd "${dir}" && docker compose logs caddy`,
          `Help: ${DOCS}/troubleshooting.md`,
        ].join("\n"),
      );
  }

  // `/setup` until the owner exists (a run cut short may not have got there), then the app sends it to the sign-in page.
  const url = `${address}/setup`;
  const opened = await io.open(url);
  io.say(
    [
      "",
      `Dispand is running at ${address}${https ? "" : ", on this machine only"}. ${opened ? `Opened ${url} in your browser.` : `Open ${url} in your browser.`}`,
      "The first visit creates the owner account. It asks for a setup code: it is DISPAND_SETUP_CODE in",
      `  ${envPath}`,
      "Open that file to copy it. It isn't shown here, so it stays out of your terminal.",
      "",
      `Files: ${dir}`,
      `  compose.yaml, compose.override.yaml (${https ? `Caddy, for ${address}` : "this machine only"}), .env (the secrets, readable only by you).`,
      "  Keep a copy of .env apart from your backups: without it the data can't be opened.",
      `From ${dir}:`,
      "  Stop:    docker compose stop",
      "  Start:   docker compose start",
      `  Update:  docker compose pull && docker compose up -d   (see ${DOCS}/upgrade.md)`,
      `  Back up: ${DOCS}/backup.md`,
      "  Remove:  docker compose down   (keeps the data; docker compose down --volumes deletes it for good)",
      ...(https
        ? [`Next, add a runner for agents that use Claude Code or Codex: npx dispand runner --server ${address}`]
        : [
            // A runner pairs with an https:// address only, so `npx dispand runner` can't join this one yet.
            "To reach it from other machines, and to add runners for Claude Code or Codex, it needs an https:// address:",
            "  with a name pointing to this machine, run this again with --domain <name>,",
            `  or put your own HTTPS proxy in front of it: ${DOCS}/reverse-proxy.md`,
          ]),
    ].join("\n"),
  );
}

/** Whether nothing listens on `port` on 127.0.0.1. Below 1024, where only root may listen, whether nothing answers there. */
async function portFree(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EACCES") return resolve(false);
      const socket = connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => (socket.destroy(), resolve(false)));
      socket.once("error", () => resolve(true));
    });
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** One try of `https://<host>/api/health` on this machine's port 443: no hairpin through a router needed. */
function healthy(host: string) {
  return new Promise<boolean>((resolve) => {
    const req = request({ host: "127.0.0.1", port: 443, servername: host, headers: { host }, path: "/api/health", timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once("timeout", () => req.destroy());
    req.once("error", () => resolve(false));
    req.end();
  });
}

async function secure(host: string, seconds: number) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await healthy(host)) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

const hostIo = (interactive: boolean, io: Io, isAmbient: (name: string) => boolean): HostIo => ({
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
  ask: interactive ? (question) => io.ask(question) : undefined,
  open: (url) => io.open(url),
  say: (text) => io.say(text),
  get width() {
    return io.width;
  },
  paint: io.paint,
  portFree,
  freeBytes,
  resolve: (name) =>
    lookup(name, { all: true }).then(
      (found) => found.map((a) => a.address),
      () => [],
    ),
  addresses: () =>
    Object.values(networkInterfaces())
      .flat()
      .flatMap((a) => (a && !a.internal ? [a.address] : [])),
  secure,
});

/** `deploy/compose.yaml` and `deploy/compose.https.yaml` as this release has them, put in by `build.ts`. */
declare const COMPOSE_YAML: string;
declare const HTTPS_OVERRIDE: string;

/** `npx dispand self-host [--dir <folder>] [--port <port>] [--project <name>] [--domain <name>]`. */
export const run: Run = async (args, io: Io) => {
  const { values } = parseArgs({
    args,
    options: { dir: { type: "string" }, port: { type: "string" }, project: { type: "string" }, domain: { type: "string" } },
  });
  const domain = values.domain?.trim().toLowerCase().replace(/\.$/, "");
  if (domain !== undefined && !DOMAIN.test(domain))
    throw new Stop(`${values.domain} isn't a domain name: give the name only, such as dispand.example.com, without https:// or a port.`);
  // With a domain, Caddy publishes 80 and 443 and the app no port of its own.
  if (domain && values.port) throw new Stop("--port is for an install on this machine only: with --domain, Dispand is served on ports 80 and 443.");
  const port = Number(values.port ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Stop(`${values.port} isn't a port: choose one from 1 to 65535.`);
  const project = values.project ?? "dispand";
  // Compose's own rule for project names.
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Stop(`${project} isn't a Compose project name: lowercase letters, digits, - and _.`);
  const dir = resolve(values.dir ?? join(homedir(), ".dispand", "server"));
  await selfHost(hostIo(Boolean(process.stdin.isTTY), io, ambient(COMPOSE_YAML + OVERRIDE + HTTPS_OVERRIDE)), {
    dir,
    port,
    project,
    platform: platform(),
    composeYaml: COMPOSE_YAML,
    httpsOverride: HTTPS_OVERRIDE,
    domain,
  });
};
