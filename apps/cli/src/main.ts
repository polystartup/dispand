// `npx dispand`: asks what to set up; `npx dispand runner` goes straight to adding a runner.
import { spawn } from "node:child_process";
import { arch, platform } from "node:os";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { hiddenInput } from "./hidden.ts";
import { addRunner, Stop, type Io } from "./runner.ts";

/** `deploy/runner/cloud-init.sh` as this release has it, put in by `build.ts`. */
declare const CLOUD_INIT: string;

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
  askHidden: (question) => hiddenInput(process.stdin, process.stdout, question),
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
  const typed = (values.server ?? (await io.ask("Your Dispand's address (https://…): "))).trim();
  // HTTPS only, checked before any VM is made: the runner takes plain HTTP for its own loopback alone,
  // which in the VM is not this Mac.
  const server = URL.canParse(typed) && new URL(typed).protocol === "https:" ? new URL(typed).origin : undefined;
  if (!server) throw new Stop(`${typed || "No address"} isn't a Dispand address: it starts with https://.`);
  await addRunner(io, { server, name: values.name ?? "dispand-runner", platform: platform(), arch: arch(), cloudInit: CLOUD_INIT });
} catch (err) {
  if (!(err instanceof Stop)) throw err;
  console.error(err.message);
  process.exit(1);
}
