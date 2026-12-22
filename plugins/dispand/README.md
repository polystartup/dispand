# Dispand plugin

This plugin teaches your AI assistant (Claude, Claude Code or Cowork) to draft a Dispand setup:
the tables, agents, triggers, workflows, pages and tools that run a kind of recurring work for a
business. Describe the work; the assistant asks what it needs and writes the draft. Paste the draft to Stem, the
assistant in your Dispand workspace: Stem proposes the setup there, and nothing changes until
you approve it.

The plugin is skills only. It contacts no server, and your assistant calls no Dispand tool, so
nothing checks the draft until you paste it to Stem.

## Install

In Claude Code:

```
/plugin marketplace add polystartup/dispand
/plugin install dispand@dispand
```

In Claude or Cowork, add `polystartup/dispand` as a plugin marketplace from GitHub, then install
the `dispand` plugin.

## Updates

The plugin has no fixed version: you get each change to this repository. Claude can sync the
marketplace automatically. In Claude Code, run `/plugin marketplace update dispand`, or turn on
auto-update for the marketplace.

## Files

`skills/dispand-setup/` is built from Dispand's own skill, its draft schema and its tool catalog
(`packages/domain/src/assistant/plugin-skill.ts`). Don't edit it by hand: change those sources
and run `pnpm --filter @dispand/domain exec vitest run src/assistant/plugin.test.ts --update`.
