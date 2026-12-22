import { expect, test } from "vitest";
import { ASK_USER, READ_SKILL, REQUEST_APPROVAL, SUBMIT_OUTPUTS } from "../cloud/builtins.ts";
import { START_CALLS } from "../pages/use.ts";
import { MAX_BYTES, MAX_ITEMS } from "../platform/proposals.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { SetupDraft } from "../plugins/setup-draft.ts";
import { validatePackage } from "../skills/package.ts";
import { CATALOG } from "../tools/catalog.ts";
import { PLUGIN_SKILL, pluginSkillFiles } from "./plugin-skill.ts";
import { PLATFORM_SKILL_FILES, PLATFORM_SKILL_SOURCE, STEM_NAME, withoutStemOnly } from "./skill.ts";
import { z } from "zod";

const files = pluginSkillFiles();
const text = (path: string) => files.find((f) => f.path === path)!.text;

test("the plugin's skill is a valid skill package", () => {
  const { skills } = validatePackage(files.map((f) => ({ path: `${PLUGIN_SKILL}/${f.path}`, content: new TextEncoder().encode(f.text) })));
  expect(skills).toEqual([{ name: PLUGIN_SKILL, description: expect.stringContaining(STEM_NAME) }]);
});

test("no file of the plugin's skill names a tool: unconnected, the person's AI has none of Dispand's", () => {
  // Every tool Stem has, those its harness answers itself, a page's calls, and the four the
  // anonymous server was to serve.
  const tools = [
    ...ALL_TOOLS.map((t) => t.name),
    ASK_USER,
    SUBMIT_OUTPUTS,
    REQUEST_APPROVAL,
    READ_SKILL,
    ...START_CALLS.map((c) => c.name),
    "dispand_guide",
    "tools_catalog",
    "setup_preview",
    "directory_search",
  ];
  expect(tools.length).toBeGreaterThan(40);
  expect(tools.every((tool) => /^\w+$/.test(tool))).toBe(true);
  for (const f of files) {
    const words = new Set(f.text.match(/\w+/g));
    expect(tools.filter((tool) => words.has(tool)).map((tool) => `${f.path}: ${tool}`)).toEqual([]);
  }
});

test("the skill hands the draft over as text for Stem, and never says Dispand checked it", () => {
  const skill = text("SKILL.md");
  expect(skill).toContain(`paste it to ${STEM_NAME}`);
  expect(skill).toContain("never call one");
  expect(skill).toContain("Never say that Dispand checked");
  expect(skill).not.toMatch(/https?:\/\//);
});

test("a shared reference is the platform skill's, without what only Stem may read, which Stem reads unmarked", () => {
  const source = PLATFORM_SKILL_SOURCE.find((f) => f.path === "dispand-platform/references/concepts.md")!.text;
  expect(source).toContain("<!-- stem-only -->");
  expect(text("references/concepts.md")).toBe(withoutStemOnly(source));
  expect(text("references/concepts.md")).not.toMatch(/stem-only|\n{3}/);
  for (const f of PLATFORM_SKILL_FILES) expect(new TextDecoder().decode(f.content)).not.toContain("stem-only");
});

test("the draft format is the draft's schema and its caps", () => {
  const format = text("references/draft-format.md");
  const json = /```json\n([\s\S]*)\n```/.exec(format)![1]!;
  expect(JSON.parse(json)).toEqual(z.toJSONSchema(SetupDraft, { io: "input", unrepresentable: "any" }));
  expect(format).toContain(`at most ${MAX_BYTES / 1024} KiB as JSON`);
  expect(format).toContain(`at most ${MAX_ITEMS}\nitems and ${MAX_BYTES / 1024} KiB`);
});

test("the catalog lists every entry a setup can add, and none that runs on a person's machine", () => {
  const catalog = text("references/tool-catalog.md");
  for (const e of CATALOG) expect(catalog.includes(`\`catalog:${e.id}\``)).toBe(e.kind === "http");
  expect(CATALOG.some((e) => e.kind !== "http")).toBe(true);
});
