---
title: Dispand documentation
description: Dispand runs your recurring work with agents, keeps a record of each Job and pauses at your budgets. Start here, hosted or self-hosted.
sidebar:
  order: 1
  label: Welcome
---

Dispand is an open-source workspace (Apache-2.0) for running a business's recurring work with agents. It turns Claude Code, Codex and model APIs into agents that start on their own, keep a record of their work and pause at the budgets you set.

- **Jobs run on their own.** [Triggers](automate/triggers.md) start an agent when a table row changes, on a schedule, from a webhook or a poll of a connected tool, from a chat or from a button. Agents can [consult each other](agents/asking.md).
- **Each Job keeps its record.** Its [page](automate/jobs.md) shows the steps, the transcript, what or who started it and what it cost. Managers also get the [Audit](workspace/audit.md) page, which lists what Jobs and people did, tool actions included.
- **Budgets pause the work.** A workspace budget, agent and trigger budgets and a limit per Job pause work when one is reached. Nothing is lost. See [Budgets and spending](automate/budgets.md).
- **You approve changes.** **Stem**, the built-in assistant, proposes setups, and a person approves them ([Stem](agents/stem.md)). A connected tool's actions ask for your Approval in the [Inbox](inbox/inbox.md) until you set them to run, except the ones that start as read-only or safe ([Tool permissions](inbox/permissions.md)).

An agent is a system prompt on a harness: a model API, or Claude Code or Codex on a machine you control. Tables, files, memory and pages hold what agents work on and learn.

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

The app's **Help** entry in the account menu opens this guide, as it stands for the version your Dispand runs: no internet needed. Search it there, or ask Stem how something works: it answers from the same pages and names the page it used.
