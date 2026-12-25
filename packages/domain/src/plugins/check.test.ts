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

/** The same files installed from a Git repository, and what the server keeps of them. */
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
  return { ctx, pluginId, components: row!.components, notImported: row!.notImported };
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
  "a Claude layout whose manifest lists its servers' files": [
    () => ({
      ".claude-plugin/plugin.json": json({
        name: "it",
        mcpServers: ["./missing.json", "./servers.json", { inline: { type: "ws", url: "x" }, twice: { type: "ws", url: "x" } }, "./more/servers.json"],
      }),
      "skills/ok/SKILL.md": skillMd("ok"),
      "servers.json": json({ mcpServers: { far: { type: "ws", url: "wss://mcp.example.com" } } }),
      "more/servers.json": json({ last: { type: "ws", url: "x" }, twice: { type: "ws", url: "x" }, far: { type: "ws", url: "x" } }),
    }),
    [
      "servers.json: far: Its type isn't supported",
      ".claude-plugin/plugin.json: inline: Its type isn't supported",
      ".claude-plugin/plugin.json: twice: Its type isn't supported",
      "more/servers.json: last: Its type isn't supported",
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
  const shown = ({ component, name, reason }: (typeof notImported)[number]) => ({ component, name, reason });
  expect(checked!.notImported.map(shown)).toEqual(notImported.map(shown));
});

const cloudHarness = async (ctx: Awaited<ReturnType<typeof installed>>["ctx"]) =>
  (
    await call(
      router.harnesses.create,
      { type: "cloud", name: "API", kind: "anthropic", apiKey: "sk-ant-test", model: "test-model", systemPrompt: "" },
      { context: ctx },
    )
  ).id;

const agent = "---\nname: Helper\n---\n\nYou help.\n";
const weekly = { name: "Weekly", agent: "Helper", instructions: "Look.", config: { kind: "schedule", cron: "0 9 * * MON-FRI", timezone: "Europe/Paris" } };
const TRIGGERS: Record<string, [trigger: object, refused: string | null]> = {
  "a schedule Set up takes": [weekly, null],
  "a schedule without instructions": [{ ...weekly, instructions: undefined }, "Say what the agent does when this trigger fires."],
  "a cron that can't be read": [
    { ...weekly, config: { ...weekly.config, cron: "0 9 * * MONDAY-FRIDAYS" } },
    "This schedule can't be read: CronPattern: configuration entry 5 (1DAY-5DAYS) contains illegal characters..",
  ],
  "a timezone that doesn't exist, and no instructions": [
    { ...weekly, instructions: " ", config: { ...weekly.config, timezone: "Paris" } },
    "Unknown timezone.",
  ],
  "a button without instructions": [
    { name: "Weekly", agent: "Helper", config: { kind: "manual", placement: "button" } },
    "Say what the agent does when this trigger fires.",
  ],
  "a chat without instructions": [{ name: "Weekly", agent: "Helper", config: { kind: "manual", placement: "chat" } }, null],
};

test.each(Object.entries(TRIGGERS))("the check refuses the triggers Set up refuses, in its words: %s", async (_, [trigger, refused]) => {
  const files = {
    "plugin.json": lawFirm()["plugin.json"]!,
    "com.dispand/agents/helper.md": agent,
    "com.dispand/triggers/weekly.json": json(trigger),
  };
  const checked = await checkFolder(folder(files));
  expect(lines(checked)).toEqual(refused === null ? [] : [`com.dispand/triggers/weekly.json: ${refused}`]);
  expect(checked!.components.definitions!.triggers).toEqual(refused === null ? ["Weekly"] : []);

  const { ctx, pluginId } = await installed(files);
  const pick = { agents: [{ name: "Helper", harnessId: await cloudHarness(ctx) }], triggers: ["Weekly"] };
  const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: ctx });
  const { outcomes } = await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: ctx });
  const outcome = outcomes.find((o) => o.tool === "triggers_create")!;
  expect(outcome.outcome).toBe(refused === null ? "made" : "refused");
  expect(outcome.error).toEqual(checked!.notImported[0]?.reason);
});

const leads = { name: "Leads", primitive: true };
const onLeads = { name: "Weekly", agent: "helper", instructions: "Look.", config: { kind: "primitive", table: "leads", operations: ["created"] } };
const mail = { ...onLeads, config: (JSON.parse(lawFirm()["com.dispand/triggers/new-client-email.json"]!) as { config: object }).config };
const CANT_READ = "The agent can't read this table: give it data on the table first.";
const LACKS = "The agent doesn't have this tool.";
const HOLDINGS: Record<string, [frontmatter: string, trigger: object, refused: string | null]> = {
  "a table the agent works on": ["bundles: [data]\ntables: [LEADS]", onLeads, null],
  "every table": ["bundles: [data]", onLeads, null],
  "no bundles": ["tables: [Leads]", onLeads, CANT_READ],
  "another bundle": ["bundles: [configure]", onLeads, CANT_READ],
  "another table": ["bundles: [data]\ntables: [Other]", onLeads, CANT_READ],
  "no table": ["bundles: [data]\ntables: []", onLeads, CANT_READ],
  "no table and no instructions": ["bundles: [data]\ntables: []", { ...onLeads, instructions: "" }, CANT_READ],
  "a tool the agent has": ['tools: ["catalog:gmail"]', mail, null],
  "no tool": ["bundles: [data]", mail, LACKS],
  "no tool and no instructions": ["bundles: [data]", { ...mail, instructions: "" }, LACKS],
};

test.each(Object.entries(HOLDINGS))(
  "the check refuses a trigger on what its agent doesn't hold, as Set up does: %s",
  async (_, [frontmatter, trigger, refused]) => {
    const files = {
      "plugin.json": lawFirm()["plugin.json"]!,
      "com.dispand/primitives/leads.json": json(leads),
      "com.dispand/primitives/other.json": json({ ...leads, name: "Other" }),
      "com.dispand/agents/helper.md": `---\nname: Helper\n${frontmatter}\n---\n\nYou help.\n`,
      "com.dispand/triggers/weekly.json": json(trigger),
    };
    const checked = await checkFolder(folder(files));
    expect(lines(checked)).toEqual(refused === null ? [] : [`com.dispand/triggers/weekly.json: ${refused}`]);

    const { ctx, pluginId } = await installed(files);
    const pick = { primitives: ["Leads", "Other"], agents: [{ name: "Helper", harnessId: await cloudHarness(ctx) }], triggers: ["Weekly"] };
    const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: ctx });
    const { outcomes } = await call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: ctx });
    const outcome = outcomes.find((o) => o.tool === "triggers_create")!;
    expect(outcome.outcome).toBe(refused === null ? "made" : "refused");
    expect(outcome.error).toEqual(checked!.notImported[0]?.reason);
  },
);

test("a poll of a server of the plugin needs it in its agent's tools", async () => {
  const { catalog: _, ...config } = mail.config as { catalog: string };
  const files = (tools: string) => ({
    ...lawFirm(),
    "com.dispand/agents/helper.md": `---\nname: Helper\ntools: ${tools}\n---\n\nYou help.\n`,
    "com.dispand/triggers/weekly.json": json({ ...mail, config: { ...config, server: "case-law" } }),
  });
  expect(lines(await checkFolder(folder(files("[case-law]"))))).toEqual([]);
  expect(lines(await checkFolder(folder(files('["catalog:gmail"]'))))).toEqual([`com.dispand/triggers/weekly.json: ${LACKS}`]);
});

test("a refused trigger is named by the file it was read from, not one of the same name that wasn't", async () => {
  const checked = await checkFolder(
    folder({
      ...lawFirm(),
      "com.dispand/triggers/a.json": json({ ...weekly, agent: "Drafting", colour: "red" }),
      "com.dispand/triggers/b.json": json({ ...weekly, agent: "Drafting", instructions: "" }),
    }),
  );
  expect(checked!.notImported.map((n) => n.file)).toEqual(["com.dispand/triggers/a.json", "com.dispand/triggers/b.json"]);
});

/** `n` skills, each with `files` more files of `bytes` bytes. */
const skillsOf = (n: number, files: number, bytes: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => `s${i}`).flatMap((name) => [
      [`skills/${name}/SKILL.md`, skillMd(name)],
      ...Array.from({ length: files }, (_, j) => [`skills/${name}/${j}.txt`, "x".repeat(bytes)]),
    ]),
  ) as Record<string, string>;
const MIB = 1024 * 1024;

test.each([
  ["bytes", skillsOf(2, 3, 1.5 * MIB), "A skill package holds at most 8 MiB."],
  ["files", skillsOf(2, 250, 1), "A skill package holds at most 500 files."],
])("skills within their limits but too large together are refused as the install refuses them all: %s", async (_, skills, refused) => {
  const files = { "plugin.json": lawFirm()["plugin.json"]!, ...skills };
  const checked = await checkFolder(folder(files));
  expect(checked!.notImported).toEqual([]);
  expect(sentence(checked!.skillsRefused!)).toBe(refused);
  expect(checked!.components.skills).toEqual([]);
  await expect(installed(files)).rejects.toThrow(refused);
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
