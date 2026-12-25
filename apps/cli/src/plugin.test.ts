import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { pluginCheckBundle } from "../plugin-check-bundle.ts";
import type { Io } from "./io.ts";
import { check, create } from "./plugin/check.ts";
import { run } from "./plugin.ts";

const example = fileURLToPath(new URL("../../../examples/law-firm", import.meta.url));

/** Skills within their own limits, over a package's together. */
const large = Object.fromEntries(
  ["one", "two"].flatMap((name) => [
    [`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Does ${name}.\n---\n`],
    ...[0, 1, 2].map((i) => [`skills/${name}/${i}.txt`, "x".repeat(1.5 * 1024 * 1024)]),
  ]),
) as Record<string, string>;
const TOO_LARGE = "  skills: Too large all together. A skill package holds at most 8 MiB.";
const SMALLER = "The skills can't be installed together. Make them smaller or remove some, and run the check again.";

/** A copy of the example, as `<temporary folder>/law-firm`, with `files` written over it. */
function copy(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "plugin-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "law-firm");
  cpSync(example, dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

afterEach(() => {
  process.exitCode = undefined;
});

test("the example: what Set up would make, by kind, and everything imported", async () => {
  expect(await check(example)).toEqual({
    ok: true,
    text: `law-firm: Set up would make
  3 tables: Clients, Matters, Research
  3 agents: Drafting, Intake and research, Matter upkeep
  3 triggers: Matter changed, New client email, Research recorded
  1 skill: legal-research
  1 MCP server: case-law
Everything would be imported.`,
  });
});

test("mistakes: each file with the server's words, and how many files they are in", async () => {
  const table = JSON.parse(readFileSync(join(example, "com.dispand/primitives/research.json"), "utf8")) as { fields: object[] };
  const broken = JSON.stringify({ ...table, fields: [...table.fields, { name: "Topic", type: "text", choices: [{ id: "a", label: "A" }] }] });
  expect(await check(copy({ "com.dispand/primitives/research.json": broken }))).toEqual({
    ok: false,
    text: `law-firm: Set up would make
  2 tables: Clients, Matters
  3 agents: Drafting, Intake and research, Matter upkeep
  2 triggers: Matter changed, New client email
  1 skill: legal-research
  1 MCP server: case-law
Not imported:
  com.dispand/primitives/research.json: Its field “Topic”: only a single select has choices
  com.dispand/triggers/research-recorded.json: Its table “Research” is a definition of the plugin that wasn't read
2 files wouldn't be imported. Fix them and run the check again.`,
  });
});

test("two problems in one file are one file", async () => {
  const manifest = JSON.parse(readFileSync(join(example, "plugin.json"), "utf8")) as object;
  const { ok, text } = await check(copy({ "plugin.json": JSON.stringify({ ...manifest, colour: "red", size: 3 }) }));
  expect(ok).toBe(false);
  expect(text.split("\n").slice(-4)).toEqual([
    "Not imported:",
    "  plugin.json: colour: Not a field of plugin.json: ignored",
    "  plugin.json: size: Not a field of plugin.json: ignored",
    "1 file wouldn't be imported. Fix it and run the check again.",
  ]);
});

test("past the server's list, the rest is counted", async () => {
  const manifest = JSON.parse(readFileSync(join(example, "plugin.json"), "utf8")) as object;
  const extra = Object.fromEntries(Array.from({ length: 203 }, (_, i) => [`x${i}`, 1]));
  const { text } = await check(copy({ "plugin.json": JSON.stringify({ ...manifest, ...extra }) }));
  expect(text.split("\n").slice(-2)).toEqual(["  and 3 more problems, not listed", "At least 1 file wouldn't be imported. Fix it and run the check again."]);
});

test("past the server's list, the files in it are the least there are", async () => {
  const files = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`com.dispand/triggers/${i}.txt`, "x"]));
  const { ok, text } = await check(copy(files(250)));
  expect(ok).toBe(false);
  expect(text.split("\n").slice(-2)).toEqual([
    "  and 50 more problems, not listed",
    "At least 200 files wouldn't be imported. Fix them and run the check again.",
  ]);
  expect((await check(copy(files(201)))).text).toContain("\n  and 1 more problem, not listed\n");
});

test("what isn't listed is said last, after refused triggers and the skills", async () => {
  const files = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`com.dispand/primitives/${i}.txt`, "x"]));
  const trigger = JSON.parse(readFileSync(join(example, "com.dispand/triggers/matter-changed.json"), "utf8")) as object;
  const { text } = await check(copy({ ...files, ...large, "com.dispand/triggers/matter-changed.json": JSON.stringify({ ...trigger, instructions: "" }) }));
  expect(text.split("\n").slice(-5)).toEqual([
    "  com.dispand/triggers/matter-changed.json: Say what the agent does when this trigger fires.",
    TOO_LARGE,
    "  and 50 more problems, not listed",
    "At least 201 files wouldn't be imported. Fix them and run the check again.",
    SMALLER,
  ]);
});

test("two lists cut short are one count", async () => {
  const mcp = JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { "case-law": { type: "stdio", command: "./run" } },
  });
  // Names a runner can't write, for the reader's list and the runner files' one.
  const files = Object.fromEntries(Array.from({ length: 210 }, (_, i) => [`skills/legal-research/a\\${i}`, "x"]));
  const { text } = await check(copy({ ...files, "mcp.json": mcp }));
  expect(text.split("\n").filter((line) => line.includes("more"))).toEqual(["  and 20 more problems, not listed"]);
});

test("skills too large together are no file, alone or with other problems", async () => {
  const { ok, text } = await check(copy(large));
  expect(ok).toBe(false);
  expect(text).not.toContain("legal-research");
  expect(text.split("\n").slice(-3)).toEqual(["Not imported:", TOO_LARGE, SMALLER]);
  const more = await check(copy({ ...large, "com.dispand/triggers/a.txt": "x" }));
  expect(more.text.split("\n").slice(-4)).toEqual([
    "  com.dispand/triggers/a.txt: Not a .json file",
    TOO_LARGE,
    "1 file wouldn't be imported. Fix it and run the check again.",
    SMALLER,
  ]);
});

test("a file named skills, in place of the folder, is counted", async () => {
  const dir = copy({});
  rmSync(join(dir, "skills"), { recursive: true });
  writeFileSync(join(dir, "skills"), "x");
  expect((await check(dir)).text).toContain("\n5 files wouldn't be imported. Fix them and run the check again.");
});

test("a manifest the server refuses, and a folder that isn't a plugin", async () => {
  expect(await check(copy({ "plugin.json": "{" }))).toEqual({ ok: false, text: "law-firm can't be installed: plugin.json isn't valid JSON." });
  expect(await check("./src")).toEqual({ ok: false, text: "./src has no plugin.json or .claude-plugin/plugin.json: it isn't a plugin folder." });
});

// Root reads everything, and Windows has no such modes.
test.skipIf(!process.getuid?.())("a folder that can't be read is named, whether it can't be listed or entered", async () => {
  const dir = copy({});
  const locked = join(dir, "skills/legal-research/notes");
  mkdirSync(locked);
  writeFileSync(join(locked, "a.txt"), "x");
  try {
    for (const mode of [0o000, 0o400]) {
      chmodSync(locked, mode);
      expect(await check(dir)).toEqual({ ok: false, text: "skills/legal-research/notes can't be read: check its permissions." });
    }
  } finally {
    chmodSync(locked, 0o700);
  }
});

test.skipIf(!process.getuid?.())("a file, the plugin or its manifest's folder that can't be read is named, and nothing false said of it", async () => {
  const mcp = JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { "case-law": { type: "stdio", command: "./run" } },
  });
  const dir = copy({ run: "x", "mcp.json": mcp, "skills/legal-research/a.txt": "x" });
  const claude = copy({});
  rmSync(join(claude, "plugin.json"));
  mkdirSync(join(claude, ".claude-plugin"));
  writeFileSync(join(claude, ".claude-plugin/plugin.json"), "{}");
  const cases: [root: string, path: string, named?: string][] = [
    [dir, "skills/legal-research/a.txt"],
    [dir, "run"],
    [dir, "plugin.json"],
    [dir, "mcp.json"],
    [dir, ".", "law-firm"],
    [claude, ".claude-plugin"],
    [claude, ".claude-plugin/plugin.json"],
  ];
  for (const [root, path, named = path] of cases) {
    const locked = join(root, path);
    const { mode } = statSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(await check(root)).toEqual({ ok: false, text: `${named} can't be read: check its permissions.` });
    } finally {
      chmodSync(locked, mode);
    }
  }
});

/** An empty current folder for the test. */
function emptyFolder(): void {
  const [before, dir] = [process.cwd(), mkdtempSync(join(tmpdir(), "plugin-new-"))];
  process.chdir(dir);
  onTestFinished(() => {
    process.chdir(before);
    rmSync(dir, { recursive: true, force: true });
  });
}

test("a new plugin is the example under its own name, and the check imports all of it", async () => {
  emptyFolder();
  expect(create("acme-intake", example)).toEqual({
    ok: true,
    text: `Made acme-intake/ from the law-firm example.
Next: edit it, then run npx dispand plugin check ./acme-intake
Guide: https://github.com/polystartup/dispand/blob/main/docs/user/tools/write-a-plugin.md`,
  });
  const ofExample = await check(example);
  expect(await check("./acme-intake")).toEqual({ ok: true, text: ofExample.text.replace("law-firm:", "acme-intake:") });
  const files = readdirSync(example, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  for (const { parentPath, name } of files) {
    const path = relative(example, join(parentPath, name));
    const text = readFileSync(join(example, path), "utf8");
    expect(readFileSync(join("acme-intake", path), "utf8"), path).toBe(path === "plugin.json" ? text.replace('"law-firm"', '"acme-intake"') : text);
  }
});

test("a new plugin never touches a file or folder of that name", () => {
  emptyFolder();
  mkdirSync("a-folder");
  writeFileSync("a-file", "mine");
  for (const name of ["a-folder", "a-file"]) {
    expect(create(name, example)).toEqual({ ok: false, text: `${name} already exists: choose another name or remove it.` });
  }
  expect(readdirSync("a-folder")).toEqual([]);
  expect(readFileSync("a-file", "utf8")).toBe("mine");
});

test("a new plugin's name follows the server's rule, or nothing is written", () => {
  emptyFolder();
  for (const name of ["acme-intake!", "Acme", "acme--intake", "acme..intake", "acme-", "../acme", ".", "a".repeat(65)]) {
    expect(create(name, example)).toEqual({
      ok: false,
      text: `${name} isn't a plugin name: use 1 to 64 lowercase letters, digits, dots and dashes, starting and ending with a letter or a digit, never two dots or two dashes in a row.`,
    });
  }
  expect(readdirSync(".")).toEqual([]);
});

test("anything but `check <folder>` or `new <name>` says how to use it, exit status 2", async () => {
  for (const args of [[], ["check"], ["check", "a", "b"], ["check", "--all"], ["new"], ["new", "a", "b"], ["list", "a"]]) {
    const said: string[] = [];
    process.exitCode = undefined;
    await run(args, { say: (text: string) => void said.push(text) } as Io);
    expect(said).toEqual(["Usage: npx dispand plugin check <folder> | plugin new <name>"]);
    expect(process.exitCode).toBe(2);
  }
});

test("the check's bundle holds no server, database or network client, and says what its source says", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "plugin-check-"));
  onTestFinished(() => rmSync(outdir, { recursive: true, force: true }));
  const outfile = join(outdir, "check.mjs");
  const { metafile } = await build({ ...pluginCheckBundle, outfile });
  // What the bundle holds: its build also reads the modules it drops.
  const { inputs, imports } = Object.values(metafile.outputs)[0]!;
  const packages = new Set(Object.keys(inputs).flatMap((input) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1] ?? []));
  expect([...packages].sort()).toEqual(["croner", "yaml", "zod"]);
  const imported = imports.map((i) => i.path.replace("node:", ""));
  expect(imported.filter((path) => /^(net|tls|dgram|dns|https?|http2|child_process|sqlite)(\/|$)/.test(path))).toEqual([]);

  const bundled = (await import(pathToFileURL(outfile).href)) as { check: typeof check };
  const agent = readFileSync(join(example, "com.dispand/agents/drafting.md"), "utf8");
  const folders = [
    example,
    copy({ "plugin.json": "{" }),
    copy({
      "com.dispand/primitives/research.json": JSON.stringify({ name: "Research", fields: [{ name: "Topic", type: "nope" }] }),
      "com.dispand/triggers/matter-changed.json": JSON.stringify({ name: 1 }),
      "com.dispand/agents/drafting.md": agent.replace("---\n", "---\neffort: huge\nbundles: [nope]\n"),
      "mcp.json": JSON.stringify({ mcpServers: { a: { type: "streamable-http", url: "https://mcp.example.com/mcp", headers: { "bad header": "x" } } } }),
    }),
  ];
  for (const folder of folders) expect(await bundled.check(folder)).toEqual(await check(folder));
  // The build reads all of the server before it drops it: seconds on a busy machine.
}, 60_000);
