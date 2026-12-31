---
title: Glossary
description: The words Dispand uses, from Action to Your work, each defined in a line or two with a link to the page that covers it.
sidebar:
  order: 2
---

Terms are in alphabetical order.

## A

**Action**: One thing a tool can do, such as "search mail" or "send". Each action can be switched on or off for an agent, and set to **Ask before use**. See [Tool permissions](../inbox/permissions.md).

**Agent**: A system prompt running on a harness, with the tools, skills, tables and memory you give it. Every workspace also has Stem. See [Create and edit agents](../agents/agents.md).

**Approval**: A request in the Inbox for a person's permission: for a tool call, for a request in the agent's own words, for a proposal, or at a checkpoint. A tool Approval allows exactly one call, unless you remember the answer. See [The Inbox](../inbox/inbox.md).

**Artifact**: A small program an agent shows in a chat as a card. It runs only for a reader who has selected **Run**, and then each time they see it until they select **Stop**, in a sandboxed frame that gets none of the app's data, and once it runs it may send what it holds outside Dispand. See [Security model](security.md).

**Ask before use**: The switch on a tool action that makes the agent ask a person before each call. See [Tool permissions](../inbox/permissions.md).

**Audit**: The record of changes to a workspace, seen by managers. It keeps what changed, who did it and when. See [Audit](../workspace/audit.md).

## B

**Bare install**: A runner installed straight on a machine with `install.sh` and run as a systemd user service, as opposed to the container runner. It runs the CLIs as that machine's user. See [Bare install (advanced)](../runners/bare-install.md).

**Budget**: A spending limit for a day or a month, for the workspace, an agent or a trigger. Work pauses when one is reached, and the Inbox asks what to do. See [Budgets and spending](../automate/budgets.md).

**Button**: A trigger that starts a Job with one click. See [Triggers](../automate/triggers.md).

## C

**Catalog**: The list of ready-made tools you can add, such as Gmail, with what each one needs and which actions run without asking. See [Tools](../tools/tools.md).

**Chat**: A conversation with one agent. It is also a trigger. A chat completes after 30 minutes without activity, and a new message reopens it. See [Chat with agents](../agents/chats.md).

**Checkpoint**: A pause after 100 Jobs from one root cause (the default), so that a loop of work can't run on unseen. The Inbox asks whether the work goes on. See [Checkpoints and limits](../automate/checkpoints.md).

**CLI harness**: A harness that runs Claude Code or Codex on a runner. See [Harnesses](../agents/harnesses.md).

**Cloud harness**: A harness that calls a model provider's API (Anthropic, OpenAI or an OpenAI-compatible service) with your key. It needs no runner. See [Harnesses](../agents/harnesses.md).

**Consult**: An agent asking another agent a question while it works. Which agents it may ask is set under **May consult**. See [When agents ask agents or people](../agents/asking.md).

**Container runner**: A runner delivered as a Docker image. Its supervisor runs each conversation's CLI in a worker of its own, under gVisor when available. See [Runners](../runners/index.md).

**Conversation**: A chat with an agent and the work it started. It is private to its person until they share it. See [Private and shared conversations](../agents/conversations.md).

## D

**Data retention**: How long Dispand keeps deleted people, Audit records and the content of runs. The organization owner sets it. See [Data retention](../workspace/retention.md).

## E

**Enrollment**: Linking your own Claude or ChatGPT subscription, signed in on a container runner, to your account, by confirming a challenge on that runner. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md).

**Escalation**: A Question that a Job asks outside a chat. The person who started the Job is asked first; a person picked under **May escalate** is asked only when no one started the Job, before the agent's creator and the organization owner. Each person has 72 hours to answer. See [When agents ask agents or people](../agents/asking.md).

## F

**Files quota**: The space the organization's files may take in all. The organization owner sets it in the account menu, then **Harnesses**, in the **Files** section. See [Files](../data/files.md).

:::self-hosted
On a self-hosted install it is 10 GiB by default.
:::

## G

**Grant**: A short permission, valid 5 minutes, that lets a runner use a person's own Claude or ChatGPT subscription for one of their actions. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md).

**gVisor**: The sandbox the container runner uses when it is available, so that a session's CLI runs apart from the machine's own system. See [Sandbox and what a runner may do](../runners/sandbox.md).

## H

**Harness**: What an agent runs on: a cloud API or a CLI on a runner. A harness also holds the limit on sessions at once. See [Harnesses](../agents/harnesses.md).

:::hosted
**Hosted**: The edition of Dispand run for you at app.dispand.com, with plans and organizations of several workspaces. See [The hosted service](hosted-service.md).
:::

## I

**Inbox**: Where what needs a person collects: Questions, Approvals (proposals and checkpoints included), notices such as spending items, failed runs and setup items. See [The Inbox](../inbox/inbox.md).

**Invitation**: A link that a manager or the organization owner creates on **People** and hands over to a person. An install without mail never e-mails it; where an install does, the invite dialog says so. It works for 7 days. See [People and roles](../workspace/people.md).

## J

**Job**: One piece of an agent's work, made each time a trigger fires (a chat included) or an agent is consulted. You can follow it, read its transcript and stop it. See [Jobs](../automate/jobs.md).

## L

**Learns**: An agent's setting for where its Jobs may write what they learn: its own memory, its tables' memory or the workspace's memory. See [Memory](../agents/memory.md).

**Limit per Job**: The most one Job may spend, $5 by default. A chat, and work on a person's own subscription, have none. A Job that reaches it pauses until a person lets it go on. See [Budgets and spending](../automate/budgets.md).

## M

**Manager**: A person with the workspace manager role. They connect harnesses, configure tools, set budgets and see Audit and System, and manage People (a member sees only its Teams). See [People and roles](../workspace/people.md).

**Marketplace**: A source of plugins and skills that you add to the workspace. See [Plugins](../tools/plugins.md).

**MCP server**: A tool server that speaks the Model Context Protocol. You add one by its address and Dispand lists its actions. See [Tools](../tools/tools.md).

**Member**: A person in a workspace with the base role. They chat with any agent and create agents, tables, triggers and memory. See [People and roles](../workspace/people.md).

**Memory**: Short entries that agents read when their Jobs start. It has scopes: yours alone with one agent, the workspace, one agent and one table. See [Memory](../agents/memory.md).

**Model key**: The Anthropic or OpenAI API key a container runner holds for its CLI sessions, set on its machine with `dispand-runner model-key`. Dispand learns only which providers have a key, never the keys. See [Model keys and machine logins](../runners/credentials.md).

## N

**Native plugin**: A plugin of the CLI itself (Claude Code or Codex), granted to an agent by a manager. It is not a Dispand plugin. See [Plugins](../tools/plugins.md).

**Notice**: An Inbox item about spending that is neither a Question nor an Approval: a spending item, or the warning at 80% of the monthly budget. See [Budgets and spending](../automate/budgets.md).

## O

**Organization**: What owns people, data retention and the files quota. A self-hosted install is one organization with one workspace.

:::hosted
On app.dispand.com, an organization groups several workspaces, and its plan sets how many. See [Organizations and workspaces](../workspace/organizations.md).
:::

**Organization owner**: The person who sets data retention and the files quota and gives roles in the organization, with a manager's rights in each of its workspaces. See [People and roles](../workspace/people.md).

## P

**Page**: A small tool that an agent builds for your team, such as a refund tracker, shown after a person approves its version. A **widget page** is your own page of widgets. See [Pages](../data/pages.md).

**Pairing code**: The short code a runner's pair command shows with a link. A manager opens the link, checks that the page shows the same code and approves the machine, which pairs it with the workspace as a runner. It works once and expires after 10 minutes. See [Add a runner](../runners/add.md).

**Permission mode**: How a CLI harness lets Claude Code or Codex act on the runner, such as **Ask before acting**. **Bypass permissions** works on a bare-install runner only when its own configuration sets `allowBypass`; a container runner allows it. See [Harnesses](../agents/harnesses.md).

:::hosted
**Plan**: Basic, Premium or Enterprise on app.dispand.com. It sets how many workspaces the organization may have, and the organization owner changes it in **Billing**. See [Plans and billing](../workspace/billing.md).
:::

**Plugin**: A bundle of agents, skills and tools installed together, with a person or Stem deciding conflicts and updates. See [Plugins](../tools/plugins.md).

**Poll**: A trigger that asks a tool for its list every few minutes and starts a Job for each new item. Mail arrives this way, through the Gmail and Microsoft 365 presets. See [Triggers](../automate/triggers.md).

**Primary field**: The first field of a table. Other tables show it to name a row. See [Tables](../data/tables.md).

**Primitive table**: A table whose row changes are events, so that a **Table change** trigger can start Jobs. See [Tables](../data/tables.md).

**Profile**: What you know and can answer, in up to 1,000 characters, which agents read to decide whom to ask. Set it in the account menu, then **Your profile**. See [Your account](../workspace/account.md).

**Proposal**: A set of changes to the workspace that Stem or another agent suggests, applied only once a person approves it. See [The Inbox](../inbox/inbox.md) and [Stem](../agents/stem.md).

## Q

**Question**: A request in the Inbox from an agent that needs an answer. See [The Inbox](../inbox/inbox.md).

## R

**Root cause**: What started a chain of Jobs: your message, a schedule, a table change, a poll item or another start. Checkpoints count Jobs per root cause. See [Checkpoints and limits](../automate/checkpoints.md).

**Run**: A Job or a workflow run as its own page shows it, with its steps and transcript. See [Jobs](../automate/jobs.md).

**Runner**: A program on a Linux machine you control that runs Claude Code and Codex sessions for a workspace. It connects out to Dispand. See [Runners](../runners/index.md).

**Runner protocol**: The versioned language the app and a runner speak. The app takes runners within a range of versions; a runner outside it shows **Needs an update** and can't connect until it is updated. See [Update a runner](../runners/update.md).

**Runner tool**: An MCP server that a runner's own `config.json` runs on its machine, such as **Gmail (on a runner)**. A CLI session takes up to 20. See [Tools](../tools/tools.md).

## S

**Schedule**: A trigger that starts a Job at set times, in a time zone. See [Triggers](../automate/triggers.md).

**Secret key**: The key that seals the API keys and tool headers you enter, so that they are stored encrypted and never shown again.

:::self-hosted
On a self-hosted install it is the variable `DISPAND_SECRET_KEY`. See [Rotate the secret key](../self-hosting/secret-key.md).
:::

**Session**: One run of a model or CLI for a Job. A harness limits how many work at once, and the rest queue. See [Harnesses](../agents/harnesses.md).

:::self-hosted
**Setup code**: The value of `DISPAND_SETUP_CODE`, which the first visit asks for to create the owner account. It also resets any account's password, so keep it as secret as the owner's password. See [Install with Docker Compose](../self-hosting/install.md).
:::

**Skill**: A folder with a `SKILL.md` file that teaches an agent how to do something. See [Skills](../tools/skills.md).

**Spending item**: An Inbox item that says a budget or a limit per Job was reached, with choices. See [Budgets and spending](../automate/budgets.md).

**Steered Job**: A Job that got a community skill, results from the skill directory or a marketplace, or an answer from a consulted agent with fewer rights than its own. Its tools, and its commands on a runner, ask before every action, unless only a consult steered it and its agent keeps its own settings. See [Tool permissions](../inbox/permissions.md).

**Stem**: The built-in agent every workspace has. It explains Dispand and proposes agents, triggers, tables and settings. It can't be renamed or deleted. See [Stem](../agents/stem.md).

**Strict permissions**: A setting for managers that makes remembered approvals expire when a tool, plugin or agent changes. See [Tool permissions](../inbox/permissions.md).

**Subscription**: Your own Claude or ChatGPT plan, signed in on a container runner and enrolled. It runs only your own work with that CLI: the Jobs, chats and workflow runs you start by hand, and those of your own schedules. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md).

**Supervisor**: The container runner's main process. It holds the pairing token, the model keys and any subscription sign-ins, and starts a worker for each conversation. See [Sandbox and what a runner may do](../runners/sandbox.md).

**System**: The managers' page of health checks: the scheduler, runners and failing polls. See [System](../workspace/system.md).

## T

**Table**: Structured data with fields and rows. Agents read and write tables according to the rights you give them. See [Tables](../data/tables.md).

**Table change**: A trigger that starts a Job when a row of a primitive table is created, changed or deleted, or when another agent's Job is created, finishes, or fails or is stopped. See [Triggers](../automate/triggers.md).

**Tool**: A connection to another system, such as an HTTP tool, a remote MCP server or a catalog service like Gmail, listing actions. See [Tools](../tools/tools.md).

**Trace id**: The identifier of a request, shown in the Audit so that an operator can find it in their telemetry. See [Audit](../workspace/audit.md).

**Trigger**: What makes an agent work: Chat, Button, Schedule, Table change, Poll or Webhook. See [Triggers](../automate/triggers.md).

## W

**Widget**: A block of a widget page: a table's rows as a **Grid** or a **Table**, one figure worked out from them as a **Number**, their groups as a **Chart**, or a **Workflow form** that starts a workflow. See [Pages](../data/pages.md).

**Widget page**: A page of your own, visible only to you, made of widgets. See [Pages](../data/pages.md).

**Worker**: The container in which the container runner runs one conversation's CLI, apart from the other conversations and without the supervisor's credentials. See [Sandbox and what a runner may do](../runners/sandbox.md).

**Workflow**: A chain of steps that starts from a button, a chat or a schedule, in which **Agent**, **Data**, **Condition**, **For each** and **Wait** steps hand results on. See [Workflows](../automate/workflows.md).

**Workspace**: The place where agents, tables, tools, memory, conversations and spending live. A self-hosted install has one. See [How Dispand works](../get-started/concepts.md).

## Y

**Your work**: The list of your own runs, in the account menu. See [Jobs](../automate/jobs.md).
