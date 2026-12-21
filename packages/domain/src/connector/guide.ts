import { STEM_NAME, PLATFORM_SKILL_FILES } from "../assistant/skill.ts";
import { MAX_ITEMS } from "../platform/proposals.ts";

// What an AI host reads before it drafts a setup: the platform skill as Stem reads it, every file
// whole, since a host has no `read_skill`, then how to draft before Dispand is connected.

/** The tools anyone may call on Dispand's MCP server, without signing in: they read nothing of a workspace. */
export const PREVIEW_TOOLS = ["dispand_guide", "tools_catalog", "setup_preview", "directory_search"] as const;

export const DRAFTING = `# Drafting a setup before connecting

You are in an AI host, not in Dispand. The tools above that read or change a workspace are
${STEM_NAME}'s: they aren't yours until the person connects Dispand. Until then, draft the setup
the person describes and show it with these tools, which need no account and keep nothing:

- \`tools_catalog\`: the catalog's entries. An agent uses one as \`catalog:<id>\`.
- \`setup_preview\`: checks a draft. It returns the draft's problems, each at its path, to fix and
  check again; or the setup's preview: its tables, agents and triggers, and what approving it
  would do.
- \`directory_search\`: where this Dispand offers it, the skill directory's community skills for a
  kind of work, each query a few words. A draft can't hold one yet: name it to the person, who
  installs it once connected.

A draft is JSON, the setup's definitions written as a plugin defines them, with names where ids go:

- \`business\`: the business or use case it is for, such as "Acme Law".
- \`tables\`: each with its \`name\`, \`primitive\` (whether its rows start Jobs), its \`fields\`
  (each a \`name\` and a \`type\`; a reference field names the table it \`references\`; every table
  has its Name field already) and its \`parent\`.
- \`tools\`: MCP servers outside the catalog, each a \`name\`, a \`url\` without credentials and a
  \`transport\`.
- \`agents\`: each with its \`name\`, \`description\`, \`systemPrompt\`, the \`tables\` it works on, its
  \`bundles\`, its \`tools\` (\`catalog:<id>\` or a name of the draft's \`tools\`) and the agents it
  \`consults\`.
- \`triggers\`: each with its \`name\`, its \`agent\` and its \`config\` (\`manual\`, \`schedule\`,
  \`primitive\` on a table of the draft, or \`poll\` of a catalog entry's action).

Each name resolves inside the draft, and a draft makes at most ${MAX_ITEMS} items and 64 KiB, as
a proposal does. Leave tool permissions, budgets, memory and rows out: once connected, propose
them as ${STEM_NAME} does. Show the preview again after each change the person asks for.

To deploy it, the person connects Dispand from the preview, or copies the draft for ${STEM_NAME}
in their workspace, which proposes it there for them to approve.
`;

/** The guide the `dispand_guide` tool, prompt and resource serve: each file of the skill after a comment naming it, then `DRAFTING`. */
export const DISPAND_GUIDE = [...PLATFORM_SKILL_FILES.map((f) => `<!-- ${f.path} -->\n\n${new TextDecoder().decode(f.content).trim()}`), DRAFTING.trim()].join(
  "\n\n",
);
