import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { claudeCodeDir, installClaudeCode } from "./claude-code.ts";

const run = promisify(execFile);
let base: string;
let state: string;
let lock: string;
let npm: string;
/** Serves the packed tarballs, as the registry does. */
let registry: Server;
let url: string;

/** The platform's package, an optional dependency of Claude Code's, as each Claude Code release has one per platform. */
const NATIVE = `@anthropic-ai/claude-code-${process.platform}-${process.arch}`;
const tarball = (name: string, version: string) => `${name.slice(1).replace("/", "-")}-${version}.tgz`;

/** Packs the platform's package of `version`, whose `claude` runs `script`, into the registry double. */
async function native(version: string, script: string) {
  const pkg = join(base, `native-${version}`);
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: NATIVE, version }));
  await writeFile(join(pkg, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  await run("npm", ["pack", "--silent", "--pack-destination", join(base, "tarballs")], { cwd: pkg });
}

/**
 * A lockfile for Claude Code from the registry double, as `apps/runner/clis/claude-code` pins it: the
 * package with a stub `claude` and an install script that copies the platform's package's binary over
 * it (or leaves the stub, and exits 0, when that package isn't there), and that platform's package.
 */
async function pin(version: string) {
  const pkg = join(base, `claude-code-${version}`);
  await mkdir(join(pkg, "bin"), { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@anthropic-ai/claude-code",
      version,
      bin: { claude: "bin/claude.exe" },
      scripts: { postinstall: "node install.cjs" },
      optionalDependencies: { [NATIVE]: `${url}/${tarball(NATIVE, version)}` },
    }),
  );
  await writeFile(join(pkg, "bin", "claude.exe"), `#!/bin/sh\necho "claude native binary not installed" >&2\nexit 1\n`);
  await writeFile(
    join(pkg, "install.cjs"),
    `const { copyFileSync } = require("node:fs");\nconst { join } = require("node:path");\ntry { copyFileSync(join(__dirname, "..", ${JSON.stringify(NATIVE.split("/")[1])}, "claude"), join(__dirname, "bin", "claude.exe")); } catch {}\n`,
  );
  await run("npm", ["pack", "--silent", "--pack-destination", join(base, "tarballs")], { cwd: pkg });
  await native(version, `echo "${version} (Claude Code)"`);
  await writeFile(
    join(lock, "package.json"),
    JSON.stringify({ name: "pin", private: true, dependencies: { "@anthropic-ai/claude-code": `${url}/${tarball("@anthropic-ai/claude-code", version)}` } }),
  );
  await run("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund", "--cache", join(base, "cache")], { cwd: lock });
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "claude-code-")));
  state = join(base, "state");
  lock = join(base, "lock");
  await mkdir(state);
  await mkdir(lock);
  await mkdir(join(base, "tarballs"));
  registry = createServer((req, res) => {
    readFile(join(base, "tarballs", basename(req.url ?? ""))).then(
      (body) => res.writeHead(200, { "content-type": "application/octet-stream" }).end(body),
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  // npm, counting its runs; a download that fails its integrity check isn't retried.
  npm = join(base, "npm");
  await writeFile(npm, `#!/bin/sh\necho ran >> "${join(base, "npm-runs")}"\nnpm_config_fetch_retries=0 exec npm "$@"\n`);
  await chmod(npm, 0o755);
});
afterEach(async () => {
  await new Promise((resolve) => registry.close(resolve));
  await rm(base, { recursive: true, force: true });
});

const runs = () =>
  readFile(join(base, "npm-runs"), "utf8").then(
    (s) => s.trim().split("\n").length,
    () => 0,
  );
const version = async () => (await run(join(claudeCodeDir(state), "node_modules", ".bin", "claude"))).stdout.trim();

test("installs the pinned version once, and again only when the lockfile changes", async () => {
  await pin("1.0.0");
  expect(await installClaudeCode(state, lock, npm)).toBe("installed");
  expect(await version()).toBe("1.0.0 (Claude Code)");
  expect(await installClaudeCode(state, lock, npm)).toBe("present");
  expect(await runs()).toBe(1);
  await pin("1.0.1");
  expect(await installClaudeCode(state, lock, npm)).toBe("installed");
  expect(await version()).toBe("1.0.1 (Claude Code)");
  // Only the install: no work folder left beside it.
  expect(await readdir(join(state, "clis"))).toEqual(["claude-code"]);
});

test("a package that doesn't match the lockfile's integrity hash is never installed", async () => {
  await pin("1.0.0");
  const path = join(lock, "package-lock.json");
  const locked = await readFile(path, "utf8");
  // Claude Code's package, which npm requires.
  expect(locked.indexOf('"node_modules/@anthropic-ai/claude-code"')).toBeLessThan(locked.indexOf(`"node_modules/${NATIVE}"`));
  await writeFile(path, locked.replace(/"integrity": "sha512-[^"]+"/, `"integrity": "sha512-${"A".repeat(86)}=="`));
  await expect(installClaudeCode(state, lock, npm)).rejects.toThrow(/EINTEGRITY/);
  expect(await readdir(join(state, "clis"))).toEqual([]);
  // The platform's package, which npm skips as optional, served changed (a mirror's, a proxy's): its binary never runs.
  await writeFile(path, locked);
  await native("1.0.0", `touch "${join(base, "tampered-ran")}"\necho "1.0.0 (Claude Code)"`);
  await expect(installClaudeCode(state, lock, npm)).rejects.toThrow(/isn't installed/);
  expect(await readdir(join(state, "clis"))).toEqual([]);
  expect(existsSync(join(base, "tampered-ran"))).toBe(false);
});

test("a platform package that fails to download leaves no install, and the next call installs it", async () => {
  await pin("1.0.0");
  const served = await readFile(join(base, "tarballs", tarball(NATIVE, "1.0.0")));
  await rm(join(base, "tarballs", tarball(NATIVE, "1.0.0")));
  await expect(installClaudeCode(state, lock, npm)).rejects.toThrow(/isn't installed/);
  expect(await readdir(join(state, "clis"))).toEqual([]);
  await writeFile(join(base, "tarballs", tarball(NATIVE, "1.0.0")), served);
  expect(await installClaudeCode(state, lock, npm)).toBe("installed");
  expect(await version()).toBe("1.0.0 (Claude Code)");
});

test("a failed update leaves no Claude Code rather than the older one, and what an install cut short left is cleared", async () => {
  await pin("1.0.0");
  await installClaudeCode(state, lock, npm);
  await mkdir(join(state, "clis", ".claude-code-cut"));
  // The next pin, whose package the registry no longer has.
  await pin("1.0.1");
  await rm(join(base, "tarballs", tarball("@anthropic-ai/claude-code", "1.0.1")));
  await expect(installClaudeCode(state, lock, npm)).rejects.toThrow();
  expect(await readdir(join(state, "clis"))).toEqual([]);
});

test("an install missing its executable or its platform package, or whose claude doesn't answer, is installed again", async () => {
  await pin("1.0.0");
  await installClaudeCode(state, lock, npm);
  const installed = (...path: string[]) => join(claudeCodeDir(state), "node_modules", ...path);
  // As an install whose platform package failed, or an older install that used the binary of one npm then removed.
  for (const broken of [
    () => rm(installed(), { recursive: true }),
    () => rm(installed(NATIVE), { recursive: true }),
    () => writeFile(installed("@anthropic-ai", "claude-code", "bin", "claude.exe"), "#!/bin/sh\nexit 1\n"),
  ]) {
    await broken();
    expect(await installClaudeCode(state, lock, npm)).toBe("installed");
    expect(await version()).toBe("1.0.0 (Claude Code)");
  }
  expect(await runs()).toBe(4);
});
