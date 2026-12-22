// `dispand runner`: a runner in a local VM, or on this Linux machine itself. It makes the VM (or asks
// before changing this machine), runs `deploy/runner/cloud-init.sh` there (Docker, gVisor, the runner
// container), pairs it (the person approves it in Dispand, in the browser it opens), moves it to the
// runner image Dispand names, hands it the provider key its workers use, typed hidden and sent over the
// VM's own exec, never through Dispand, and waits for its sandbox self-test.

/** The ARM64 Ubuntu image Tart clones when there is no prebuilt runner image, with its guest agent (`tart exec`). */
export const TART_IMAGE = "ghcr.io/cirruslabs/ubuntu:latest";

import { parseArgs } from "node:util";
import { arch, availableParallelism, homedir, platform, totalmem } from "node:os";
import { join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { command, preflight, type Check, type Result } from "./check.ts";
import type { Io, Run } from "./io.ts";
import { nodeCheck } from "./node.ts";
import { Stop } from "./stop.ts";
import { asRoot, hostChecks, prepareHost } from "./linux.ts";
import { windowsChecks } from "./windows.ts";

/** `host`: this Linux machine itself, its own Docker with gVisor. */
export type Tool = "tart" | "multipass" | "host";

/** Saves the script from stdin, then runs it: run straight from stdin, a command in it that reads stdin would eat the rest. */
const SAVE_AND_RUN = 'f="$(mktemp)" && cat > "$f" && bash "$f"; s=$?; rm -f "$f"; exit $s';

/**
 * Moves the runner container to the image `$1`, as its card's update does: cloud-init.sh (on stdin) recreates it
 * on the same volume, so its pairing stays. If that fails, it makes it again on its image before, `$2`.
 */
const MOVE = [
  'f="$(mktemp)" && cat > "$f" && echo "Moving the runner to $1." && docker pull -q "$1" >/dev/null || exit 1',
  "docker stop -t 30 dispand-runner >/dev/null; docker rm -f dispand-runner >/dev/null",
  'DISPAND_RUNNER_IMAGE="$1" bash "$f" >/dev/null && s=0 || { s=1; echo "Back to $2."; docker rm -f dispand-runner >/dev/null 2>&1; DISPAND_RUNNER_IMAGE="$2" bash "$f" >/dev/null; }',
  'rm -f "$f"; exit $s',
].join("\n");
/** Prints the image Dispand named at pairing (an empty line if none), then the one the container runs. */
const IMAGES = `docker exec dispand-runner sh -c 'cat "$HOME/.config/dispand-runner/image"' 2>/dev/null || echo; docker inspect -f '{{.Config.Image}}' dispand-runner`;

/** Where a runner can go on this machine, best first: Tart only on Apple silicon. */
export function toolsFor(platform: string, arch: string): Tool[] {
  if (platform === "darwin") return arch === "arm64" ? ["tart", "multipass"] : ["multipass"];
  if (platform === "linux") return ["host", "multipass"];
  // Windows: no WSL2 target (docs/user/runners/add-a-runner-on-windows.md says why).
  if (platform === "win32") return ["multipass"];
  return [];
}

/** What a tool's menu line says, and how it installs on each system when it is missing. */
const INSTALL: Record<Exclude<Tool, "host">, { with: Record<string, [manager: string, ...string[]]>; page: string; label: string }> = {
  tart: { with: { darwin: ["brew", "install", "cirruslabs/cli/tart"] }, page: "https://tart.run", label: "Tart" },
  multipass: {
    with: {
      darwin: ["brew", "install", "--cask", "multipass"],
      linux: ["snap", "install", "multipass"],
      win32: ["winget", "install", "--exact", "--id", "Canonical.Multipass", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements"],
    },
    page: "https://canonical.com/multipass/install",
    label: "Multipass",
  },
};

const MACHINE: Record<string, string> = { darwin: "Mac", linux: "machine", win32: "PC" };

function choice(tool: Tool, platform: string) {
  return tool === "host" ? "This machine, in Docker with gVisor" : `A ${INSTALL[tool].label} VM on this ${MACHINE[platform]}`;
}

/** A command run in the VM (or on this machine, for `host`), as root, through the tool's own exec; `stdin`: it reads ours. */
function inVm(tool: Tool, name: string, command: string[], stdin = false, root = false): [string, string[]] {
  if (tool === "host") return asRoot(command, root);
  return tool === "tart" ? ["tart", ["exec", ...(stdin ? ["-i"] : []), name, "sudo", ...command]] : ["multipass", ["exec", name, "--", "sudo", ...command]];
}

async function must(io: Io, what: string, file: string, args: string[], options?: Parameters<Io["run"]>[2]) {
  if ((await io.run(file, args, options)) !== 0) throw new Stop(`${what} failed (${file} ${args[0]}).`);
}

/** A command's output lines, for reading what it prints. */
async function lines(io: Io, file: string, args: string[]): Promise<string[]> {
  const out: string[] = [];
  await must(io, "Reading the runner image", file, args, { onLine: (line) => void out.push(line) });
  return out;
}

async function pickTool(io: Io, tools: Tool[], platform: string): Promise<Tool> {
  if (tools.length === 1) return tools[0]!;
  io.say("Where does the runner go?");
  tools.forEach((tool, i) => io.say(`  ${i + 1}. ${choice(tool, platform)}${i === 0 ? " (recommended)" : ""}`));
  const answer = (await io.ask(`Choose 1-${tools.length} [1]: `)).trim() || "1";
  const tool = tools[Number(answer) - 1];
  if (!tool) throw new Stop(`No choice ${answer}.`);
  return tool;
}

/** How the tool installs here, as the person runs it; undefined when it can't. */
async function installer(io: Io, tool: Exclude<Tool, "host">, platform: string, root: boolean): Promise<[string, string[]] | undefined> {
  const [manager, ...args] = INSTALL[tool].with[platform] ?? [""];
  if (!manager || !(await io.has(manager))) return undefined;
  // Homebrew and winget (which asks Windows for an administrator itself) run as the person; snap as root.
  return manager === "snap" ? asRoot([manager, ...args], root) : [manager, args];
}

/** Installs the tool after asking, when the checks found it missing; then waits for Multipass's daemon. */
async function ensureTool(io: Io, tool: Exclude<Tool, "host">, platform: string, root: boolean) {
  if (!(await io.has(tool))) {
    const { page, label } = INSTALL[tool];
    const [file, command] = (await installer(io, tool, platform, root))!;
    const yes = (await io.ask(`${label} isn't installed. Install it (${[file, ...command].join(" ")})? [Y/n] `)).trim().toLowerCase();
    if (yes && yes !== "y" && yes !== "yes") throw new Stop(`Install ${label} (${page}), then run this again.`);
    await must(io, `Installing ${label}`, file, command);
    // A new install's folder reaches PATH in new terminals only (winget's, on Windows).
    if (!(await io.has(tool))) throw new Stop(`${label} is installed: open a new terminal, then run this again.`);
  }
  // Multipass's daemon is still starting for a while after its install (in the new terminal too, on
  // Windows): until it answers, every command fails. One that can't start (no virtualization) leaves
  // its client waiting forever, so each try has a time limit, for 2 minutes in all.
  if (tool === "multipass") {
    const end = Date.now() + 120_000;
    while ((await io.run("multipass", ["list"], { onLine: () => {}, timeout: 10_000 })) !== 0) {
      if (Date.now() >= end) throw new Stop(platform === "win32" ? NO_DAEMON_WINDOWS : NO_DAEMON);
      await sleep(5000);
    }
  }
}

const NO_DAEMON = "Multipass is installed but still doesn't answer after 2 minutes (its error, if any, is above): run this again in a moment.";

/** Said on Windows, where a Multipass that never answers is most often a PC without virtualization. */
const NO_DAEMON_WINDOWS = [
  "Multipass is installed but still doesn't answer after 2 minutes: virtualization seems off or unavailable on this PC.",
  'To check: open Task Manager, Performance, CPU, and look for "Virtualization: Enabled". Multipass also needs Hyper-V',
  "(Windows Pro, Enterprise or Education: Turn Windows features on or off, Hyper-V) or VirtualBox (Windows Home).",
  "If virtualization is disabled, turn it on in the PC's firmware settings (UEFI or BIOS, often called Intel VT-x or AMD-V),",
  "restart, then run this again. A PC that can't run VMs can't run a runner: use another machine, or a cloud VM",
  "(deploy/runner/README.md in the Dispand repository).",
].join("\n");

/** The tool's commands for this VM: what says it exists, and how to remove it. */
const VM: Record<Exclude<Tool, "host">, { exists: (name: string) => string[]; remove: (name: string) => string }> = {
  tart: { exists: (name) => ["get", name], remove: (name) => `tart stop ${name}; tart delete ${name}` },
  multipass: { exists: (name) => ["info", name], remove: (name) => `multipass delete --purge ${name}` },
};

/** What the VM is given (`makeVm`), which the checks hold this machine against. */
const VM_MEMORY = 8 * 1024 ** 3;
const VM_CPUS = 4;
const VM_DISK = 40 * 1024 ** 3;
/** What the machine keeps for itself beside the VM, below which it warns. */
const HOST_MEMORY = 4 * 1024 ** 3;

/** Where the tool keeps its VMs' disks on each system. */
function vmDisks(tool: Exclude<Tool, "host">, platform: string, env: NodeJS.ProcessEnv): string {
  if (tool === "tart") return env.TART_HOME || join(homedir(), ".tart");
  if (platform === "win32") return win32.join(env.ProgramData || "C:\\ProgramData", "Multipass");
  return platform === "darwin" ? "/var/root/Library/Application Support/multipassd" : "/var/snap/multipass";
}

const gib = (bytes: number) => `${Math.round((bytes / 1024 ** 3) * 10) / 10} GiB`;

/** Whether Dispand answers at `server`: its runner's build manifest, which every Dispand serves. Nothing else leaves this machine. */
async function serverCheck(io: Io, server: string): Promise<Result> {
  const fix = "Check the address (the one you open Dispand at in your browser) and that this machine reaches it.";
  try {
    const { status, body } = await io.get(new URL("/runner/build.json", server).href);
    let buildId: unknown;
    try {
      buildId = (JSON.parse(body) as { buildId?: unknown } | null)?.buildId;
    } catch {
      // Not JSON: not a Dispand.
    }
    if (status === 200 && typeof buildId === "string") return { status: "ok", found: `Dispand answers at ${server}` };
    return { status: "problem", found: `${server} answers, but isn't a Dispand server (HTTP ${status}).`, fix };
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    const why =
      (err as Error).name === "TimeoutError"
        ? "no answer within 10 s"
        : cause === "ENOTFOUND"
          ? "no such name"
          : cause === "ECONNREFUSED"
            ? "connection refused"
            : (cause ?? (err as Error).message);
    return { status: "problem", found: `Nothing answers at ${server} (${why}).`, fix };
  }
}

/** What the runner needs, where it goes: run before anything changes. */
function checks(io: Io, tool: Tool, options: Options): Check[] {
  const common: Check[] = [async () => nodeCheck(process.versions.node, process.platform, process.env), async () => serverCheck(io, options.server)];
  if (tool === "host") return [...common, ...hostChecks(io)];
  const { name, platform, memory = totalmem(), cpus = availableParallelism(), root = false } = options;
  const { label, page } = INSTALL[tool];
  const machine = `this ${MACHINE[platform] ?? "machine"}`;
  return [
    ...common,
    ...(platform === "win32" ? windowsChecks(io, process.env) : []),
    async (): Promise<Result> => {
      if (await io.has(tool)) return { status: "ok", found: `${label} is installed` };
      const install = await installer(io, tool, platform, root);
      return install
        ? { status: "install", found: `${label} isn't installed: you'll be asked to install it (${command(install.flat().join(" "))}).` }
        : { status: "problem", found: `${label} isn't installed.`, fix: `Install it: ${page}` };
    },
    // A VM of this name, from an earlier try, would make the tool fail with no hint of what to do.
    // A Multipass whose daemon can't start leaves its client waiting: the limit lets `ensureTool` say why.
    async () =>
      (await io.has(tool)) && (await io.run(tool, VM[tool].exists(name), { onLine: () => {}, timeout: 10_000 })) === 0
        ? {
            status: "problem",
            found: `A VM named ${name} already exists.`,
            fix: `Remove it (${command(VM[tool].remove(name))}), or choose another name with --name.`,
          }
        : undefined,
    // Warnings, never problems: the tool decides what it can start, and a machine near a line may still run it.
    async () =>
      memory - VM_MEMORY >= HOST_MEMORY
        ? { status: "ok", found: `${gib(memory)} of memory: the VM takes ${gib(VM_MEMORY)}` }
        : {
            status: "warning",
            found: `${gib(memory)} of memory: the VM takes ${gib(VM_MEMORY)}, which leaves less than ${gib(HOST_MEMORY)} to ${machine}.`,
            fix: "It may run slowly: close other apps while agents run.",
          },
    async () =>
      cpus >= VM_CPUS
        ? { status: "ok", found: `${cpus} CPUs: the VM takes ${VM_CPUS}` }
        : {
            status: "warning",
            found: `${cpus} CPUs: the VM is given ${VM_CPUS}.`,
            fix: `${label} may refuse to start it: if it does, use a machine with ${VM_CPUS} CPUs or more.`,
          },
    async () => {
      const free = io.freeBytes(vmDisks(tool, platform, process.env));
      if (free === undefined) return undefined;
      return free >= VM_DISK
        ? { status: "ok", found: `${gib(free)} free on disk: the VM's disk grows up to ${gib(VM_DISK)}` }
        : {
            status: "warning",
            found: `${gib(free)} free on disk: the VM's disk grows up to ${gib(VM_DISK)} as agents work.`,
            fix: "Free some space before it fills up.",
          };
    },
  ];
}

async function makeVm(io: Io, tool: Exclude<Tool, "host">, name: string, prebuilt: string) {
  io.say(`Making the VM ${name}: a few minutes the first time.`);
  if (tool === "tart") {
    // The runner's own image, Docker and the runner already in it; Tart's Ubuntu image when it can't be had.
    if (!prebuilt || (await io.run("tart", ["clone", prebuilt, name])) !== 0) {
      if (prebuilt) io.say("The prebuilt runner image couldn't be had: installing on Ubuntu instead, a few minutes more.");
      await must(io, "Getting the Ubuntu image", "tart", ["clone", TART_IMAGE, name]);
    }
    await must(io, "Sizing the VM", "tart", ["set", name, "--cpu", "4", "--memory", "8192", "--disk-size", "40"]);
    io.start("tart", ["run", name, "--no-graphics"]);
    await must(io, "Starting the VM", "tart", ["ip", name, "--wait", "180"], { onLine: () => {} });
  } else {
    await must(io, "Making the VM", "multipass", ["launch", "24.04", "--name", name, "--cpus", "4", "--memory", "8G", "--disk", "40G", "--timeout", "1200"]);
  }
}

/** Said when gVisor can't run where the runner goes: no weaker sandbox stands in for it. */
const NO_GVISOR = "gVisor can't run here, so the runner's sandbox can't either, and nothing weaker stands in for it.";

/** Does gVisor start a container there, with the runner's own image? Checked before pairing, so a runner that can't work is never paired. */
async function gvisorRuns(io: Io, exec: Exec) {
  const probe = 'docker run --rm --runtime=runsc --entrypoint true "$(docker inspect -f "{{.Config.Image}}" dispand-runner)"';
  return (await io.run(...exec(["sh", "-c", probe]), { onLine: () => {} })) === 0;
}

/**
 * The runner's sandbox self-test, which it runs at each start (`apps/runner/src/main.ts`): the line that
 * says how it went, read from the logs of this start; undefined if none came within 10 minutes.
 */
async function selfTest(io: Io, exec: Exec) {
  let since = "";
  await must(io, "Reading the runner's start", ...exec(["docker", "inspect", "-f", "{{.State.StartedAt}}", "dispand-runner"]), {
    onLine: (line) => (since = line.trim()),
  });
  for (let tries = 0; tries < 120; tries++) {
    let outcome: string | undefined;
    await io.run(...exec(["sh", "-c", 'docker logs --since "$1" dispand-runner 2>&1', "sh", since]), {
      onLine: (line) => (outcome ??= /sandbox self-test passed on \w+|failed the sandbox self-test|sandbox self-test didn't run/.exec(line)?.[0]),
    });
    if (outcome) return outcome;
    await sleep(5000);
  }
}

type Exec = (command: string[], stdin?: boolean) => [string, string[]];
type Options = {
  server: string;
  name: string;
  platform: string;
  arch: string;
  cloudInit: string;
  prebuilt?: string;
  root?: boolean;
  /** This machine's memory in bytes and its CPUs; Node's own figures when left out. */
  memory?: number;
  cpus?: number;
};

/**
 * `server`: the Dispand the runner joins (its address, as the browser opens it). `cloudInit`: the
 * `deploy/runner/cloud-init.sh` this installer was released with, run in the VM (or on this machine) as is.
 * `root`: this process already runs as root (no `sudo` on this machine). `prebuilt`: the Tart image of the
 * runner VM this installer was released with, by digest (`deploy/runner/images/build-tart.sh`), or "".
 */
export async function addRunner(io: Io, options: Options) {
  const tools = toolsFor(options.platform, options.arch);
  if (!tools.length)
    throw new Stop(
      "For now this sets up a runner on a Mac, on Linux or on Windows. On other machines, follow deploy/runner/README.md in the Dispand repository.",
    );
  await setUp(io, await pickTool(io, tools, options.platform), options);
}

/** `fallback`: after this machine's own install, whose Docker and gVisor stay, so a stop says so. */
async function setUp(io: Io, tool: Tool, options: Options, fallback = false): Promise<void> {
  const { server, name, platform, cloudInit, root = false } = options;
  await preflight(
    io,
    "Checking what the runner needs:",
    checks(io, tool, options),
    fallback
      ? (problems) =>
          `Docker and gVisor stay on this machine, and nothing else was changed: fix ${problems === 1 ? "the problem" : `the ${problems} problems`} above, then run this again.`
      : undefined,
  );
  if (tool === "host") await prepareHost(io, root);
  else {
    await ensureTool(io, tool, platform, root);
    await makeVm(io, tool, name, tool === "tart" ? (options.prebuilt ?? "") : "");
  }
  const exec: Exec = (command, stdin = false) => inVm(tool, name, command, stdin, root);
  const where = tool === "host" ? "on this machine" : "in the VM";

  io.say(`Installing Docker, gVisor and the runner ${where}.`);
  await must(io, "Installing the runner", ...exec(["bash", "-c", SAVE_AND_RUN], true), { input: cloudInit });
  if (!(await gvisorRuns(io, exec))) {
    const removal = exec(["docker", "rm", "-f", "dispand-runner"]).flat().join(" ");
    if (tool !== "host") throw new Stop(`${NO_GVISOR} The runner isn't paired. Remove the VM (${VM[tool].remove(name)}).`);
    io.say(`${NO_GVISOR} The runner isn't paired: Docker and gVisor stay installed, and its waiting container stays until you remove it (${removal}).`);
    const yes = (await io.ask("Set the runner up in a Multipass VM on this machine instead? [Y/n] ")).trim().toLowerCase();
    if (yes && yes !== "y" && yes !== "yes") throw new Stop("Nothing else was changed.");
    return setUp(io, "multipass", options, true);
  }
  const move = (image: string, from: string) => io.run(...exec(["bash", "-c", MOVE, "move", image, from], true), { input: cloudInit });

  // `pair` prints the approval link, shown as is; the one opened is built from `server` and the code alone,
  // so a server can't send the browser elsewhere.
  let opened = false;
  await must(
    io,
    "Pairing",
    ...exec(["docker", "exec", "dispand-runner", "dispand-runner", "pair", "--server", server, "--root", "/var/lib/dispand-runner/work"]),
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
  const shown = (command: string[], stdin = false) => exec(command, stdin).flat().join(" ");
  let provider = "anthropic";
  try {
    // The runner image built from Dispand's own commit, which its card asks for: the server's word, so the person
    // opts in (an older image would lack fixes this one has). Not on this machine, where the container may be one
    // found here, with its own options: its card updates it.
    const [named = "", own = ""] = tool === "host" ? [] : await lines(io, ...exec(["sh", "-c", IMAGES]));
    if (named && named !== own) {
      const yes = (await io.ask(`Dispand names the runner image built from its own commit, ${named}; this runner runs ${own}. Move it there? [y/N] `))
        .trim()
        .toLowerCase();
      // A failed move goes on to the key and the self-test below, which decide whether the runner keeps serving.
      if ((yes === "y" || yes === "yes") && (await move(named, own)) !== 0) io.say("The runner wasn't moved.");
    }
    provider = (await io.ask("Which provider key do its workers use: anthropic, openai, or none for now? [anthropic] ")).trim().toLowerCase() || "anthropic";
    if (provider !== "none") {
      if (provider !== "anthropic" && provider !== "openai") throw new Stop(`No provider ${provider}.`);
      const key = await io.askHidden(`The ${provider} API key (hidden): `);
      // On stdin, never argv: other processes in the VM would see it.
      await must(io, "Setting the key", ...exec(["docker", "exec", "-i", "dispand-runner", "dispand-runner", "model-key", provider], true), {
        input: `${key}\n`,
      });
    }
    await must(io, "Restarting the runner", ...exec(["docker", "restart", "dispand-runner"]), { onLine: () => {} });
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    // The key's line is for a POSIX shell: on Windows, the VM's own (`multipass shell`).
    const keyCommand = ["docker", "exec", "-i", "dispand-runner", "dispand-runner", "model-key", provider === "openai" ? provider : "anthropic"];
    throw new Stop(
      [
        err.message,
        `The runner ${name} is paired. To finish, set its key and restart it:`,
        ...(platform === "win32" ? [`  multipass shell ${name}`, "  then, in the VM:"] : []),
        `  (printf 'Key: '; read -rs KEY; echo; printf '%s\\n' "$KEY" | ${platform === "win32" ? ["sudo", ...keyCommand].join(" ") : shown(keyCommand, true)})`,
        ...(platform === "win32" ? ["  exit"] : []),
        `  ${shown(["docker", "restart", "dispand-runner"])}`,
      ].join("\n"),
    );
  }

  // The self-test decides: a runner that passed only on runc, or not at all, is stopped rather than left serving.
  io.say("Waiting for the runner's sandbox self-test.");
  // One that didn't report within the wait is stopped too: it may be serving on runc.
  const outcome = await selfTest(io, exec);
  if (outcome !== "sandbox self-test passed on runsc") {
    const halt = [
      ["docker", "update", "--restart", "no", "dispand-runner"],
      ["docker", "stop", "dispand-runner"],
    ];
    let stopped = true;
    // Each is tried, whatever the one before did.
    for (const command of halt) stopped = (await io.run(...exec(command), { onLine: () => {} })) === 0 && stopped;
    throw new Stop(
      [
        outcome
          ? `The runner's ${outcome}. ${NO_GVISOR}`
          : `The runner's sandbox self-test didn't report within 10 minutes: ${shown(["docker", "logs", "dispand-runner"])} says what it was doing.`,
        stopped
          ? `The runner ${name} is paired but stopped: delete it in Dispand${tool === "host" ? ", and choose a Multipass VM when you run this again" : ""}.`
          : `The runner ${name} may still run, as stopping it for good failed: stop it now (${halt.map((command) => shown(command)).join("; ")}), then delete it in Dispand.`,
      ].join("\n"),
    );
  }
  io.say(`Done: the runner ${name} passed its sandbox self-test on gVisor and is on its way online in Dispand.`);
}

/** `deploy/runner/cloud-init.sh` as this release has it, put in by `build.ts`. */
declare const CLOUD_INIT: string;
/** The runner's Tart image this release was built with, by digest, or "" (put in by `build.ts`). */
declare const TART_RUNNER_IMAGE: string;

/** `npx dispand runner [--server <address>] [--name <VM name>]`. */
export const run: Run = async (args, io) => {
  const { values } = parseArgs({ args, options: { server: { type: "string" }, name: { type: "string" } } });
  const typed = (values.server ?? (await io.ask("Your Dispand's address (https://…): "))).trim();
  // HTTPS only, checked before any VM is made: the runner takes plain HTTP for its own loopback alone,
  // which in the VM is not this Mac.
  const server = URL.canParse(typed) && new URL(typed).protocol === "https:" ? new URL(typed).origin : undefined;
  if (!server) throw new Stop(`${typed || "No address"} isn't a Dispand address: it starts with https://.`);
  const root = process.getuid?.() === 0;
  await addRunner(io, {
    server,
    name: values.name ?? "dispand-runner",
    platform: platform(),
    arch: arch(),
    cloudInit: CLOUD_INIT,
    prebuilt: TART_RUNNER_IMAGE,
    root,
  });
};
