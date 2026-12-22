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

const isPair = (args: string[]) => args.includes("pair");

/** Records what the flow runs and asks; `answers` in order; no VM exists yet, every other command succeeds, `pair` prints the link and the self-test passes on `selfTest`. */
function fake(
  answers: string[],
  installed = ["tart", "multipass", "brew"],
  failing = (_args: string[]) => false,
  { files = {}, selfTest = "runsc", stopped = false }: { files?: Record<string, string>; selfTest?: string; stopped?: boolean } = {},
) {
  const runs: { file: string; args: string[]; input?: string }[] = [];
  const opened: string[] = [];
  const said: string[] = [];
  const started: string[][] = [];
  const io: Io = {
    run: async (file, args, options = {}) => {
      runs.push({ file, args, ...(options.input === undefined ? {} : { input: options.input }) });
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
  };
  return { io, runs, opened, said, started };
}

test("Tart on Apple silicon, Multipass on Intel Macs, this machine or Multipass on Linux, nothing elsewhere yet", () => {
  expect(toolsFor("darwin", "arm64")).toEqual(["tart", "multipass"]);
  expect(toolsFor("darwin", "x64")).toEqual(["multipass"]);
  expect(toolsFor("linux", "x64")).toEqual(["host", "multipass"]);
  expect(toolsFor("win32", "x64")).toEqual([]);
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
    "multipass info box",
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
    "multipass info box",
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
  await expect(addRunner(fake([""], []).io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /canonical\.com\/multipass/,
  );
  await expect(
    addRunner(fake(["n"], ["brew"]).io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT }),
  ).rejects.toBeInstanceOf(Stop);
  const failing = fake([]);
  failing.io.run = async () => 1;
  await expect(addRunner(failing.io, { server: "https://d", name: "b", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "Making the VM failed",
  );
  await expect(addRunner(fake([]).io, { server: "https://d", name: "b", platform: "win32", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    /deploy\/runner/,
  );
});

test("an existing VM of that name stops before anything is made, with how to remove it", async () => {
  const { io, runs } = fake([]);
  io.run = async (file, args) => (runs.push({ file, args }), 0);
  await expect(addRunner(io, { server: "https://d", name: "box", platform: "darwin", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
    "A VM named box already exists. Remove it (multipass delete --purge box) or choose another name with --name.",
  );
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
  await expect(addRunner(fedora.io, options)).rejects.toThrow(
    /not on Fedora Linux 39\. Choose a Multipass VM, or set the runner up by hand: https:\/\/github\.com\/.*#other-systems/,
  );
  expect(fedora.runs).toEqual([]);

  const broken = fake(["1"], ["docker"], () => false, { files: { ...UBUNTU, "/etc/docker/daemon.json": "{" } });
  await expect(addRunner(broken.io, options)).rejects.toThrow(/isn't valid JSON/);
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
