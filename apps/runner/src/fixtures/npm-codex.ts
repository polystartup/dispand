// Test helper: Codex as `npm install -g @openai/codex` lays it out, and what it leaves in its home while it runs.
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** An executable file at `path`, its folders made. */
export async function executable(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "#!/bin/sh\n");
  await chmod(path, 0o755);
  return path;
}

/** Codex installed under `prefix`: `launcher`, what the PATH has, links to a Node script, which starts `program`, a file of another package. */
export async function npmCodex(prefix: string) {
  const root = join(prefix, "lib", "node_modules", "@openai", "codex");
  const script = await executable(join(root, "bin", "codex.js"));
  const program = await executable(join(root, "node_modules", "@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl", "bin", "codex"));
  const launcher = join(prefix, "bin", "codex");
  await mkdir(dirname(launcher), { recursive: true });
  await symlink(join("..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"), launcher);
  return { launcher, script, program };
}

/** The links a Codex running `program` keeps in `home` (codex-rs/arg0), in a folder named after `id`. */
export async function runningCodex(home: string, program: string, id = "codex-arg0AbCdEf") {
  const dir = join(home, "tmp", "arg0-linux", id);
  await mkdir(dir, { recursive: true });
  for (const alias of ["codex-linux-sandbox", "apply_patch", "applypatch"]) await symlink(program, join(dir, alias));
}
