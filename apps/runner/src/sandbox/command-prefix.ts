// Claude Code's shell prefix in a personal session's worker (CLAUDE_CODE_SHELL_PREFIX): written by
// the supervisor into its state folder and bound read-only into the worker at COMMANDS_DIR. The
// command Claude Code gives it runs in the session's command worker, through the supervisor's
// channel (DISPAND_COMMANDS, command-channel.ts) with its standard input; its output, exit code and
// working folder come back, and ending the prefix ends the command. Codex's plugin hooks run through it too.
import { mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/** Where the worker finds the prefix's files. */
export const COMMANDS_DIR = "/run/dispand-commands";
/**
 * The startup files a login shell reads from the worker's home (`/tmp`): Claude Code starts its
 * prefix with `bash -l`. Each is bound empty and read-only.
 */
export const LOGIN_FILES = ["/tmp/.bash_profile", "/tmp/.bash_login", "/tmp/.profile", "/tmp/.bashrc"];
/** CLAUDE_CODE_SHELL_PREFIX: a Node no variable of the session's (NODE_OPTIONS and the like) changes. */
export const COMMANDS_PREFIX = `${COMMANDS_DIR}/run`;

const WRAPPER = `#!/bin/sh
exec env -u NODE_OPTIONS -u NODE_PATH -u NODE_V8_COVERAGE -u NODE_DEBUG -u NODE_DEBUG_NATIVE -u NODE_REPL_EXTERNAL_MODULE \\
  node ${COMMANDS_DIR}/run.mjs "$@"
`;

// No template literal inside: this is one.
const CLIENT = String.raw`import { Buffer } from "node:buffer";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { constants } from "node:os";
import process from "node:process";

// Claude Code runs "<prefix> '<command>'": one argument, the whole command.
const command = process.argv.slice(2).join(" ");
// The file Claude Code reads the working folder back from after each command.
const cwdFile = / pwd -P >\| (\/tmp\/claude-[A-Za-z0-9]+-cwd)$/.exec(command)?.[1];
const channel = process.env.DISPAND_COMMANDS;
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(126);
};
if (!channel) fail("this worker has no command channel (DISPAND_COMMANDS)");
const req = request(channel + "/run", { method: "POST", agent: false, headers: { "content-type": "application/json" } }, (res) => {
  if (res.statusCode !== 200) fail("the command channel refused this command (" + res.statusCode + ")");
  let buf = "";
  res.setEncoding("utf8");
  // Claude Code reading slowly holds the command back, never a pile of output here.
  const out = (stream, bytes) => {
    if (stream.write(bytes)) return;
    res.pause();
    stream.once("drain", () => res.resume());
  };
  res.on("data", (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const frame = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (frame.o) out(process.stdout, Buffer.from(frame.o, "base64"));
      if (frame.e) out(process.stderr, Buffer.from(frame.e, "base64"));
      if (typeof frame.cwd === "string" && cwdFile) writeFileSync(cwdFile, frame.cwd);
      if (typeof frame.x === "number") process.exitCode = frame.x;
    }
  });
  // Node exits once stdout and stderr are flushed: input not sent yet is dropped.
  res.on("end", () => {
    process.exitCode ??= 1;
    process.stdin.destroy();
    req.destroy();
  });
});
req.on("error", (err) => fail("the command channel couldn't be reached: " + err.message));
req.write(JSON.stringify({ command, cwd: process.cwd(), env: process.env, ...(cwdFile ? { cwdFile } : {}) }) + "\n");
process.stdin.on("error", () => req.end());
process.stdin.pipe(req);
// A stopped command (timeout, cancel) stops here: the channel's connection closes and the supervisor ends the command.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => process.exit(128 + constants.signals[signal]));
`;

/** Writes the prefix's files into `dir`, a folder of the supervisor's state; returns it. */
export async function writeCommandPrefix(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o755 });
  // Replaced whole: a worker already running never reads half a file.
  for (const [name, text, mode] of [
    ["run", WRAPPER, 0o755],
    ["run.mjs", CLIENT, 0o644],
    ["empty", "", 0o644],
  ] as const) {
    const tmp = join(dir, `.${name}.${randomUUID()}.tmp`);
    await writeFile(tmp, text, { mode });
    await rename(tmp, join(dir, name));
  }
  return dir;
}
