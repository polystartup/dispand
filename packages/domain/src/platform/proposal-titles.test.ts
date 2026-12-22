import { expect, test } from "vitest";
import en from "../../../../apps/web/src/locales/en/questions.json" with { type: "json" };
import fr from "../../../../apps/web/src/locales/fr/questions.json" with { type: "json" };
import { CONSEQUENCES } from "./proposals.ts";
import { PLATFORM_TOOLS } from "./tools.ts";

// A card names each change by its title, and falls back to the tool's own name only when there is none:
// no tool a proposal can hold may reach a person under its internal name, in either language.

test.each([
  ["English", en],
  ["French", fr],
])("every change a proposal can hold has a title in %s", (_language, words) => {
  const titled = new Set(Object.keys(words.proposal.titles));
  const holdable = new Set([...Object.keys(CONSEQUENCES), ...PLATFORM_TOOLS.filter((t) => t.grant).map((t) => t.name)]);
  expect([...holdable].filter((tool) => !titled.has(tool))).toEqual([]);
});
