import { expect, test } from "vitest";
import type { Io } from "./io.ts";
import { Stop } from "./stop.ts";
import { addRunner, TART_IMAGE, toolsFor } from "./runner.ts";

const LINK = "https://dispand.example/pair?code=ABCD-EFGH";
const CLOUD_INIT = "#!/usr/bin/env bash\necho cloud-init\n";

/** Records what the flow runs and asks; `answers` in order; no VM exists yet, every other command succeeds, and `pair` prints the link. */
function fake(answers: string[], installed = ["tart", "multipass", "brew"], failing = (_args: string[]) => false) {
  const runs: { file: string; args: string[]; input?: string }[] = [];
  const opened: string[] = [];
  const said: string[] = [];
  const started: string[][] = [];
  const io: Io = {
    run: async (file, args, options = {}) => {
      runs.push({ file, args, ...(options.input === undefined ? {} : { input: options.input }) });
      if (args.includes("pair")) {
        // The server's printed link may name any host: the one opened is built from --server.
        options.onLine?.("To pair this runner, open https://elsewhere.example/pair?code=ABCD-EFGH");
        options.onLine?.("and approve it. https://elsewhere.example/pair?code=ABCD-EFGH");
      }
      return args[0] === "get" || args[0] === "info" || failing(args) ? 1 : 0;
    },
    start: (file, args) => started.push([file, ...args]),
    has: async (file) => installed.includes(file),
    ask: async () => answers.shift() ?? "",
    askHidden: async () => answers.shift() ?? "",
    open: async (url) => (opened.push(url), true),
    say: (text) => void said.push(text),
  };
  return { io, runs, opened, said, started };
}

test("Tart on Apple silicon, Multipass on Intel Macs, nothing elsewhere yet", () => {
  expect(toolsFor("darwin", "arm64")).toEqual(["tart", "multipass"]);
  expect(toolsFor("darwin", "x64")).toEqual(["multipass"]);
  expect(toolsFor("linux", "x64")).toEqual([]);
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
    "tart exec box sudo docker exec dispand-runner dispand-runner pair --server https://dispand.example --root /var/lib/dispand-runner/work",
    "tart exec -i box sudo docker exec -i dispand-runner dispand-runner model-key anthropic",
    "tart exec box sudo docker restart dispand-runner",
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
    "multipass info box",
    "multipass launch 24.04 --name",
    "multipass exec box --",
    "multipass exec box --",
    "multipass exec box --",
  ]);
  expect(runs.some((r) => r.args.includes("model-key"))).toBe(false);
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
  await expect(addRunner(fake([]).io, { server: "https://d", name: "b", platform: "linux", arch: "x64", cloudInit: CLOUD_INIT })).rejects.toThrow(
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
