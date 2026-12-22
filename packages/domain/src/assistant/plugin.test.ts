import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { PLUGIN_SKILL, pluginSkillFiles } from "./plugin-skill.ts";
import { PLATFORM_SKILL_FILES } from "./skill.ts";

// The plugin people install from this repository: its skill's files are committed, as built from
// the platform skill, the draft's schema and the catalog. `vitest run <this file> --update` rewrites them.

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const plugin = `${repo}plugins/dispand/`;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

test.each(pluginSkillFiles())("the plugin's $path is the one the build makes", async ({ path, text }) => {
  await expect(text).toMatchFileSnapshot(`${plugin}skills/${PLUGIN_SKILL}/${path}`);
});

test("the plugin holds its manifest, its README and the built skill, nothing else", () => {
  const files = readdirSync(plugin, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(plugin, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
  expect(files).toEqual([".claude-plugin/plugin.json", "README.md", ...pluginSkillFiles().map((f) => `skills/${PLUGIN_SKILL}/${f.path}`)].sort());
});

test("the manifests name the plugin, track the repository's commits and add no server", () => {
  const manifest = json(`${plugin}.claude-plugin/plugin.json`);
  expect(manifest).toMatchObject({ name: "dispand", license: "Apache-2.0" });
  // A fixed version would keep people on their copy until it changes: without one they get each commit.
  expect(manifest).not.toHaveProperty("version");
  // Its MCP server comes with connected mode: until then the plugin would offer a sign-in that fails.
  expect(manifest).not.toHaveProperty("mcpServers");
  expect(existsSync(`${plugin}.mcp.json`)).toBe(false);
  const marketplace = json(`${repo}.claude-plugin/marketplace.json`);
  expect(marketplace.plugins).toEqual([expect.objectContaining({ name: "dispand", source: "./plugins/dispand" })]);
  expect(marketplace.plugins).toEqual([expect.not.objectContaining({ version: expect.anything() })]);
});

test("Stem's own skill takes the draft as the plugin hands it over", () => {
  // Both are wrapped prose: compare with their line breaks as spaces.
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const handover = /one line, "([^"]+)"/.exec(flat(pluginSkillFiles().find((f) => f.path === "SKILL.md")!.text))![1]!;
  expect(handover).toBe("Propose this Dispand setup draft:");
  const setup = new TextDecoder().decode(PLATFORM_SKILL_FILES.find((f) => f.path === "dispand-platform/references/setup.md")!.content);
  expect(flat(setup)).toContain(`"${handover}"`);
});
