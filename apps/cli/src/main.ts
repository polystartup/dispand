// `npx dispand [command]`: one line per command below (its menu entry, its usage, its file); bare, it asks which.
import { io, type Run } from "./io.ts";
import { Stop } from "./stop.ts";

// prettier-ignore
const COMMANDS: Record<string, [menu: string, usage: string, load: () => Promise<{ run: Run }>]> = {
  try: ["A demo, on this computer", "try [--no-open]  Open a disposable demo workspace in the browser: a made-up business, scripted agents, nothing to set up.", () => import("./try.ts")],
  runner: ["A runner on this machine", "runner [--server <your Dispand's address>] [--name <VM name>]  Add a runner that runs Dispand's agents: a VM on this Mac (Tart or Multipass), or on Linux this machine (Docker with gVisor) or a Multipass VM.", () => import("./runner.ts")],
  "self-host": ["A Dispand server on this machine", "self-host [--dir <folder>] [--port <port>] [--project <name>]  Install a Dispand server here with Docker Compose, at http://127.0.0.1:<port> (default ~/.dispand/server, 3000, dispand).", () => import("./self-host.ts")],
  plugin: ["A check of a plugin folder", "plugin check <folder>  Check a plugin folder the way Dispand reads it: what Set up would make, and what it wouldn't import.", () => import("./plugin.ts")],
};

const USAGE = `Usage: npx dispand <command>\n\n${Object.values(COMMANDS)
  .map(([, usage]) => `  ${usage}`)
  .join("\n")}`;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
// Options alone (`npx dispand --server …`) go to the command chosen from the menu.
const options = argv[0]?.startsWith("-");
const name = options ? undefined : argv[0];
const args = options ? argv : argv.slice(1);
if (name && !Object.hasOwn(COMMANDS, name)) {
  console.log(USAGE);
  process.exit(2);
}
try {
  let chosen = name;
  if (!chosen) {
    const keys = Object.keys(COMMANDS);
    io.say(`What do you want to set up?\n${keys.map((key, i) => `  ${i + 1}. ${COMMANDS[key]![0]}`).join("\n")}`);
    const answer = (await io.ask(`Choose 1${keys.length > 1 ? `-${keys.length}` : ""} [1]: `)).trim() || "1";
    chosen = keys[Number(answer) - 1];
    if (!chosen) throw new Stop(`No choice ${answer}.`);
  }
  await (await COMMANDS[chosen]![2]()).run(args, io);
} catch (err) {
  if (!(err instanceof Stop)) throw err;
  console.error(err.message);
  process.exit(1);
}
