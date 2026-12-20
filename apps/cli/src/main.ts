// `npx dispand`: asks what to set up; `npx dispand runner` goes straight to adding a runner.
import { spawn } from "node:child_process";
import { arch, platform } from "node:os";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { addRunner, Stop, type Io } from "./runner.ts";

const USAGE = `Usage: npx dispand [runner] [--server <your Dispand's address>] [--name <VM name>]

  runner   Add a runner: a VM on this Mac (Tart or Multipass) that runs Dispand's agents.`;

const io: Io = {
  run: (file, args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(file, args, { stdio: [options.input === undefined ? "inherit" : "pipe", options.onLine ? "pipe" : "inherit", "inherit"] });
      if (options.input !== undefined) child.stdin!.end(options.input);
      if (options.onLine) {
        const onLine = options.onLine;
        createInterface({ input: child.stdout! }).on("line", (line) => onLine(line));
      }
      child.on("error", reject).on("close", (code) => resolve(code ?? 1));
    }),
  start: (file, args) => spawn(file, args, { detached: true, stdio: "ignore" }).unref(),
  has: (file) =>
    new Promise((resolve) => {
      spawn("sh", ["-c", 'command -v "$1" >/dev/null', "sh", file], { stdio: "ignore" }).on("close", (code) => resolve(code === 0));
    }),
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
  askHidden: async (question) => {
    // Echo off while it is typed: the key never shows on screen.
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput.bind(rl);
    let asking = true;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => (asking ? write(s) : undefined);
    try {
      const answer = rl.question(question);
      asking = false;
      return (await answer).trim();
    } finally {
      process.stdout.write("\n");
      rl.close();
    }
  },
  open: async (url) => {
    spawn(platform() === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" }).on("error", () => {});
  },
  say: (text) => console.log(text),
};

const { values, positionals } = parseArgs({
  options: { server: { type: "string" }, name: { type: "string" }, help: { type: "boolean" } },
  allowPositionals: true,
});
if (values.help || positionals.length > 1 || (positionals[0] && positionals[0] !== "runner")) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
try {
  if (!positionals[0]) {
    io.say("What do you want to set up?\n  1. A runner on this Mac");
    if (((await io.ask("Choose 1 [1]: ")).trim() || "1") !== "1") throw new Stop("Nothing else yet.");
  }
  const server = (values.server ?? (await io.ask("Your Dispand's address (https://…): "))).trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+/.test(server)) throw new Stop(`${server || "No address"} isn't a Dispand address: it starts with https://.`);
  await addRunner(io, { server, name: values.name ?? "dispand-runner", platform: platform(), arch: arch() });
} catch (err) {
  if (!(err instanceof Stop)) throw err;
  console.error(err.message);
  process.exit(1);
}
