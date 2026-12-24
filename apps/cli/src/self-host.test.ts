import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ambient, atLeast, images, OVERRIDE, readEnv, selfHost, type HostIo } from "./self-host.ts";

const COMPOSE = "name: dispand\nservices: {}\n";

/** Docker answers as `docker` says (by the command's first words); the port is free unless `portTaken`. */
function fake(
  docker: Record<string, { code: number; out?: string; err?: string }> = {},
  { portTaken = false, answers = undefined as string[] | undefined } = {},
) {
  const runs: { cmd: string; cwd?: string }[] = [];
  const said: string[] = [];
  const opened: string[] = [];
  const io: HostIo = {
    run: async (file, args, { cwd } = {}) => {
      const cmd = [file, ...args].join(" ");
      runs.push({ cmd, ...(cwd ? { cwd } : {}) });
      const key = Object.keys(docker).find((prefix) => cmd.startsWith(prefix));
      if (key) return { out: "", err: "", ...docker[key]! };
      if (cmd.startsWith("docker version")) return { code: 0, out: "29.1.0\n", err: "" };
      if (cmd.startsWith("docker compose version")) return { code: 0, out: "5.8.0\n", err: "" };
      if (cmd.startsWith("docker context inspect")) return { code: 0, out: "unix:///var/run/docker.sock\n", err: "" };
      return { code: 0, out: "", err: "" };
    },
    ask: answers ? async () => answers.shift() ?? "" : undefined,
    open: async (url) => (opened.push(url), true),
    say: (text) => void said.push(text),
    portFree: async () => !portTaken,
    freeBytes: () => 100 * 1024 ** 3,
  };
  return { io, runs, said, opened };
}

const options = (dir: string) => ({ dir, port: 3080, project: "dispand-test", platform: "linux", composeYaml: COMPOSE });
const newDir = () => join(mkdtempSync(join(tmpdir(), "self-host-")), "server");

test("a fresh install: the files, secrets made here and never shown, the stack waited for, the sign-up opened", async () => {
  const dir = newDir();
  const { io, runs, said, opened } = fake();
  await selfHost(io, options(dir));

  const envText = readFileSync(join(dir, ".env"), "utf8");
  const env = readEnv(envText);
  expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  expect(env).toMatchObject({ COMPOSE_PROJECT_NAME: "dispand-test", DISPAND_PORT: "3080", DISPAND_HOST: "127.0.0.1" });
  expect(env.DISPAND_SECRET_KEY).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  expect(env.DISPAND_AUTH_SECRET).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  expect(env.DISPAND_SETUP_CODE!.length).toBeGreaterThanOrEqual(16);
  expect(env.DISPAND_POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
  expect(readFileSync(join(dir, "compose.yaml"), "utf8")).toBe(COMPOSE);
  expect(readFileSync(join(dir, "compose.override.yaml"), "utf8")).toContain('"127.0.0.1:${DISPAND_PORT:?}:3000"');

  expect(runs.find((r) => r.cmd.startsWith("docker compose up"))).toEqual({ cmd: "docker compose up --detach --wait --wait-timeout 300", cwd: dir });
  expect(opened).toEqual(["http://127.0.0.1:3080/setup"]);
  const secrets = ["DISPAND_AUTH_SECRET", "DISPAND_SECRET_KEY", "DISPAND_SETUP_CODE", "DISPAND_POSTGRES_PASSWORD"].map((name) => env[name]!);
  const everything = JSON.stringify({ runs, said, opened });
  for (const secret of secrets) expect(everything).not.toContain(secret);
  expect(said.join("\n")).toContain("DISPAND_SETUP_CODE in");
  // No container or VM reaches this machine's loopback: HTTPS comes first, never `npx dispand runner` alone. A bare runner does.
  expect(said.join("\n")).toMatch(/runners\/bare-install\.md/);
  expect(said.join("\n")).toMatch(/container or VM runner needs an https:\/\/ address first[^\n]*reverse-proxy\.md\n[^\n]*npx dispand runner --server https:/);
});

test("a rerun keeps the install as it is, with its own port and project, and opens it", async () => {
  const dir = newDir();
  await selfHost(fake().io, options(dir));
  const before = readFileSync(join(dir, ".env"), "utf8");
  writeFileSync(join(dir, "compose.override.yaml"), "# mine\n");

  const running = JSON.stringify({ Service: "app", State: "running", Health: "healthy" });
  const { io, opened, said } = fake({ "docker compose ps": { code: 0, out: `${running}\n` } }, { portTaken: true });
  await selfHost(io, { ...options(dir), port: 4000, project: "other" });
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe(before);
  expect(readFileSync(join(dir, "compose.override.yaml"), "utf8")).toBe("# mine\n");
  expect(opened).toEqual(["http://127.0.0.1:3080/setup"]);
  expect(said.join(" ").replace(/\s+/g, " ")).toContain("keeps its port 3080 and project dispand-test");
});

test.each([`"3080"`, `'3080'`, "3080 # mine"])("a rerun reads DISPAND_PORT=%s as Compose does", async (value) => {
  const dir = newDir();
  await selfHost(fake().io, options(dir));
  const path = join(dir, ".env");
  writeFileSync(path, readFileSync(path, "utf8").replace("DISPAND_PORT=3080", `DISPAND_PORT=${value}`));

  const { io, opened } = fake();
  await selfHost(io, options(dir));
  expect(opened).toEqual(["http://127.0.0.1:3080/setup"]);
});

test.each([" ", "\t", " \r"])("a rerun reads the line after an emptied setting that ends in %j", async (blank) => {
  const dir = newDir();
  await selfHost(fake().io, options(dir));
  const path = join(dir, ".env");
  writeFileSync(path, readFileSync(path, "utf8").replace("DISPAND_PORT=", `DISPAND_SKILLS_DIRECTORY=${blank}\nDISPAND_PORT=`));

  const { io, opened } = fake();
  await selfHost(io, options(dir));
  expect(opened).toEqual(["http://127.0.0.1:3080/setup"]);
});

test("a stopped install is started after asking; a run cut short before its compose files gets them", async () => {
  const dir = newDir();
  await selfHost(fake().io, options(dir));
  const env = readFileSync(join(dir, ".env"), "utf8");
  for (const file of ["compose.yaml", "compose.override.yaml"]) rmSync(join(dir, file));
  const { io, runs } = fake({}, { answers: ["n"] });
  await expect(selfHost(io, options(dir))).rejects.toThrow("Nothing changed");
  expect(runs.some((r) => r.cmd.startsWith("docker compose up"))).toBe(false);

  const again = fake({}, { answers: [""] });
  await selfHost(again.io, options(dir));
  expect(again.runs.some((r) => r.cmd.startsWith("docker compose up"))).toBe(true);
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe(env);
  expect(readFileSync(join(dir, "compose.yaml"), "utf8")).toBe(COMPOSE);
});

test("secrets missing from an install's .env stop it: none are made anew", async () => {
  const dir = newDir();
  await selfHost(fake().io, options(dir));
  const text = readFileSync(join(dir, ".env"), "utf8").replace(/^DISPAND_SECRET_KEY=.*$/m, "");
  writeFileSync(join(dir, ".env"), text);
  const { io, runs, said } = fake();
  await expect(selfHost(io, options(dir))).rejects.toThrow("Nothing was changed");
  expect(said.join(" ").replace(/\s+/g, " ")).toContain("lacks DISPAND_SECRET_KEY");
  expect(readFileSync(join(dir, ".env"), "utf8")).toBe(text);
  expect(runs.some((r) => r.cmd.startsWith("docker compose up"))).toBe(false);
});

test("a project's volumes without its secrets stop it, before anything is written", async () => {
  const dir = newDir();
  const { io, runs, said } = fake({ "docker volume ls": { code: 0, out: "dispand-test_dispand-postgres\n" } });
  await expect(selfHost(io, options(dir))).rejects.toThrow("Nothing was changed");
  expect(said.join(" ").replace(/\s+/g, " ")).toContain("never gives existing data new secrets");
  expect(existsSync(dir)).toBe(false);
  expect(runs.map((r) => r.cmd).some((cmd) => /compose up|volume rm|down/.test(cmd))).toBe(false);
});

test("a taken port, a missing or stopped Docker, an old Compose: each stops before anything is written", async () => {
  const cases: [ReturnType<typeof fake>, string][] = [
    [fake({}, { portTaken: true }), "--port 3090"],
    [fake({ "docker version": { code: 127, out: "" } }), "Docker isn't installed"],
    [fake({ "docker version": { code: 1, err: "Cannot connect to the Docker daemon\n" } }), "Docker is installed but isn't running"],
    [fake({ "docker compose version": { code: 0, out: "2.20.0\n" } }), "this needs 2.24.4 or later"],
    [fake({ "docker context inspect": { code: 0, out: "ssh://me@elsewhere\n" } }), "Docker points to ssh://me@elsewhere"],
    [fake({ "docker context inspect": { code: 1, err: "context not found" } }), "an endpoint it can't name"],
    [fake({ "docker volume ls": { code: 1, err: "permission denied" } }), "can't tell whether Dispand is already there"],
  ];
  for (const [{ io, said }, message] of cases) {
    const dir = newDir();
    await expect(selfHost(io, options(dir))).rejects.toThrow("Nothing was changed");
    expect(said.join(" ").replace(/\s+/g, " ")).toContain(message);
    expect(existsSync(dir)).toBe(false);
  }
});

test("a server that doesn't come up: which service, and the command for its logs", async () => {
  const dir = newDir();
  const ps = [
    { Service: "app", State: "running", Health: "unhealthy" },
    { Service: "postgres", State: "running", Health: "healthy" },
  ];
  const { io } = fake({ "docker compose up": { code: 1, out: "" }, "docker compose ps": { code: 0, out: JSON.stringify(ps) } });
  const err = await selfHost(io, options(dir)).catch((e: Error) => e);
  expect(String(err)).toContain("app is unhealthy");
  expect(String(err)).toContain(`cd "${dir}" && docker compose logs app`);
  expect(String(err)).not.toContain("logs postgres");
});

test("versions compare by number, Compose 5 included", () => {
  expect(atLeast("5.8.0", "2.24.4")).toBe(true);
  expect(atLeast("v2.24.4-desktop.1", "2.24.4")).toBe(true);
  expect(atLeast("2.9.0", "2.24.4")).toBe(false);
  expect(atLeast("28.3.2", "28.3.3")).toBe(false);
});

test("a run cut short while staging .env leaves no secret behind and resumes as a fresh install", async () => {
  const dir = newDir();
  mkdirSync(dir);
  writeFileSync(join(dir, ".env.12345.tmp"), "DISPAND_SETUP_CODE=half-written\n");
  await selfHost(fake().io, options(dir));
  expect(readdirSync(dir).sort()).toEqual([".env", "compose.override.yaml", "compose.yaml"]);
});

test("on Windows, a .env whose access can't be narrowed to this account is never written", async () => {
  const dir = newDir();
  const { io, runs } = fake({ icacls: { code: 5 } });
  await expect(selfHost(io, { ...options(dir), platform: "win32" })).rejects.toThrow("readable by your account only");
  expect(readdirSync(dir)).toEqual([]);
  expect(runs.some((r) => r.cmd.startsWith("docker compose up"))).toBe(false);
});

test("every variable compose.yaml and the override read from the environment is kept out of the commands, so .env alone decides", () => {
  const compose = readFileSync(join(import.meta.dirname, "../../../deploy/compose.yaml"), "utf8");
  const names = [...compose.matchAll(/\$\{([A-Za-z0-9_]+)/g)].map((m) => m[1]!);
  expect(names.length).toBeGreaterThan(5);
  const isAmbient = ambient(compose + OVERRIDE);
  for (const name of [...names, "DISPAND_PORT", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME"]) expect(isAmbient(name)).toBe(true);
  for (const name of ["PATH", "HOME", "DOCKER_HOST"]) expect(isAmbient(name)).toBe(false);
});

const flat = (said: string[]) => said.join(" ").replace(/\s+/g, " ");

test("self-host checks everything before writing: several problems at once, in order, with what to do for each", async () => {
  const dir = newDir();
  const { io, said, runs } = fake({ "docker compose version": { code: 0, out: "2.20.0\n" } }, { portTaken: true });
  io.freeBytes = () => 1024 ** 3;
  await expect(
    selfHost(io, { ...options(dir), composeYaml: "services:\n  app:\n    image: ghcr.io/polystartup/dispand:${DISPAND_IMAGE_TAG:-latest}\n" }),
  ).rejects.toThrow("Nothing was changed: fix the 3 problems above, then run this again.");
  expect(existsSync(dir)).toBe(false);
  expect(runs.some((r) => /compose up|manifest/.test(r.cmd))).toBe(false);
  expect(said.map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "ok", "problem", "ok", "problem", "problem"]);
  const text = flat(said);
  expect(text).toContain("Docker Compose 2.20.0: this needs 2.24.4 or later. Install or update the docker-compose-plugin package.");
  expect(text).toContain("Port 3080 is taken by another program. Choose another with --port, for example --port 3090.");
  expect(text).toContain("1.0 GiB free on the disk of");
  // Docker isn't usable with an old Compose: its images aren't asked about.
  expect(runs.some((r) => r.cmd.startsWith("docker manifest"))).toBe(false);
});

test("self-host's images: here, downloadable, or not reachable (a warning); an old Docker Engine on Linux is a warning too", async () => {
  const yaml = "services:\n  app:\n    image: ghcr.io/polystartup/dispand:${DISPAND_IMAGE_TAG:-latest}\n  postgres:\n    image: postgres:18@sha256:abc\n";
  expect(images(yaml, { DISPAND_IMAGE_TAG: "1.2.0" })).toEqual(["ghcr.io/polystartup/dispand:1.2.0", "postgres:18@sha256:abc"]);

  // Asked from here, while Docker may pull through its own proxy: a warning, and the install goes on.
  const unreachable = fake({ "docker image inspect": { code: 1 }, "docker manifest inspect": { code: 1 } });
  await selfHost(unreachable.io, { ...options(newDir()), composeYaml: yaml });
  expect(flat(unreachable.said)).toContain(
    "warning ghcr.io/polystartup/dispand:latest and postgres:18 may not download: ghcr.io and Docker Hub didn't answer here.",
  );

  const old = fake({ "docker version": { code: 0, out: "27.5.0\n" }, "docker image inspect": { code: 1 } });
  await selfHost(old.io, { ...options(newDir()), composeYaml: yaml });
  expect(old.said.slice(0, 5).map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "warning", "ok", "ok"]);
  expect(flat(old.said)).toContain("Its images can be downloaded");
  expect(old.runs.some((r) => r.cmd.startsWith("docker compose up"))).toBe(true);
});

test("with an old Compose, a project's data on this machine is still found, in the same list", async () => {
  const { io, said } = fake({
    "docker compose version": { code: 0, out: "2.20.0\n" },
    "docker volume ls": { code: 0, out: "dispand-test_dispand-postgres\n" },
  });
  await expect(selfHost(io, options(newDir()))).rejects.toThrow("fix the 2 problems above");
  expect(flat(said)).toContain("A Compose project named dispand-test already exists");
});
