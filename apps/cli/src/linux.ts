// "This machine" on Linux: the runner in the machine's own Docker, with gVisor. It changes someone's
// machine, so before anything runs as root it says what will be installed or changed and asks; then
// `cloud-init.sh` does it through `sudo`, which asks for the password on the terminal itself. Docker's
// own settings are kept: `runsc install` adds its runtime to `daemon.json`, after a copy of it.
import { homedir } from "node:os";
import { join } from "node:path";
import type { Io } from "./io.ts";
import { Stop } from "./stop.ts";

/** The systems this target was tried on (`/etc/os-release`'s ID and VERSION_ID), on amd64 and arm64: others are refused, never guessed. */
export const TRIED: Record<string, string[]> = { ubuntu: ["24.04", "26.04"], debian: ["13"], fedora: ["45"] };

export const DOCS = "https://github.com/polystartup/dispand/blob/main/docs/user/runners/add-a-runner-on-linux.md";

const DAEMON_JSON = "/etc/docker/daemon.json";

/** As root: `sudo`, which asks for the password on the terminal itself, never on a pipe; none when already root. */
export const asRoot = (command: string[], root: boolean): [string, string[]] => (root ? [command[0]!, command.slice(1)] : ["sudo", command]);

/** `/etc/os-release`'s fields. */
export function osRelease(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/^(\w+)=(["']?)(.*)\2$/gm)].map(([, key, , value]) => [key!, value!]));
}

/** Before the install on this machine: the system is one we tried, no runner is paired here, and the person agreed to what changes. */
export async function prepareHost(io: Io, root: boolean) {
  const os = osRelease(io.read("/etc/os-release") ?? "");
  if (!TRIED[os.ID ?? ""]?.includes(os.VERSION_ID ?? "")) {
    const tried = Object.entries(TRIED).flatMap(([id, versions]) => versions.map((version) => `${id} ${version}`));
    throw new Stop(
      `This runs on ${tried.join(", ")}, the systems it was tried on, not on ${os.PRETTY_NAME ?? "a system without /etc/os-release"}. Choose a Multipass VM, or set the runner up by hand: ${DOCS}#other-systems`,
    );
  }
  // The bare install, a systemd user unit, already serves from this machine.
  if (io.read(join(homedir(), ".config/systemd/user/dispand-runner.service")) !== undefined)
    throw new Stop("A runner is already installed on this machine (the dispand-runner service): nothing was changed.");

  const daemon = io.read(DAEMON_JSON);
  let registered = false;
  if (daemon !== undefined) {
    try {
      registered = !!(JSON.parse(daemon) as { runtimes?: Record<string, unknown> } | null)?.runtimes?.runsc;
    } catch {
      throw new Stop(`${DAEMON_JSON} isn't valid JSON, so gVisor's runtime can't be added to it: fix it, then run this again. Nothing was changed.`);
    }
  }
  const docker = await io.has("docker");
  const fedora = os.ID === "fedora";
  const steps = [
    !docker && "install Docker, from Docker's repository",
    !(await io.has("runsc")) && `install gVisor (runsc, ${fedora ? "from its release, checksum checked" : "from gVisor's repository"})`,
    !registered &&
      (daemon === undefined
        ? `write ${DAEMON_JSON} with gVisor's runtime`
        : `add gVisor's runtime to ${DAEMON_JSON}, keeping all its settings (a copy is saved next to it first)`),
    !registered && docker && "reload Docker's settings: Docker doesn't restart, and running containers keep running",
    "start the runner's container, dispand-runner (one already here is kept), which gets Docker's socket (root on this machine): keep other workloads off this machine",
  ].filter(Boolean);
  io.say(`This puts the runner on this machine. As root (${root ? "you are" : "with sudo"}), it will:\n${steps.map((step) => `  - ${step}`).join("\n")}`);
  const yes = (await io.ask("Go ahead? [y/N] ")).trim().toLowerCase();
  if (yes !== "y" && yes !== "yes") throw new Stop("Nothing was changed.");
  if (!root && (await io.run("sudo", ["-v"])) !== 0) throw new Stop("sudo didn't let this run as root: nothing was changed.");

  // A runner already here is never replaced: one that waits to be paired is paired, one that is paired stops this.
  const quiet = (command: string[], onLine = (_line: string) => {}) => io.run(...asRoot(command, root), { onLine });
  // A stopped Docker can't say what runner state it holds: it is started by the person, not guessed past.
  if (docker && (await quiet(["docker", "info"])) !== 0)
    throw new Stop(
      `Docker is installed here but isn't running: start it (${asRoot(["systemctl", "start", "docker"], root).flat().join(" ")}), then run this again. Nothing was changed.`,
    );
  let running = "";
  if (docker && (await quiet(["docker", "container", "inspect", "-f", "{{.State.Running}}", "dispand-runner"], (line) => (running = line.trim()))) === 0) {
    // A stopped one (a failed self-test stops it) can't say whether it is paired.
    if (running !== "true")
      throw new Stop(
        `A dispand-runner container is on this machine, stopped: nothing was changed. Remove it (${asRoot(["docker", "rm", "-f", "dispand-runner"], root).flat().join(" ")}, then the volume dispand-runner, and delete it in Dispand if it was paired), then run this again.`,
      );
    const config = '[ -e "${XDG_CONFIG_HOME:-$HOME/.config}/dispand-runner/config.json" ]';
    if ((await quiet(["docker", "exec", "dispand-runner", "sh", "-c", config])) === 0)
      throw new Stop(
        `A runner is already installed and paired on this machine (the dispand-runner container): nothing was changed. To set it up again, remove it (${asRoot(["docker", "rm", "-f", "dispand-runner"], root).flat().join(" ")}, then the volume dispand-runner) and delete it in Dispand.`,
      );
    io.say("A runner waiting to be paired is already on this machine: it is kept, and paired.");
  } else if (docker && (await quiet(["docker", "volume", "inspect", "dispand-runner"])) === 0) {
    // The state of a removed container, maybe paired: a new container would take it on, and pairing would replace it.
    throw new Stop(
      `The volume dispand-runner, from an earlier runner, is on this machine: nothing was changed. Remove it (${asRoot(["docker", "volume", "rm", "dispand-runner"], root).flat().join(" ")}, and delete that runner in Dispand if it was paired), then run this again.`,
    );
  }
}
