import { expect, test } from "vitest";
import { PLATFORM_SKILL_FILES } from "../assistant/skill.ts";
import { ASK_USER, READ_SKILL, REQUEST_APPROVAL, SUBMIT_OUTPUTS } from "../cloud/builtins.ts";
import { START_CALLS } from "../pages/use.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { DISPAND_GUIDE, DRAFTING, PREVIEW_TOOLS } from "./guide.ts";

test("the served guide is the platform skill, every file whole, then the drafting section", () => {
  const files = PLATFORM_SKILL_FILES.map((f) => `<!-- ${f.path} -->\n\n${new TextDecoder().decode(f.content).trim()}`);
  expect(files[0]).toMatch(/^<!-- dispand-platform\/SKILL\.md -->/);
  expect(DISPAND_GUIDE).toBe(`${files.join("\n\n")}\n\n${DRAFTING.trim()}`);
});

test("every tool the guide names is one Stem has, a page's call, or a preview tool", () => {
  // Stem's tools, the ones its harness answers itself, and what a page's code calls (`pages.md`).
  const known = new Set<string>([
    ...PREVIEW_TOOLS,
    ...ALL_TOOLS.map((t) => t.name),
    ASK_USER,
    SUBMIT_OUTPUTS,
    REQUEST_APPROVAL,
    READ_SKILL,
    ...START_CALLS.map((c) => c.name),
  ]);
  const named = [...DISPAND_GUIDE.matchAll(/`([a-z]+(?:_[a-z]+)+)/g)].map((m) => m[1]!);
  expect(named.length).toBeGreaterThan(20);
  expect([...new Set(named.filter((name) => !known.has(name)))]).toEqual([]);
  // The drafting section names each preview tool but the guide itself.
  for (const tool of PREVIEW_TOOLS.filter((t) => t !== "dispand_guide")) expect(DRAFTING).toContain(`\`${tool}\``);
});
