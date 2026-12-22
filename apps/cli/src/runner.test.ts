import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

// The self-test wait polls every 5 s: no real waiting here.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
import type { Io } from "./io.ts";
import { Stop } from "./stop.ts";
import { addRunner, TART_IMAGE, toolsFor } from "./runner.ts";

const LINK = "https://dispand.example/pair?code=ABCD-EFGH";
const CLOUD_INIT = "#!/usr/bin/env bash\necho cloud-init\n";
const PROBE = 'docker run --rm --runtime=runsc --entrypoint true "$(docker inspect -f "{{.Config.Image}}" dispand-runner)"';
const UBUNTU = { "/etc/os-release": 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nID=ubuntu\nVERSION_ID="24.04"\n' };

/** What Windows PowerShell prints of a PC: its edition id and name, a running hypervisor, the firmware's virtualization. */
const WINDOWS_PRO = ["Professional", "Microsoft Windows 11 Pro", "False", "True"];

const isPair = (args: string[]) => args.includes("pair");

/** Records what the flow runs and asks; `answers` in order; no VM exists yet, every other command succeeds, `pair` prints the link and the self-test passes on `selfTest`. */
function fake(
  answers: string[],
  installed = ["tart", "multipass", "brew"],
  failing = (_args: string[]) => false,
  {
    files = {},
    selfTest = "runsc",
    stopped = false,
    server = async () => ({ status: 200, body: JSON.stringify({ buildId: "a".repeat(64) }) }),
    free = 100 * 1024 ** 3,
    windows = WINDOWS_PRO,
  }: { files?: Record<string, string>; selfTest?: string; stopped?: boolean; server?: Io["get"]; free?: number; windows?: string[] } = {},
) {
  const runs: { file: string; args: string[]; input?: string }[] = [];
  const opened: string[] = [];
  const said: string[] = [];
  const started: string[][] = [];
  const io: Io = {
    run: async (file, args, options = {}) => {
      runs.push({ file, args, ...(options.input === undefined ? {} : { input: options.input }) });
      // Homebrew's install is on PATH at once; winget's only in a new terminal.
      if (file === "brew" && args[0] === "install") installed.push(args.at(-1)!.split("/").at(-1)!);
      if (file.endsWith("powershell.exe")) windows.forEach((line) => options.onLine?.(line));
      if (isPair(args)) {
        // The server's printed link may name any host: the one opened is built from --server.
        options.onLine?.("To pair this runner, open https://elsewhere.example/pair?code=ABCD-EFGH");
        options.onLine?.("and approve it. https://elsewhere.example/pair?code=ABCD-EFGH");
      }
      if (args.includes("{{.State.StartedAt}}")) options.onLine?.("2026-12-22T10:00:00Z");
      if (args.includes("{{.State.Running}}")) options.onLine?.(stopped ? "false" : "true");
      if (args.some((arg) => arg.includes("docker logs"))) options.onLine?.(`dispand-runner: sandbox self-test passed on ${selfTest}`);
      // No VM, and no dispand-runner volume, unless a test says otherwise.
      return args[0] === "get" || (file !== "docker" && args[0] === "info") || args.includes("volume") || failing(args) ? 1 : 0;
    },
    start: (file, args) => started.push([file, ...args]),
    has: async (file) => installed.includes(file),
    read: (path) => files[path],
    ask: async () => answers.shift() ?? "",
    askHidden: async () => answers.shift() ?? "",
    open: async (url) => (opened.push(url), true),
    say: (text) => void said.push(text),
    get: server,
    freeBytes: () => free,
  };
  return { io, runs, opened, said, started };
}

test("Tart on Apple silicon, Multipass on Intel Macs, this machine or Multipass on Linux, Multipass on Windows", () => {
  expect(toolsFor("darwin", "arm64")).toEqual(["tart", "multipass"]);
  expect(toolsFor("darwin", "x64")).toEqual(["multipass"]);
  expect(toolsFor("linux", "x64")).toEqual(["host", "multipass"]);
  expect(toolsFor("win32", "x64")).toEqual(["multipass"]);
  expect(toolsFor("freebsd", "x64")).toEqual([]);
});

test("a Tart runner: the VM, the install, the pairing link opened once, and the key on stdin only", async () => {
  const { io, runs, opened, started } = fake(["", "anthropic", "sk-SENTINEL"]);
  await addRunner(io, { server: "https://dispand.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT });
  expect(runs.map((r) => [r.file, ...r.args].join(" "))).toEqual([
    "tart get box",
    `tart clone ${TART_IMAGE} box`,
    "tart set box --cpu 4 --memory 8192 --disk-size 40",
    "tart ip box --wait 180",
    `tart exec -i box sudo bash -c f="$(mktemp)" && cat > "$f" && bash "$f"; s=$?; rm -f "$f"; exit $s`,
    `tart exec box sudo sh -c ${PROBE}`,
    "tart exec box sudo docker exec dispand-runner dispand-runner pair --server https://dispand.example --root /var/lib/dispand-runner/work",
    expect.stringMatching(/^tart exec box sudo sh -c docker exec dispand-runner sh -c 'cat /),
    "tart exec -i box sudo docker exec -i dispand-runner dispand-runner model-key anthropic",
    "tart exec box sudo docker restart dispand-runner",
    "tart exec box sudo docker inspect -f {{.State.StartedAt}} dispand-runner",
    'tart exec box sudo sh -c docker logs --since "$1" dispand-runner 2>&1 sh 2026-12-22T10:00:00Z',
  ]);
  expect(started).toEqual([["tart", "run", "box", "--no-graphics"]]);
  expect(opened).toEqual([LINK]);
  expect(runs.find((r) => r.args.includes("model-key"))?.input).toBe("sk-SENTINEL\n");
  // The cloud-init.sh it was released with, on stdin.
  expect(runs.find((r) => r.args.includes("bash"))?.input).toBe(CLOUD_INIT);
  expect(JSON.stringify(runs.map((r) => r.args))).not.toContain("SENTINEL");
});

test("Multipass, installed with Homebrew when missing, and no key for now", async () => {
  const { io, runs } = fake(["2", "", "none"], ["tart", "brew"]);
  await addRunner(io, { server: "https://dispand.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT });
  expect(runs.map((r) => [r.file, ...r.args].slice(0, 4).join(" "))).toEqual([
    "brew install --cask multipass",
    "multipass list",
    "multipass launch 24.04 --name",
    ...Array(7).fill("multipass exec box --"),
  ]);
  expect(runs.some((r) => r.args.includes("model-key"))).toBe(false);
});

test("just after its install, it waits for Multipass's daemon before making the VM", async () => {
  let starting = 2;
  const { io, runs } = fake(["2", "", "none"], ["tart", "brew"], (args) => args[0] === "list" && starting-- > 0);
  await addRunner(io, { server: "https://dispand.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT });
  expect(runs.slice(0, 5).map((r) => [r.file, ...r.args].slice(0, 3).join(" "))).toEqual([
    "brew install --cask",
    "multipass list",
    "multipass list",
    "multipass list",
    "multipass launch 24.04",
  ]);
});

test("the prebuilt Tart image when this release has one, Tart's Ubuntu image when it can't be had", async () => {
  const prebuilt = "ghcr.io/polystartup/dispand-runner-vm@sha256:abc";
  const clones = async (failing: boolean) => {
    const { io, runs, said } = fake(["", "none"], undefined, (args) => failing && args.includes(prebuilt));
    await addRunner(io, { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT, prebuilt });
    return { clones: runs.filter((r) => r.args[0] === "clone").map((r) => r.args[1]), said };
  };
  expect((await clones(false)).clones).toEqual([prebuilt]);
  const fallback = await clones(true);
  expect(fallback.clones).toEqual([prebuilt, TART_IMAGE]);
  expect(fallback.said.join("\n")).toContain("installing on Ubuntu instead");
  // Multipass never takes it.
  const { io, runs } = fake(["2", "none"]);
  await addRunner(io, { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT, prebuilt });
  expect(JSON.stringify(runs)).not.toContain(prebuilt);
});

test("the image Dispand names: the person sees both and opts in; the same one isn't asked about", async () => {
  const named = "ghcr.io/polystartup/dispand-runner:sha-abcdef1";
  const install = async (answers: string[], printed: string[], failing?: (args: string[]) => boolean) => {
    const { io, runs, said } = fake(answers, undefined, failing);
    const run = io.run;
    io.run = async (file, args, options = {}) => {
      if (!args.some((a) => a.includes("docker inspect"))) return run(file, args, options);
      printed.forEach((line) => options.onLine?.(line));
      return 0;
    };
    const asked: string[] = [];
    const ask = io.ask;
    io.ask = async (q) => (asked.push(q), ask(q));
    await addRunner(io, { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT });
    return { moves: runs.filter((r) => r.args.includes("move")).map((r) => r.args.slice(-2).join(" from ")), asked, said };
  };
  const own = "ghcr.io/polystartup/dispand-runner:sha-1234567";
  const yes = await install(["", "y", "none"], [named, own]);
  expect(yes.asked[1]).toBe(`Dispand names the runner image built from its own commit, ${named}; this runner runs ${own}. Move it there? [y/N] `);
  // Its image before, to go back to if the move fails.
  expect(yes.moves).toEqual([`${named} from ${own}`]);
  // A failed move still ends with the self-test, never a runner left unchecked.
  const failed = await install(["", "y", "none"], [named, own], (args) => args.includes("move"));
  expect(failed.said).toContain("The runner wasn't moved.");
  expect(failed.said.at(-1)).toMatch(/passed its sandbox self-test on gVisor/);
  // Only a yes moves it: Enter keeps the image this installer brought.
  expect((await install(["", "", "none"], [named, own])).moves).toEqual([]);
  const same = await install(["", "none"], [named, named]);
  expect(same.moves).toEqual([]);
  expect(same.asked).toHaveLength(2);
  // A runner that kept no image (one from elsewhere): nothing to ask.
  expect((await install(["", "none"], ["", named])).asked).toHaveLength(2);
});

test("on this Linux machine, no move: the container may be one found here, with its own options", async () => {
  const { io, runs } = fake(["1", "y", "none"], ["docker", "runsc"], (args) => args.includes("container"), { files: UBUNTU });
  const asked: string[] = [];
  const ask = io.ask;
  io.ask = async (q) => (asked.push(q), ask(q));
  await addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT, root: true });
  expect(JSON.stringify(runs)).not.toContain("dispand-runner/image");
  expect(asked.some((q) => q.includes("Move it there"))).toBe(false);
});

test("a missing tool without Homebrew, a declined install or a failed step stops with what to do", async () => {
  const bare = fake([""], []);
  await expect(addRunner(bare.io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "Nothing was changed: fix the problem above, then run this again.",
  );
  expect(bare.said.join("\n")).toMatch(/problem {2}Multipass isn't installed\.\n +Install it: https:\/\/canonical\.com\/multipass/);
  expect(bare.runs).toEqual([]);
  await expect(
    addRunner(fake(["n"], ["brew"]).io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT }),
  ).rejects.toBeInstanceOf(Stop);
  const failing = fake([]);
  // Multipass answers; everything else fails.
  failing.io.run = async (_file, args) => (args[0] === "list" ? 0 : 1);
  await expect(addRunner(failing.io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "Making the VM failed",
  );
  await expect(addRunner(fake([]).io, { server: "https://d", name: "b", platform: "freebsd", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /deploy\/runner/,
  );
});

test("an existing VM of that name stops before anything is made, with how to remove it", async () => {
  const { io, runs } = fake([]);
  io.run = async (file, args) => (runs.push({ file, args }), 0);
  const { said } = { said: [] as string[] };
  io.say = (text) => void said.push(text);
  await expect(addRunner(io, { server: "https://d", name: "box", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "Nothing was changed",
  );
  expect(said.join("\n")).toContain("A VM named box already exists.");
  expect(said.join("\n").replace(/\s+/g, " ")).toContain("Remove it (multipass delete --purge box), or choose another name with --name.");
  expect(runs).toHaveLength(1);
});

test("a key step that fails after the approval says the runner is paired, and how to finish on that VM", async () => {
  const { io } = fake(["", "openai", "sk-SENTINEL"], undefined, (args) => args.includes("model-key"));
  const stopped = addRunner(io, { server: "https://dispand.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT });
  await expect(stopped).rejects.toBeInstanceOf(Stop);
  await expect(stopped).rejects.toThrow(
    [
      "Setting the key failed (tart exec).",
      "The runner box is paired. To finish, set its key and restart it:",
      `  (printf 'Key: '; read -rs KEY; echo; printf '%s\\n' "$KEY" | tart exec -i box sudo docker exec -i dispand-runner dispand-runner model-key openai)`,
      "  tart exec box sudo docker restart dispand-runner",
    ].join("\n"),
  );
});

test("this Linux machine: it says what changes, asks, then installs with sudo, pairs, and the self-test on gVisor decides", async () => {
  const daemon = { "/etc/docker/daemon.json": '{"log-driver":"local"}' };
  const { io, runs, said } = fake(["1", "y", "anthropic", "sk-SENTINEL"], ["docker"], (args) => args.includes("inspect") && args.includes("container"), {
    files: { ...UBUNTU, ...daemon },
  });
  await addRunner(io, { server: "https://dispand.example", name: "dispand-runner", platform: "linux", arch: "arm64", cloudInit: CLOUD_INIT });
  expect(said.join("\n")).toContain("add gVisor's runtime to /etc/docker/daemon.json, keeping all its settings (a copy is saved next to it first)");
  expect(said.join("\n")).toContain("Docker doesn't restart, and running containers keep running");
  expect(said.join("\n")).not.toContain("install Docker");
  expect(runs.map((r) => [r.file, ...r.args].join(" ")).slice(0, 7)).toEqual([
    "sudo -v",
    "sudo docker info",
    "sudo docker container inspect -f {{.State.Running}} dispand-runner",
    "sudo docker volume inspect dispand-runner",
    `sudo bash -c f="$(mktemp)" && cat > "$f" && bash "$f"; s=$?; rm -f "$f"; exit $s`,
    `sudo sh -c ${PROBE}`,
    "sudo docker exec dispand-runner dispand-runner pair --server https://dispand.example --root /var/lib/dispand-runner/work",
  ]);
  // The password goes to sudo on the terminal: nothing is ever written to its stdin but the script and the key.
  expect(runs.filter((r) => r.input !== undefined).map((r) => r.input)).toEqual([CLOUD_INIT, "sk-SENTINEL\n"]);
  expect(JSON.stringify(runs.map((r) => r.args))).not.toContain("SENTINEL");
  expect(said.at(-1)).toMatch(/passed its sandbox self-test on gVisor/);
});

test("this Linux machine as root runs without sudo", async () => {
  const { io, runs } = fake(["1", "yes", "none"], ["docker", "runsc"], (args) => args.includes("container"), { files: UBUNTU });
  await addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT, root: true });
  expect(runs.some((r) => r.file === "sudo")).toBe(false);
  expect(runs[1]).toEqual({ file: "docker", args: ["container", "inspect", "-f", "{{.State.Running}}", "dispand-runner"] });
});

test("a refusal, an untested system, a broken daemon.json or a paired runner change nothing", async () => {
  const options = { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT };
  const refused = fake(["1", ""], ["docker"], () => false, { files: UBUNTU });
  await expect(addRunner(refused.io, options)).rejects.toThrow("Nothing was changed.");
  expect(refused.runs).toEqual([]);

  const fedora = fake(["1"], [], () => false, { files: { "/etc/os-release": 'NAME="Fedora Linux"\nID=fedora\nVERSION_ID=39\nPRETTY_NAME="Fedora Linux 39"' } });
  await expect(addRunner(fedora.io, options)).rejects.toThrow("Nothing was changed");
  expect(fedora.said.join(" ").replace(/\s+/g, " ")).toMatch(
    /problem Fedora Linux 39: this runs on .*Choose a Multipass VM, or set the runner up by hand: https:\/\/github\.com\/\S*#other-systems/,
  );
  expect(fedora.runs).toEqual([]);

  const broken = fake(["1"], ["docker"], () => false, { files: { ...UBUNTU, "/etc/docker/daemon.json": "{" } });
  await expect(addRunner(broken.io, options)).rejects.toThrow("Nothing was changed");
  expect(broken.said.join("\n")).toContain("isn't valid JSON");
  expect(broken.runs).toEqual([]);

  // The container exists and its config.json too: paired, so it is left as it is.
  const paired = fake(["1", "y"], ["docker"], () => false, { files: UBUNTU });
  await expect(addRunner(paired.io, options)).rejects.toThrow(/already installed and paired on this machine.*nothing was changed/);
  expect(paired.runs.map((r) => r.args[0])).toEqual(["-v", "docker", "docker", "docker"]);

  // A stopped one can't say whether it is paired: left as it is too.
  const stopped = fake(["1", "y"], ["docker"], () => false, { files: UBUNTU, stopped: true });
  await expect(addRunner(stopped.io, options)).rejects.toThrow(/container is on this machine, stopped: nothing was changed/);
  expect(stopped.runs).toHaveLength(3);
});

test("a runner waiting to be paired is kept: the install runs again (changing nothing) and pairs it", async () => {
  const { io, runs, said } = fake(["1", "y", "none"], ["docker", "runsc"], (args) => args.includes("exec") && args.includes("sh") && !args.includes("pair"), {
    files: UBUNTU,
  });
  await addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT });
  expect(said).toContain("A runner waiting to be paired is already on this machine: it is kept, and paired.");
  expect(runs.some((r) => r.args.includes("rm"))).toBe(false);
  expect(runs.some((r) => r.args.includes("pair"))).toBe(true);
});

test("where gVisor can't run, nothing is paired and a Multipass VM is offered instead", async () => {
  const { io, runs, said } = fake(
    ["1", "y", "", "none"],
    ["docker", "multipass"],
    (args) => args.includes("container") || (args[0] === "sh" && args[2] === PROBE),
    { files: UBUNTU },
  );
  await addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT });
  expect(said.join("\n")).toContain("gVisor can't run here");
  const probe = runs.findIndex((r) => r.args.includes(PROBE));
  expect(runs.slice(0, probe + 1).some((r) => r.args.includes("pair"))).toBe(false);
  expect(runs.find((r) => r.args.includes("pair"))?.file).toBe("multipass");
});

test("on this machine, a stopped Docker stops it before anything changes", async () => {
  const { io, runs } = fake(["1", "y"], ["docker", "runsc"], (args) => args.includes("info"), { files: UBUNTU });
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /Docker is installed here but isn't running: start it \(sudo systemctl start docker\)/,
  );
  expect(runs.map((r) => [r.file, ...r.args].join(" "))).toEqual(["sudo -v", "sudo docker info"]);
});

test("on this machine, the volume of a removed runner stops it before anything changes", async () => {
  const { io, runs } = fake(["1", "y"], ["docker", "runsc"], (args) => args.includes("container"), { files: UBUNTU });
  const run = io.run;
  io.run = (file, args, options) => (args.includes("volume") ? Promise.resolve(0) : run(file, args, options));
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /The volume dispand-runner, from an earlier runner, .*sudo docker volume rm dispand-runner/,
  );
  expect(runs.some((r) => r.args.includes("bash"))).toBe(false);
});

test("a self-test that never reports stops the runner too", async () => {
  const { io, runs } = fake(["1", "y", "none"], ["docker", "runsc"], (args) => args.includes("container"), { files: UBUNTU, selfTest: "" });
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /didn't report within 10 minutes.*\n.*paired but stopped/,
  );
  expect(runs.slice(-2).map((r) => r.args.slice(0, 2).join(" "))).toEqual(["docker update", "docker stop"]);
});

test("a runner that can't be stopped after a failed self-test says so, with the commands", async () => {
  const { io, runs } = fake(["1", "y", "none"], ["docker", "runsc"], (args) => args.includes("container") || args.includes("update"), {
    files: UBUNTU,
    selfTest: "runc",
  });
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /may still run, as stopping it for good failed: stop it now \(.*docker update --restart no dispand-runner; .*docker stop dispand-runner\)/,
  );
  expect(runs.slice(-2).map((r) => r.args.slice(0, 2).join(" "))).toEqual(["docker update", "docker stop"]);
});

test("a self-test that passes only on runc stops the runner and says so", async () => {
  const { io, runs } = fake(["1", "y", "none"], ["docker", "runsc"], (args) => args.includes("container"), { files: UBUNTU, selfTest: "runc" });
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /sandbox self-test passed on runc\. gVisor can't run here.*\n.*paired but stopped: delete it in Dispand, and choose a Multipass VM/,
  );
  expect(runs.slice(-2).map((r) => r.args.slice(0, 2).join(" "))).toEqual(["docker update", "docker stop"]);
});

const flat = (said: string[]) => said.join(" ").replace(/\s+/g, " ");

test("all the runner's checks run before anything changes, every problem and warning said together, in order", async () => {
  const unreachable = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  const { io, runs, said } = fake(["2"], [], () => false, { server: async () => Promise.reject(unreachable), free: 10 * 1024 ** 3 });
  const options = { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT, memory: 8 * 1024 ** 3, cpus: 2 };
  await expect(addRunner(io, options)).rejects.toThrow("Nothing was changed: fix the 2 problems above, then run this again.");
  expect(runs).toEqual([]);
  const list = said.slice(said.indexOf("Checking what the runner needs:"));
  expect(list.map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "problem", "problem", "warning", "warning", "warning"]);
  const text = flat(list);
  expect(text).toContain("Nothing answers at https://d.example (no such name).");
  expect(text).toContain("Multipass isn't installed. Install it: https://canonical.com/multipass/install");
  expect(text).toContain("8 GiB of memory: the VM takes 8 GiB, which leaves less than 4 GiB to this Mac.");
  expect(text).toContain("2 CPUs: the VM is given 4.");
  expect(text).toContain("10 GiB free on disk: the VM's disk grows up to 40 GiB as agents work.");
});

test("a runner on a roomy machine: the list is all ok, a tool it can install says so, and it goes on without asking more", async () => {
  const { io, said, runs } = fake(["", "", "none"], ["brew"], () => false, {});
  await addRunner(io, { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT, memory: 32 * 1024 ** 3, cpus: 10 });
  const list = said.slice(said.indexOf("Checking what the runner needs:"), said.indexOf("Checking what the runner needs:") + 7);
  expect(list.map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "ok", "install", "ok", "ok", "ok"]);
  expect(flat(list)).toContain("Tart isn't installed: you'll be asked to install it (brew install cirruslabs/cli/tart).");
  expect(runs[0]).toEqual({ file: "brew", args: ["install", "cirruslabs/cli/tart"] });
});

test("an address that answers but isn't a Dispand is a problem", async () => {
  const { io, said } = fake(["1"], ["tart"], () => false, { server: async () => ({ status: 200, body: "<html>" }) });
  await expect(
    addRunner(io, { server: "https://d.example", name: "box", platform: "darwin", arch: "arm64", cloudInit: CLOUD_INIT, memory: 32 * 1024 ** 3, cpus: 8 }),
  ).rejects.toThrow("fix the problem above");
  expect(flat(said)).toContain("problem https://d.example answers, but isn't a Dispand server (HTTP 200).");
});

test("on this Linux machine: the system, Docker and gVisor to install, an earlier runner service, all in the list", async () => {
  // As `linux.ts` builds it, so the test runs on Windows too.
  const service = join(homedir(), ".config/systemd/user/dispand-runner.service");
  const { io, said, runs } = fake(["1"], [], () => false, {
    files: { "/etc/os-release": 'PRETTY_NAME="Arch Linux"\nID=arch\n', [service]: "[Unit]" },
  });
  await expect(addRunner(io, { server: "https://d.example", name: "box", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "fix the 2 problems above",
  );
  expect(runs).toEqual([]);
  const list = said.slice(said.indexOf("Checking what the runner needs:"));
  expect(list.map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "ok", "problem", "problem", "install", "install"]);
  expect(flat(list)).toContain("Docker isn't installed: you'll be asked to install it, from Docker's repository.");
});

test("a Multipass fallback that can't go on says that Docker and gVisor stay on this machine", async () => {
  // No snap here: Multipass can't be installed, after the host install already ran.
  const { io, said } = fake(["1", "y", ""], ["docker"], (args) => args.includes("container") || (args[0] === "sh" && args[2] === PROBE), { files: UBUNTU });
  await expect(addRunner(io, { server: "https://d.example", name: "dispand-runner", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "Docker and gVisor stay on this machine, and nothing else was changed: fix the problem above, then run this again.",
  );
  expect(flat(said)).toContain("problem Multipass isn't installed.");
});

test("Windows: Multipass, installed with winget when missing; a new terminal is needed when it isn't on PATH yet", async () => {
  const fresh = fake([""], ["winget"]);
  const options = { server: "https://d.example", name: "box", platform: "win32", arch: "x64", cloudInit: CLOUD_INIT };
  await expect(addRunner(fresh.io, options)).rejects.toThrow("Multipass is installed: open a new terminal, then run this again.");
  expect(fresh.runs.map((r) => [r.file, ...r.args].join(" ")).slice(1)).toEqual([
    "winget install --exact --id Canonical.Multipass --source winget --accept-package-agreements --accept-source-agreements",
  ]);

  const { io, runs } = fake(["none"], ["multipass"]);
  await addRunner(io, options);
  expect(runs.map((r) => [r.file, ...r.args].slice(0, 4).join(" "))).toEqual([
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -Command",
    "multipass info box",
    "multipass list",
    "multipass launch 24.04 --name",
    ...Array(7).fill("multipass exec box --"),
  ]);
});

test("Windows: a Multipass that never answers (no virtualization) stops with how to check it, each try with a time limit", async () => {
  const { io, runs } = fake([], ["multipass"]);
  const limits: (number | undefined)[] = [];
  // As the real run does to a client left waiting: killed at its limit, so it fails, 10 s later.
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  io.run = async (file, args, options = {}) => (runs.push({ file, args }), file === "multipass" && limits.push(options.timeout), (now += 15_000), 1);
  await expect(addRunner(io, { server: "https://d.example", name: "box", platform: "win32", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /virtualization seems off or unavailable on this PC\.\nTo check: open Task Manager, Performance, CPU/,
  );
  // A try every 15 s (its 10 s, then 5 s apart) until 2 minutes have passed.
  expect(runs.map((r) => [r.file, ...r.args].join(" ")).slice(2)).toEqual(Array(8).fill("multipass list"));
  // `multipass info` first, which would wait on the daemon too.
  expect(limits).toEqual(Array(9).fill(10_000));
  vi.restoreAllMocks();
});

test("Windows: a key step that fails after the approval says how to finish in the VM's own shell", async () => {
  const { io } = fake(["openai", "sk-SENTINEL"], ["multipass"], (args) => args.includes("model-key"));
  await expect(addRunner(io, { server: "https://d.example", name: "box", platform: "win32", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    [
      "Setting the key failed (multipass exec).",
      "The runner box is paired. To finish, set its key and restart it:",
      "  multipass shell box",
      "  then, in the VM:",
      `  (printf 'Key: '; read -rs KEY; echo; printf '%s\\n' "$KEY" | sudo docker exec -i dispand-runner dispand-runner model-key openai)`,
      "  exit",
      "  multipass exec box -- sudo docker restart dispand-runner",
    ].join("\n"),
  );
});

test("Windows: the edition and virtualization are in the list; Windows Home without VirtualBox and virtualization off are problems", async () => {
  const options = { server: "https://d.example", name: "box", platform: "win32", arch: "x64", cloudInit: CLOUD_INIT, memory: 16 * 1024 ** 3, cpus: 8 };
  const home = fake([], ["multipass"], () => false, { windows: ["Core", "Microsoft Windows 11 Home", "False", "False"] });
  await expect(addRunner(home.io, options)).rejects.toThrow("Nothing was changed: fix the 2 problems above, then run this again.");
  expect(home.runs.map((r) => r.file)).toEqual(["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "multipass"]);
  const list = home.said.slice(home.said.indexOf("Checking what the runner needs:"));
  expect(list.map((line) => line.trim().split(/\s+/)[0])).toEqual(["Checking", "ok", "ok", "problem", "problem", "ok", "ok", "ok", "ok"]);
  const text = flat(list);
  expect(text).toContain(
    "Microsoft Windows 11 Home: Windows Home has no Hyper-V, so Multipass needs VirtualBox to make the VM. Install it (winget install Oracle.VirtualBox)",
  );
  expect(text).toContain("Virtualization is off on this PC, so it can't run the VM.");
  expect(text).toContain("16 GiB of memory: the VM takes 8 GiB");

  // Hyper-V running hides the firmware's flag; PowerShell that can't answer is a warning only.
  const pro = fake(["none"], ["multipass"], () => false, { windows: ["Professional", "Microsoft Windows 11 Pro", "True", "False"] });
  await addRunner(pro.io, options);
  expect(flat(pro.said)).toContain("ok Microsoft Windows 11 Pro: Multipass makes the VM with Hyper-V ok Virtualization is on");
  const unread = fake(["none"], ["multipass"], () => false, { windows: [] });
  await addRunner(unread.io, options);
  expect(flat(unread.said)).toContain("warning This PC's Windows edition and virtualization couldn't be read");
});
