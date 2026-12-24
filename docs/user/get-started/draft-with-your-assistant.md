---
title: Draft a setup with your AI assistant
description: Install Dispand's plugin in Claude, Claude Code or Cowork, have your assistant draft a setup, then paste it to Stem to propose it.
sidebar:
  order: 5
  label: Draft with your assistant
---

Dispand's plugin teaches your AI assistant to draft a setup: the tables, agents, triggers,
workflows, pages and tools that run a kind of recurring work. You describe the work in your assistant, then paste
the draft to Stem in your workspace, which proposes it for you to approve.

The plugin is skills only. Your assistant contacts no Dispand server and calls no Dispand tool,
so nothing checks the draft until you paste it to Stem.

## Install the plugin

The plugin lives in Dispand's public repository, which is also its plugin marketplace.

- In Claude Code, run `/plugin marketplace add polystartup/dispand`, then
  `/plugin install dispand@dispand`.
- In Claude or Cowork, add `polystartup/dispand` as a plugin marketplace from GitHub, then
  install the `dispand` plugin.

The plugin has no fixed version, so you get each change to the repository. Claude can sync the
marketplace automatically. In Claude Code, run `/plugin marketplace update dispand`, or turn on
auto-update for the marketplace.

## Draft and propose a setup

1. Tell your assistant what work you want done, for example "Draft a Dispand setup that triages
   Acme's support e-mails every morning". It asks what it needs, then writes the draft.
2. Ask for changes until the setup does what you want.
3. Copy the draft whole. It starts with "Propose this Dispand setup draft:".
4. Paste it to Stem in your workspace. If you have no workspace yet, set one up first
   ([Hosted or self-hosted](hosted-or-self-hosted.md)).
5. Stem proposes the setup. Read its card and approve it, or tell Stem what to change
   ([Review a proposal](../workspace/review-a-proposal.md)).

An agent in the draft may use community skills, named by their GitHub repository. Stem installs
those first, each with an approval of its own: adding the repository, then installing its skills.
It leaves out a skill the skill directory doesn't list, and says so. An agent given a community
skill follows instructions from outside your workspace, so it asks you before each change it makes.

A page in the draft is a plan: its name, what it is for, and what it may do on the draft's tables.
Once the setup is in, Stem builds each page and proposes it on its own card, where you try it
before you approve it.

Nothing in your workspace changes until you approve a proposal. If Stem finds a problem in
the draft, give the problem to your assistant: it fixes the draft and gives it to you again. A name your
workspace already has, such as a table called "Clients", is one Stem fixes itself: it gives the new one another
name and tells you which.

:::note
A draft holds no tool permissions, budgets, memory or rows. Stem proposes those once the setup
is in. A tool's sign-in or key is entered on the tool's page in Dispand, never in the draft.
:::

A setup exported from a workspace (**Export setup** on the **Installed** tab of **Plugins**) is a draft like
these, and you use it the same way: paste it to Stem in the other workspace. See
[Export a setup](../tools/plugins.md#export-a-setup). A setup's notes show on the approval card under **Notes from the setup**.
