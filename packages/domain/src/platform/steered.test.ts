import { expect, test } from "vitest";
import { ALL_TOOLS } from "./call.ts";
import { proposable } from "./proposals.ts";
import { STEERED_FREE } from "./steered.ts";

// Every tool of Dispand's is classified for a steered Job: free (a read, or how it asks), or
// asking, and a change it asks for can be an item of a proposal. A new tool asks until listed.

/** Changes a steered Job can't propose: they are refused to it (an answer to another Job, a hand-off's decision, a mail draft written in a mailbox). */
const REFUSED = ["questions_answer", "plugin_decide", "deliverables_create", "deliverables_save"];

test("steered › every tool is free for a steered Job, or a change it proposes, or refused", () => {
  for (const tool of ALL_TOOLS) {
    const kind = STEERED_FREE.has(tool.name) ? "free" : proposable(tool) ? "proposed" : REFUSED.includes(tool.name) ? "refused" : "unclassified";
    expect(kind, tool.name).not.toBe("unclassified");
    // A free tool is never a write.
    if (kind === "free") expect(tool.write || tool.grant, tool.name).toBeFalsy();
  }
  for (const name of STEERED_FREE)
    expect(
      ALL_TOOLS.some((t) => t.name === name),
      name,
    ).toBe(true);
});

test("steered › the tools whose results come from outside are exactly these, and each steers the Job that reads them", () => {
  expect(Object.fromEntries(ALL_TOOLS.filter((t) => t.steers).map((t) => [t.name, t.steers]))).toEqual({
    marketplaces_add: "marketplace-add",
    plugins_discover: "plugins-discover",
    plugins_preview: "plugins-preview",
    skills_search: "skill-search",
  });
});
