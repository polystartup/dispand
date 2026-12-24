import { expect, test } from "vitest";
import { command, format, preflight, wrap, type Result } from "./check.ts";
import { nodeCheck, updateNode } from "./node.ts";
import { Stop } from "./stop.ts";

test("lines wrap at spaces under their label, a long word whole, within the width", () => {
  expect(wrap("a bb ccc", 4)).toEqual(["a bb", "ccc"]);
  expect(wrap("see https://example.com/a/very/long/path now", 10)).toEqual(["see", "https://example.com/a/very/long/path", "now"]);
  const text = format({ status: "problem", found: "Port 3000 is taken by another program.", fix: "Choose another with --port, for example --port 3080." }, 40);
  expect(text).toBe(
    ["  problem  Port 3000 is taken by another", "           program.", "           Choose another with --port,", "           for example --port 3080."].join(
      "\n",
    ),
  );
  for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(40);
  // A command moves to the next line whole, printed with plain spaces.
  expect(format({ status: "install", found: `Multipass isn't installed: you'll be asked to install it (${command("sudo snap install multipass")}).` })).toBe(
    "  install  Multipass isn't installed: you'll be asked to install it\n           (sudo snap install multipass).",
  );
  // Plain unless painted: the label is the word itself.
  expect(format({ status: "ok", found: "Node.js 26.1.0" })).toBe("  ok       Node.js 26.1.0");
  expect(format({ status: "warning", found: "x" }, 80, (status, label) => `<${status}>${label}</>`)).toBe("  <warning>warning</>  x");
});

test("every check runs and is said in order; problems stop after the last with their count, warnings and installs don't", async () => {
  const said: string[] = [];
  const order: string[] = [];
  const check = (result: Result | undefined, name: string) => async () => (order.push(name), result);
  const run = preflight({ say: (text) => void said.push(text) }, "Checking:", [
    check({ status: "problem", found: "one" }, "a"),
    check(undefined, "b"),
    async () => (
      order.push("c"),
      [
        { status: "warning", found: "two" },
        { status: "install", found: "three" },
      ]
    ),
    check({ status: "problem", found: "four" }, "d"),
  ]);
  await expect(run).rejects.toEqual(new Stop("Nothing was changed: fix the 2 problems above, then run this again."));
  expect(order).toEqual(["a", "b", "c", "d"]);
  expect(said).toEqual(["Checking:", "  problem  one", "  warning  two", "  install  three", "  problem  four"]);

  const unknown: string[] = [];
  const long = "long enough to wrap at forty columns, not at eighty";
  await preflight({ say: (text) => void unknown.push(text), width: 0 }, "Checking:", [check({ status: "ok", found: long }, "g")]);
  expect(unknown[1]).toBe(`  ok       ${long}`);

  const calm: string[] = [];
  await preflight({ say: (text) => void calm.push(text) }, "Checking:", [
    check({ status: "ok", found: "fine" }, "e"),
    check({ status: "warning", found: "tight" }, "f"),
  ]);
  expect(calm).toEqual(["Checking:", "  ok       fine", "  warning  tight"]);
});

test("the Node.js check: 26 and later pass; older ones say how to update, with this shell's version manager", () => {
  expect(nodeCheck("26.0.0", "linux", {})).toEqual({ status: "ok", found: "Node.js 26.0.0" });
  expect(nodeCheck("27.1.0", "linux", {}).status).toBe("ok");
  expect(nodeCheck("20.11.1", "darwin", { NVM_DIR: "/x" })).toEqual({
    status: "problem",
    found: "Node.js 20.11.1: Dispand needs Node.js 26 or later.",
    fix: "Update Node.js: nvm\u00a0install\u00a026",
  });
  expect(updateNode("linux", { FNM_DIR: "/x" })).toBe("fnm use --install-if-missing 26");
  expect(updateNode("linux", { VOLTA_HOME: "/x" })).toBe("volta install node@26");
  expect(updateNode("linux", { MISE_SHELL: "zsh" })).toBe("mise use -g node@26");
  expect(updateNode("win32", { NVM_HOME: "C:\\nvm" })).toBe("nvm install lts; nvm use lts");
  expect(updateNode("win32", {})).toBe("winget install OpenJS.NodeJS");
  expect(updateNode("darwin", {})).toMatch(/^brew install node/);
  expect(updateNode("linux", {})).toBe("https://nodejs.org/en/download");
});
