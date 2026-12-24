import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { plugins as pluginsTable } from "../db/schema.ts";
import { sentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { checkFolder } from "./check.ts";
import { type FixtureFile, fixtureRepo, installReviewed, lawFirm, skillMd, writeTree } from "./test-support.ts";

const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const json = (value: unknown) => JSON.stringify(value);
const without = (path: string) => Object.fromEntries(Object.entries(lawFirm()).filter(([p]) => p !== path));

/** A folder holding `files`, removed when the test ends. */
function folder(files: Record<string, FixtureFile>): string {
  const dir = mkdtempSync(join(tmpdir(), "dispand-check-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeTree(dir, files);
  return dir;
}

/** What the server keeps of the same files, installed from a Git repository. */
async function installed(files: Record<string, FixtureFile>) {
  const ctx = { ...(await ownerContext()), gitFileUrls: true };
  const plugin = fixtureRepo(files);
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": json({ name: "m", plugins: [{ name: "it", source: { source: "url", url: plugin.url } }] }),
  });
  onTestFinished(() => (plugin.remove(), repo.remove()));
  const market = await call(router.marketplaces.add, { url: repo.url }, { context: ctx });
  const entry = { marketplaceId: market.id, entryName: "it" };
  const { skills } = await call(router.plugins.preview, entry, { context: ctx });
  const { pluginId } = await installReviewed(ctx, { ...entry, skills: skills.map((s) => s.name) });
  const [row] = await ctx.db.select().from(pluginsTable).where(eq(pluginsTable.id, pluginId));
  return { components: row!.components, notImported: row!.notImported };
}

/** The check's lines: each problem's file, what it is in there, and the server's words. */
const lines = (got: Awaited<ReturnType<typeof checkFolder>>) =>
  got!.notImported.map((n) => [n.file, ...(n.what === undefined ? [] : [n.what]), sentence(n.reason)].join(": "));

const research = { name: "Research", primitive: true, fields: [{ name: "Topic", type: "text", choices: [{ id: "a", label: "A" }] }] };
const claude = {
  ".claude-plugin/plugin.json": json({ name: "it", commands: "./x.md", mcpServers: { inline: { command: "${CLAUDE_PLUGIN_ROOT}/x" } } }),
  ".mcp.json": json({
    mcpServers: { local: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/x.js"] }, fine: { type: "http", url: "https://mcp.example.com/mcp" } },
  }),
  "skills/ok/SKILL.md": skillMd("ok"),
  "skills/Bad_Name/SKILL.md": skillMd("Bad_Name"),
  "agents/helper.md": "You help.",
  "hooks/hooks.json": "{}",
  "bin/x": "x",
};

const CASES: Record<string, [files: () => Record<string, FixtureFile>, expected: string[]]> = {
  "the example": [lawFirm, []],
  "a table that breaks a rule, and what needs it": [
    () => ({ ...lawFirm(), "com.dispand/primitives/research.json": json(research) }),
    [
      "com.dispand/primitives/research.json: Its field “Topic”: only a single select has choices",
      "com.dispand/triggers/research-recorded.json: Its table “Research” is a definition of the plugin that wasn't read",
    ],
  ],
  "mistakes in the manifest, a server and a skill": [
    () => ({
      ...lawFirm(),
      "plugin.json": json({ ...(JSON.parse(lawFirm()["plugin.json"]!) as object), colour: "red" }),
      "mcp.json": json({ $schema: MCP_SCHEMA, mcpServers: { "case-law": { type: "streamable-http", url: "https://mcp.example.com/mcp" }, old: { url: "x" } } }),
      "skills/bare/SKILL.md": "No frontmatter.",
      "skills/legal-research/big.txt": "x".repeat(2 * 1024 * 1024 + 1),
    }),
    [
      "plugin.json: colour: Not a field of plugin.json: ignored",
      "skills/bare: “bare/SKILL.md” must start with a YAML frontmatter between --- lines.",
      "skills/legal-research/big.txt: Larger than 2 MiB",
      "mcp.json: old: It has no type",
    ],
  ],
  "links, wherever the reader looks": [
    () => ({
      ...without("mcp.json"),
      "mcp.json": { symlink: "plugin.json" },
      "com.dispand/triggers/matter-changed.json": { symlink: "research-recorded.json" },
      "skills/legal-research/more": { symlink: "../../com.dispand" },
      "skills/linked": { symlink: "legal-research" },
    }),
    [
      "com.dispand/triggers/matter-changed.json: A symbolic link",
      "mcp.json: A symbolic link",
      "skills/legal-research/more: A symbolic link",
      "skills/linked: A symbolic link",
      "com.dispand/agents/intake-and-research.md: “case-law” isn't a server of the plugin's mcp.json",
      "com.dispand/agents/drafting.md: It consults “Intake and research”, which isn't an agent of the plugin",
      "com.dispand/triggers/new-client-email.json: Its agent “Intake and research” isn't an agent of the plugin",
      "com.dispand/triggers/research-recorded.json: Its agent “Drafting” isn't an agent of the plugin",
    ],
  ],
  "a stdio server with more files than a runner takes": [
    () => ({
      ...lawFirm(),
      "mcp.json": json({
        $schema: MCP_SCHEMA,
        mcpServers: { "case-law": { type: "stdio", command: "./run" } },
      }),
      ...Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`lib/${i}.js`, "x"])),
    }),
    ["mcp.json: case-law: The plugin is larger than a runner takes (500 files or 11 MiB): this server can't run as a runner tool"],
  ],
  "the Claude layout": [
    () => claude,
    [
      "skills/Bad_Name: Its name isn't lowercase letters, digits and hyphens",
      ".mcp.json: local: It runs the plugin's own files",
      ".claude-plugin/plugin.json: inline: It runs the plugin's own files",
      "hooks: Hooks run commands on the machine",
      ".claude-plugin/plugin.json: commands: Commands aren't imported",
      "bin: Runs the plugin's own programs",
    ],
  ],
  "a Claude layout whose folders are links": [
    () => ({
      ".claude-plugin/plugin.json": json({ name: "it", mcpServers: "./linked/servers.json" }),
      "skills/ok/SKILL.md": skillMd("ok"),
      "real/hooks.json": "{}",
      "real/servers.json": json({ far: { type: "http", url: "https://mcp.example.com/mcp" } }),
      hooks: { symlink: "real" },
      linked: { symlink: "real" },
    }),
    ["hooks: A symbolic link", "linked: A symbolic link"],
  ],
};

test.each(Object.entries(CASES))("the check says what an install keeps and leaves out: %s", async (_, [files, expected]) => {
  const checked = await checkFolder(folder(files()));
  expect(lines(checked)).toEqual(expected);
  const { components, notImported } = await installed(files());
  expect(checked!.components).toEqual(components);
  expect(checked!.notImported.map(({ component, name, reason }) => ({ component, name, reason }))).toEqual(notImported);
});

test("examples/law-firm would be imported whole, read from where it is", async () => {
  const checked = await checkFolder(fileURLToPath(new URL("../../../../examples/law-firm", import.meta.url)));
  expect(checked!.notImported).toEqual([]);
  expect(checked!.components.definitions).toEqual({
    agents: ["Drafting", "Intake and research", "Matter upkeep"],
    primitives: ["Clients", "Matters", "Research"],
    triggers: ["Matter changed", "New client email", "Research recorded"],
  });
});

test("a folder without a manifest, a missing one and a file aren't plugins; a manifest the server refuses is refused in its words", async () => {
  expect(await checkFolder(folder({ "skills/ok/SKILL.md": skillMd("ok") }))).toBeNull();
  expect(await checkFolder(join(tmpdir(), "dispand-check-missing"))).toBeNull();
  expect(await checkFolder(join(folder({ "a.txt": "x" }), "a.txt"))).toBeNull();
  await expect(checkFolder(folder({ "plugin.json": "{" }))).rejects.toThrow("plugin.json isn't valid JSON.");
  await expect(checkFolder(folder({ "real.json": "{}", "plugin.json": { symlink: "real.json" } }))).rejects.toThrow("plugin.json is a symbolic link.");
});

test("the repository's own .git and its links are never the plugin's", async () => {
  const checked = await checkFolder(folder({ ...lawFirm(), ".git/linked": { symlink: "/etc" } }));
  expect(checked!.notImported).toEqual([]);
});
