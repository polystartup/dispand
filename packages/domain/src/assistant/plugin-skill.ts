import { z } from "zod";
import { MAX_BYTES, MAX_ITEMS } from "../platform/proposals.ts";
import { SetupDraft } from "../plugins/setup-draft.ts";
import { CATALOG } from "../tools/catalog.ts";
import { PLATFORM_SKILL_SOURCE, STEM_NAME, withoutStemOnly } from "./skill.ts";

// The skill Dispand's plugin ships to a person's AI (Claude, Claude Code, Cowork...): drafting a
// setup with no Dispand server at all. Built from the platform skill's own files, the draft's
// schema and the catalog, so it says what Stem's skill says and drafts what Stem accepts. It
// names no tool: until the person connects Dispand, their AI has none of Dispand's.

/** The skill's folder name in the plugin. */
export const PLUGIN_SKILL = "dispand-setup";

/** The platform skill's references the plugin ships, without what only Stem may read. */
const SHARED_REFERENCES = ["concepts.md", "workflows.md"];

const SKILL = `---
name: ${PLUGIN_SKILL}
description: Draft a Dispand setup (the tables, agents, triggers, workflows, pages and tools that run a business's recurring work) for the person to paste into ${STEM_NAME}, Dispand's built-in assistant. Use it when someone wants Dispand's agents to do a kind of work for their business, or asks how Dispand would do it.
---

# Drafting a Dispand setup

Dispand runs agents that do a business's recurring work. A person describes the work; you
draft the setup that does it; they paste the draft to ${STEM_NAME} in their Dispand workspace,
which checks it against the workspace and proposes it for them to approve.

If Dispand's own tools are in this conversation, the person has connected Dispand: follow the
instructions that come with those tools instead of this skill. Otherwise you have no Dispand
tool and no Dispand server to call: never call one, and never say you will.

## How to draft

1. Ask what the business does and which work it wants done, until you know the tables its
   data needs, the agents that do the work and what starts each of them. Read
   [references/concepts.md](references/concepts.md) for what each of these is, and
   [references/workflows.md](references/workflows.md) for work that chains steps.
2. Write the draft as one JSON object, exactly as
   [references/draft-format.md](references/draft-format.md) describes, with names where ids
   would go. Every table starts with a Name field of its own: leave it out of its \`fields\`. An agent uses a ready-made tool from
   [references/tool-catalog.md](references/tool-catalog.md) as \`catalog:<id>\`, and any other MCP
   server by its URL in the draft's \`tools\`. In a workflow's \`def\`, each \`agentId\`,
   \`tableId\`, \`fieldId\` and \`toolId\` holds a name too: an agent's, a table's, a field's of
   the step's table (its Name field included), a tool's or \`catalog:<id>\`. A Tool step calls an
   action the catalog lists: a server by URL has none until it is added, so leave its steps out.
   An agent may also follow community skills, in its \`communitySkills\`: each a GitHub
   repository as \`owner/repo\` and a skill's name in it, as the person names them. Nothing looks
   them up or reads them before the setup is in, so tell the person so, and that an agent given
   one follows third-party instructions and asks them before each change it makes.
3. Plan the pages people will open, if the work needs any (see Pages below).
4. Leave out tool permissions, budgets, memory and rows: ${STEM_NAME} proposes those once the
   setup is in.
5. Show the person what the setup will do, in their words, and change the draft as they ask.

## Pages

A page is a small tool every member of the workspace opens from their sidebar: a form that adds
rows, a board of a table, a checklist. In the draft, a page is a plan, not code: its \`title\`
(its name in the sidebar), its \`purpose\` (what it is for and who uses it, clearly enough to
build it from), the draft's \`tables\` it shows, and its \`powers\`: what it may do, each on the
draft's tables it needs, by name, and no more. A power left out is one it doesn't have.

| Power | What it gives |
| --- | --- |
| \`read\` | reads the rows of these tables |
| \`addRows\` | adds rows |
| \`changeRows\` | changes values of rows |
| \`deleteRows\` | deletes rows; name the tables with a reference field to them too, whose cells it clears |
| \`changeTables\` | renames these tables, adds, changes and deletes their fields |
| \`deleteTables\` | deletes these tables with their rows |

Once the setup is in, ${STEM_NAME} writes each page's code from its purpose and proposes it on its
own: the person tries it and approves it then, and whoever opens it afterwards uses it with these
powers and nothing asks again. So give only the powers the person wants every member to have.
A page that starts an agent or a workflow is asked of ${STEM_NAME} once the setup is in.

## Handing it over

Give the finished draft as text the person copies whole: one line, "Propose this Dispand setup
draft:", then the JSON in a code block. Tell them to paste it to ${STEM_NAME} in their Dispand
workspace (signing up first if they have none): ${STEM_NAME} checks it there and shows what
approving it would do, and nothing changes until they approve.

Nothing has checked the draft before then. Never say that Dispand checked, validated, previewed
or accepted it; say that ${STEM_NAME} will check it when they paste it. If ${STEM_NAME} reports
problems, fix exactly those and give the whole draft again.
`;

function draftFormat(): string {
  const schema = z.toJSONSchema(SetupDraft, { io: "input", unrepresentable: "any" });
  return `# The draft's format

A draft is one JSON object: the business it is for, then its tables, tools, agents, triggers
and workflows, each named by its \`name\` and naming the others by theirs. Each name resolves inside
the draft, or is a catalog entry as \`catalog:<id>\` ([tool-catalog.md](tool-catalog.md)). A draft
holds at most ${MAX_BYTES / 1024} KiB as JSON, and the changes ${STEM_NAME} maps it to at most ${MAX_ITEMS}
items and ${MAX_BYTES / 1024} KiB: they repeat what the draft names, so keep a draft well under its own
limit.

Its JSON Schema:

\`\`\`json
${JSON.stringify(schema, null, 2)}
\`\`\`
`;
}

function toolCatalog(): string {
  // Only what a setup can add: an entry that runs on a person's own machine is theirs to add there.
  const entries = CATALOG.filter((e) => e.kind === "http").map((e) => {
    const actions = (e.actions ?? []).map(
      (a) => `  - \`${a.name}\`${a.readOnly ? " (reads)" : ""}${a.pollable ? " (a poll trigger may read it)" : ""}: ${a.description}`,
    );
    return [`- \`catalog:${e.id}\`, ${e.name}: ${e.description}`, ...actions].join("\n");
  });
  return `# The tool catalog

Ready-made tools a draft's agents name as \`catalog:<id>\`. Their owner signs in to each, or
gives its key, in Dispand once the setup is in: a draft holds no credentials.

${entries.join("\n")}
`;
}

/** The plugin's skill, file by file, as `<path in the skill's folder>`. */
export function pluginSkillFiles(): { path: string; text: string }[] {
  const shared = SHARED_REFERENCES.map((name) => {
    const source = PLATFORM_SKILL_SOURCE.find((f) => f.path === `dispand-platform/references/${name}`);
    if (!source) throw new Error(`The platform skill has no references/${name}`);
    return { path: `references/${name}`, text: withoutStemOnly(source.text) };
  });
  return [
    { path: "SKILL.md", text: SKILL },
    ...shared,
    { path: "references/draft-format.md", text: draftFormat() },
    { path: "references/tool-catalog.md", text: toolCatalog() },
  ];
}
