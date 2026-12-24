import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MIN_CLAUDE } from "@dispand/runner-protocol";
import { expect, onTestFinished, test } from "vitest";

const run = (...args: string[]) => runWith({}, ...args);
const runWith = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  promisify(execFile)("sh", ["install/install.sh", ...args], { env: { ...process.env, no_proxy: "*", ...env } }).then(
    () => ({ code: 0, stderr: "" }),
    (err: { code: number; stderr: string }) => ({ code: err.code, stderr: err.stderr }),
  );

test.each([
  "http://dispand.lan",
  "http://127.0.0.1.evil.test",
  "http://localhost@evil.test",
  "http://localhost:1@evil.invalid",
  "http://127.0.0.1:x@evil.invalid",
  "http://[::1]:1@evil.invalid",
  "ftp://dispand.lan",
])("install.sh refuses %s before downloading anything", async (server) => {
  const { code, stderr } = await run("--server", server);
  expect(code).toBe(2);
  expect(stderr).toContain("https");
});

test("install.sh downloads over https only", async () => {
  const { readFile } = await import("node:fs/promises");
  const script = await readFile("install/install.sh", "utf8");
  expect(script).toContain('--proto "$proto" --tlsv1.2');
  expect(script).toContain("proto='=https'");
});

test.each(["http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"])(
  "install.sh lets %s through to the download (loopback, for development)",
  async (server) => {
    // Nothing listens on port 9: curl fails to connect (7), after the server check passed.
    const { code, stderr } = await run("--server", server);
    expect(code).toBe(7);
    expect(stderr).not.toContain("must use https");
  },
);

test("install.sh warns about a Claude Code older than the oldest sessions run on, and only then", async () => {
  const bin = await mkdtemp(join(tmpdir(), "dispand-install-"));
  onTestFinished(() => rm(bin, { recursive: true, force: true }));
  const warning = async (version: string) => {
    await writeFile(join(bin, "claude"), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
    await chmod(join(bin, "claude"), 0o755);
    return (await runWith({ PATH: `${bin}:${process.env.PATH}` }, "--server", "http://127.0.0.1:9")).stderr;
  };
  const [major, minor, patch] = MIN_CLAUDE.split(".").map(Number);
  expect(await warning(MIN_CLAUDE)).not.toContain("warning: Claude Code");
  expect(await warning(`${major}.${minor}.${patch! - 1}`)).toContain(`warning: Claude Code ${MIN_CLAUDE} or later is needed`);
});

test.each(["INT", "TERM", "HUP"])("install.sh removes its temporary folder when SIG%s stops it", async (signal) => {
  const bin = await mkdtemp(join(tmpdir(), "dispand-install-"));
  onTestFinished(() => rm(bin, { recursive: true, force: true }));
  const temporary = join(bin, "tmp");
  await mkdir(temporary);
  await writeFile(join(bin, "curl"), `#!/bin/sh\necho called > "${bin}/called"\nkill -s ${signal} "$PPID"\n`, { mode: 0o755 });
  await runWith({ PATH: `${bin}:${process.env.PATH}`, TMPDIR: temporary }, "--server", "http://127.0.0.1:9");
  expect(await readdir(bin)).toContain("called");
  expect(await readdir(temporary)).toEqual([]);
});
