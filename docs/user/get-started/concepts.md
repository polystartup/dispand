---
title: How Dispand works
description: The ideas behind Dispand in one page, from the workspace, Stem, agents, harnesses and runners to triggers, Jobs, the Inbox, data and budgets.
sidebar:
  order: 1
---

This page explains the pieces of Dispand and how they fit together. Each section links to the page that covers the piece in full.

## The workspace

A **workspace** is the place where your agents, tables, tools, memory, conversations and spending live. Everything in this documentation happens inside one workspace.

People belong to a workspace with a role: **member**, **workspace manager**, or **organization owner**. Members use and build with agents. Managers also connect harnesses, configure tools, set budgets and see Audit, People and System. The owner also sets data retention and the files quota. See [People and roles](../workspace/people.md).

:::self-hosted
A self-hosted install holds exactly one workspace.
:::

:::hosted
An **organization** groups workspaces, and your plan sets how many it may hold. See [Hosted or self-hosted](hosted-or-self-hosted.md).
:::

## Stem

Every workspace has one built-in agent called **Stem**. It helps you set the workspace up and keep it tidy: it explains Dispand, proposes agents, triggers, tables and settings, and reviews the workspace when you ask. Stem can't be renamed or deleted. See [Stem](../agents/stem.md).

When Stem or another agent wants to add an agent, a trigger or a tool, delete an agent, a trigger, a tool, a table or a field, or change spending, it makes a **proposal**: it lists the exact changes, and none of them happens until a person approves it in the Inbox. Changes to rows follow the agent's data rights and need no proposal.

## Agents

An **agent** is a system prompt running on a harness, with the tools, skills, tables and memory you give it. You give it a name and a description (other agents read the description to decide whether to consult it), choose what its Jobs may do with your data, and choose which other agents or people it may ask. See [Create and edit agents](../agents/agents.md).

Members of the workspace can chat with its agents. See [Chat with agents](../agents/chats.md).

## Harnesses

A **harness** is what an agent runs on. There are two kinds:

- **Cloud**: Anthropic, OpenAI or an OpenAI-compatible API, with your API key. The Dispand server calls the provider. No runner is needed.
- **CLI**: Claude Code or Codex, running on a machine you control through a runner.

You can have several harnesses, and each agent uses one. See [Harnesses](../agents/harnesses.md).

## Runners

A **runner** is a program on a Linux machine you control that runs Claude Code and Codex sessions for a workspace. It connects out to Dispand, so the machine needs no open inbound port. With the container runner, the usual setup, each conversation runs in its own sandbox. You pair a runner with a code that works once. See [Runners](../runners/index.md).

:::hosted
app.dispand.com still uses your own runners for Claude Code and Codex: its servers don't run them for you.
:::

## Triggers and Jobs

A **trigger** is what makes an agent work. There are five choices:

| Trigger | Starts a Job when |
| --- | --- |
| Chat | Someone talks to the agent. |
| Button | Someone clicks it. |
| Schedule | The time comes (a cron-style schedule in a time zone). |
| Table change | A row of a primitive table is created, changed or deleted, or another agent's Job is created, finishes, or fails or is stopped. |
| Poll | A tool is asked for its list every few minutes and returns a new item, such as a new e-mail. |
| Webhook | Another service calls a URL and sends text. |

There is no inbound e-mail address: mail reaches an agent through a Poll of Gmail or Microsoft 365. Another service can start an agent by calling a **Webhook** URL. See [Triggers](../automate/triggers.md).

A **Job** is one piece of an agent's work. Each time a trigger fires, the agent gets a Job. You can follow a Job, read its transcript and stop it. See [Jobs](../automate/jobs.md). A chat completes on its own after 30 minutes without activity, and a new message reopens it.

## The Inbox

The **Inbox** collects what needs a person:

- **Questions** from agents that need an answer.
- **Approvals** an agent asks for before it acts, such as before it sends an e-mail.
- **Proposals** from Stem or another agent to change the workspace.
- Checkpoints, spending items, failed runs and setup steps.

See [The Inbox](../inbox/inbox.md) and [Tool permissions](../inbox/permissions.md). Writing rows to a table never asks for an Approval: you control that with what an agent's Jobs may do with data.

## Tables, files and pages

**Tables** hold structured data: fields of several types, rows, and links between tables. Agents read and write them according to the rights you grant, and a table's changes can start Jobs. See [Tables](../data/tables.md).

**Files** are attachments to chats and table cells, with per-file and per-Job limits. See [Files](../data/files.md).

**Pages** are small tools an agent builds for your team, such as a refund tracker. A person approves each version before anyone can open it. You can also build widget pages of your own. See [Pages](../data/pages.md).

## Tools, skills and plugins

A **tool** is a connection to another system: an HTTP tool, a remote MCP server, or a catalog service such as Gmail. Each tool lists actions, and each action can be switched on or off and set to ask before use. See [Tools](../tools/tools.md).

A **skill** is a folder with a `SKILL.md` file that teaches an agent how to do something. See [Skills](../tools/skills.md).

A **plugin** brings agents, skills and tools together in one install. See [Plugins](../tools/plugins.md).

## Memory

**Memory** is a set of short entries that agents read when their Jobs start. It has scopes: yours alone (private to you and one agent), the workspace, one agent, and one table. Each scope holds up to 100 entries. See [Memory](../agents/memory.md).

## Budgets

Spending is counted from each model's price and limited. By default the workspace may spend $50 a month, a Job outside a chat may spend $5, and Stem may spend $5 a day. When a limit is reached, work pauses, nothing is lost, and the Inbox asks what to do. See [Budgets and spending](../automate/budgets.md).

## How a piece of work flows

1. A trigger fires: you send a chat message, a schedule comes due, or a new e-mail arrives.
2. The agent gets a **Job** and starts a session on its harness. A runner starts the session for a CLI harness. The server calls the API for a cloud harness.
3. The agent reads its system prompt, skills, memory and the data it may use, and works with its tools.
4. When it needs a decision, it asks. In a chat, or in a Job someone started by hand, the **Question** or **Approval** goes to that person. A Question from a Job nobody started, such as a scheduled one, goes to people only if the agent's **May escalate** setting allows it. See [When agents ask agents or people](../agents/asking.md).
5. The agent may consult other agents, write to tables and memory it has rights on, or start further work.
6. Spending counts against the budgets. By default, after 100 Jobs from one root cause, the work pauses at a **checkpoint** and the Inbox asks whether it goes on. See [Checkpoints and limits](../automate/checkpoints.md).
7. The Job ends. You can read what happened on its run page. [Audit](../workspace/audit.md) records changes to the workspace for managers.

## Next

- [First steps](first-steps.md) walks through a first agent.
- [Glossary](../reference/glossary.md) defines every term.
