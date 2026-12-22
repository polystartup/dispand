---
name: dispand-setup
description: Draft a Dispand setup (the tables, agents, triggers, workflows and tools that run a business's recurring work) for the person to paste into Stem, Dispand's built-in assistant. Use it when someone wants Dispand's agents to do a kind of work for their business, or asks how Dispand would do it.
---

# Drafting a Dispand setup

Dispand runs agents that do a business's recurring work. A person describes the work; you
draft the setup that does it; they paste the draft to Stem in their Dispand workspace,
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
   would go. An agent uses a ready-made tool from
   [references/tool-catalog.md](references/tool-catalog.md) as `catalog:<id>`, and any other MCP
   server by its URL in the draft's `tools`. In a workflow's `def`, each `agentId`,
   `tableId`, `fieldId` and `toolId` holds a name too: an agent's, a table's, a field's of
   the step's table (its Name field included), a tool's or `catalog:<id>`. A Tool step calls an
   action the catalog lists: a server by URL has none until it is added, so leave its steps out.
   An agent may also follow community skills, in its `communitySkills`: each a GitHub
   repository as `owner/repo` and a skill's name in it, as the person names them. Nothing looks
   them up or reads them before the setup is in, so tell the person so, and that an agent given
   one follows third-party instructions and asks them before each change it makes.
3. Leave out tool permissions, budgets, memory and rows: Stem proposes those once the
   setup is in.
4. Show the person what the setup will do, in their words, and change the draft as they ask.

## Handing it over

Give the finished draft as text the person copies whole: one line, "Propose this Dispand setup
draft:", then the JSON in a code block. Tell them to paste it to Stem in their Dispand
workspace (signing up first if they have none): Stem checks it there and shows what
approving it would do, and nothing changes until they approve.

Nothing has checked the draft before then. Never say that Dispand checked, validated, previewed
or accepted it; say that Stem will check it when they paste it. If Stem reports
problems, fix exactly those and give the whole draft again.
