// `dispand runner`: a runner in a local VM. It makes the VM, runs `deploy/runner/cloud-init.sh` in it
// (Docker, gVisor, the runner container), pairs it (the person approves it in Dispand, in the browser
// it opens) and hands it the provider key its workers use, typed hidden and sent over the VM's own
// exec, never through Dispand.

/** The ARM64 Ubuntu image Tart clones, with its guest agent (`tart exec`). */
export const TART_IMAGE = "ghcr.io/cirruslabs/ubuntu:latest";

import { parseArgs } from "node:util";
import { arch, platform } from "node:os";
import type { Io, Run } from "./io.ts";
import { Stop } from "./stop.ts";

export type Tool = "tart" | "multipass";

/** Saves the script from stdin, then runs it: run straight from stdin, a command in it that reads stdin would eat the rest. */
const SAVE_AND_RUN = 'f="$(mktemp)" && cat > "$f" && bash "$f"; s=$?; rm -f "$f"; exit $s';

/** The local VM tools this machine runs, best first: Tart only on Apple silicon. */
export function toolsFor(platform: string, arch: string): Tool[] {
  if (platform !== "darwin") return [];
  return arch === "arm64" ? ["tart", "multipass"] : ["multipass"];
}

const INSTALL: Record<Tool, { brew: string[]; page: string; label: string }> = {
  tart: { brew: ["install", "cirruslabs/cli/tart"], page: "https://tart.run", label: "Tart" },
  multipass: { brew: ["install", "--cask", "multipass"], page: "https://canonical.com/multipass/install", label: "Multipass" },
};

/** A command run in the VM, as root, through the tool's own exec; `stdin`: it reads ours. */
function inVm(tool: Tool, name: string, command: string[], stdin = false): [string, string[]] {
  return tool === "tart" ? ["tart", ["exec", ...(stdin ? ["-i"] : []), name, "sudo", ...command]] : ["multipass", ["exec", name, "--", "sudo", ...command]];
}

async function must(io: Io, what: string, file: string, args: string[], options?: Parameters<Io["run"]>[2]) {
  if ((await io.run(file, args, options)) !== 0) throw new Stop(`${what} failed (${file} ${args[0]}).`);
}

async function pickTool(io: Io, tools: Tool[]): Promise<Tool> {
  if (tools.length === 1) return tools[0]!;
  io.say("Where does the runner go?");
  tools.forEach((tool, i) => io.say(`  ${i + 1}. A ${INSTALL[tool].label} VM on this Mac${i === 0 ? " (recommended)" : ""}`));
  const answer = (await io.ask(`Choose 1-${tools.length} [1]: `)).trim() || "1";
  const tool = tools[Number(answer) - 1];
  if (!tool) throw new Stop(`No choice ${answer}.`);
  return tool;
}

async function ensureTool(io: Io, tool: Tool) {
  if (await io.has(tool)) return;
  const { brew, page, label } = INSTALL[tool];
  if (!(await io.has("brew"))) throw new Stop(`${label} isn't installed: install it (${page}), then run this again.`);
  const yes = (await io.ask(`${label} isn't installed. Install it with Homebrew (brew ${brew.join(" ")})? [Y/n] `)).trim().toLowerCase();
  if (yes && yes !== "y" && yes !== "yes") throw new Stop(`Install ${label} (${page}), then run this again.`);
  await must(io, `Installing ${label}`, "brew", brew);
}

/** The tool's commands for this VM: what says it exists, and how to remove it. */
const VM: Record<Tool, { exists: (name: string) => string[]; remove: (name: string) => string }> = {
  tart: { exists: (name) => ["get", name], remove: (name) => `tart stop ${name}; tart delete ${name}` },
  multipass: { exists: (name) => ["info", name], remove: (name) => `multipass delete --purge ${name}` },
};

async function makeVm(io: Io, tool: Tool, name: string) {
  // A VM of this name, from an earlier try, would make the tool fail with no hint of what to do.
  if ((await io.run(tool, VM[tool].exists(name), { onLine: () => {} })) === 0)
    throw new Stop(`A VM named ${name} already exists. Remove it (${VM[tool].remove(name)}) or choose another name with --name.`);
  io.say(`Making the VM ${name}: a few minutes the first time.`);
  if (tool === "tart") {
    await must(io, "Getting the Ubuntu image", "tart", ["clone", TART_IMAGE, name]);
    await must(io, "Sizing the VM", "tart", ["set", name, "--cpu", "4", "--memory", "8192", "--disk-size", "40"]);
    io.start("tart", ["run", name, "--no-graphics"]);
    await must(io, "Starting the VM", "tart", ["ip", name, "--wait", "180"], { onLine: () => {} });
  } else {
    await must(io, "Making the VM", "multipass", ["launch", "24.04", "--name", name, "--cpus", "4", "--memory", "8G", "--disk", "40G", "--timeout", "1200"]);
  }
}

/**
 * `server`: the Dispand the runner joins (its address, as the browser opens it). `cloudInit`: the
 * `deploy/runner/cloud-init.sh` this installer was released with, run in the VM as is.
 */
export async function addRunner(
  io: Io,
  { server, name, platform, arch, cloudInit }: { server: string; name: string; platform: string; arch: string; cloudInit: string },
) {
  const tools = toolsFor(platform, arch);
  if (!tools.length) throw new Stop("For now this sets up a runner on a Mac. On other machines, follow deploy/runner/README.md in the Dispand repository.");
  const tool = await pickTool(io, tools);
  await ensureTool(io, tool);
  await makeVm(io, tool, name);

  io.say("Installing Docker, gVisor and the runner in the VM.");
  await must(io, "Installing the runner", ...inVm(tool, name, ["bash", "-c", SAVE_AND_RUN], true), { input: cloudInit });

  // `pair` prints the approval link, shown as is; the one opened is built from `server` and the code alone,
  // so a server can't send the browser elsewhere.
  let opened = false;
  await must(
    io,
    "Pairing",
    ...inVm(tool, name, ["docker", "exec", "dispand-runner", "dispand-runner", "pair", "--server", server, "--root", "/var/lib/dispand-runner/work"]),
    {
      onLine: (line) => {
        io.say(line);
        const code = /\/pair\?code=([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(line)?.[1];
        if (code && !opened) {
          opened = true;
          void io.open(new URL(`/pair?code=${code}`, server).href);
        }
      },
    },
  );

  // Paired now: a step that stops from here says how to finish by hand, on the same VM.
  // Run by the person: the key is read silently by their shell and piped in, as above (the runner's own prompt echoes).
  const shown = (command: string[], stdin = false) => inVm(tool, name, command, stdin).flat().join(" ");
  let provider = "anthropic";
  try {
    provider = (await io.ask("Which provider key do its workers use: anthropic, openai, or none for now? [anthropic] ")).trim().toLowerCase() || "anthropic";
    if (provider !== "none") {
      if (provider !== "anthropic" && provider !== "openai") throw new Stop(`No provider ${provider}.`);
      const key = await io.askHidden(`The ${provider} API key (hidden): `);
      // On stdin, never argv: other processes in the VM would see it.
      await must(io, "Setting the key", ...inVm(tool, name, ["docker", "exec", "-i", "dispand-runner", "dispand-runner", "model-key", provider], true), {
        input: `${key}\n`,
      });
    }
    await must(io, "Restarting the runner", ...inVm(tool, name, ["docker", "restart", "dispand-runner"]), { onLine: () => {} });
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    throw new Stop(
      [
        err.message,
        `The runner ${name} is paired. To finish, set its key and restart it:`,
        `  (printf 'Key: '; read -rs KEY; echo; printf '%s\\n' "$KEY" | ${shown(["docker", "exec", "-i", "dispand-runner", "dispand-runner", "model-key", provider === "openai" ? provider : "anthropic"], true)})`,
        `  ${shown(["docker", "restart", "dispand-runner"])}`,
      ].join("\n"),
    );
  }
  io.say(`Done: the runner ${name} is on its way online in Dispand.`);
}

/** `deploy/runner/cloud-init.sh` as this release has it, put in by `build.ts`. */
declare const CLOUD_INIT: string;

/** `npx dispand runner [--server <address>] [--name <VM name>]`. */
export const run: Run = async (args, io) => {
  const { values } = parseArgs({ args, options: { server: { type: "string" }, name: { type: "string" } } });
  const typed = (values.server ?? (await io.ask("Your Dispand's address (https://…): "))).trim();
  // HTTPS only, checked before any VM is made: the runner takes plain HTTP for its own loopback alone,
  // which in the VM is not this Mac.
  const server = URL.canParse(typed) && new URL(typed).protocol === "https:" ? new URL(typed).origin : undefined;
  if (!server) throw new Stop(`${typed || "No address"} isn't a Dispand address: it starts with https://.`);
  await addRunner(io, { server, name: values.name ?? "dispand-runner", platform: platform(), arch: arch(), cloudInit: CLOUD_INIT });
};
