---
title: Dispand documentation
description: Dispand turns Claude Code, Codex and model APIs into a team of agents that run your recurring work. Start here, hosted or self-hosted.
sidebar:
  order: 1
  label: Welcome
---

Dispand is an open-source workspace (Apache-2.0) for running a business's recurring work with agents. It turns Claude Code, Codex and model APIs into a team of agents that you direct from one place.

- **Agents** do the work. Each agent is a system prompt on a harness: a model API, or Claude Code or Codex on a machine you control.
- **Triggers** start them: a chat, a button, a schedule, a change in a table, or a poll of a tool such as Gmail.
- **Stem**, the built-in assistant, helps you set the workspace up. It proposes changes and you approve them.
- **The Inbox** is where agents ask you questions, ask for approval before acting, and propose changes.
- **Tables, files, memory and pages** hold what the agents work on and learn.

Dispand comes in two editions that run the same app:

- **Self-hosted**: you run it with Docker Compose on your own server. One install holds one workspace. It is free.
- **Hosted**: Dispand runs it for you at `app.dispand.com`, on paid plans, with organizations that can hold several workspaces.

[Hosted or self-hosted](get-started/hosted-or-self-hosted.md) lists every difference.

## Where to start

:::hosted
Create your account and pick a plan ([Sign up](get-started/sign-up.md)), then follow [First steps](get-started/first-steps.md).
:::

:::self-hosted
[Install with Docker Compose](self-hosting/install.md), create the owner account, then follow [First steps](get-started/first-steps.md).
:::

If you want the ideas before the screens, read [How Dispand works](get-started/concepts.md). To find your way around the app, read [Getting around](get-started/navigation.md).

## Map of the documentation

| Group | What it covers |
| --- | --- |
| [Get started](get-started/concepts.md) | The concepts, the two editions, a first tutorial and the app's navigation. |
| [Agents and chats](agents/stem.md) | Stem, creating agents, harnesses, chatting, private and shared conversations, memory, agents asking agents and people. |
| [Automate work](automate/triggers.md) | Triggers, Jobs, checkpoints and limits, budgets and spending, workflows. |
| [Data](data/tables.md) | Tables, files and pages built by agents. |
| [Tools and integrations](tools/tools.md) | HTTP tools and MCP servers, Gmail, Microsoft 365, skills and plugins. |
| [Inbox and permissions](inbox/inbox.md) | Questions, Approvals and proposals, tool permissions, notifications. |
| [Runners](runners/index.md) | The machines that run Claude Code and Codex for you: setup targets, credentials, sandbox, updates. |
| [Workspace and people](workspace/people.md) | People and roles, your account, Audit, data retention, System. |
| [Reference](reference/limits.md) | Limits and defaults, glossary, security model, versions. |

:::self-hosted
The [Self-hosting](self-hosting/index.md) group covers installing, configuring, upgrading and backing up a server.
:::

:::hosted
The hosted edition also has pages on [organizations and workspaces](workspace/organizations.md), [plans and billing](workspace/billing.md) and [what app.dispand.com runs for you](reference/hosted-service.md).
:::

## Getting help

:::self-hosted
Self-hosted Dispand has community support: open an issue in the [Dispand repository](https://github.com/polystartup/dispand/issues). Report a security problem through the repository's private vulnerability reporting, not in a public issue.
:::

:::hosted
For help with app.dispand.com, see [The hosted service](reference/hosted-service.md#support).
:::

The app's **Help** entry in the account menu is a placeholder that points you to Stem: ask Stem how something works.
