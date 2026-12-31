---
title: Security model
description: What agents can and can't do, where a person decides, how secrets are kept, what runners run, and what telemetry and Audit record.
sidebar:
  order: 3
---

This page explains what Dispand protects, who can reach what, and what it leaves to you. It is the user's view of the model the project keeps in its repository: read it before you give an agent access to something sensitive.

To report a vulnerability, use the private vulnerability reporting of the [Dispand repository](https://github.com/polystartup/dispand/security) and don't post it publicly.

## What Dispand defends against

- Someone who can reach the app without signing in.
- A signed-in person outside your workspace or organization.
- A member, a manager or the organization owner trying to go beyond their role.
- The authors of what agents read: the sender of an e-mail, the text a tool returns, a table row, the files of a skill or plugin, a memory entry.
- The services Dispand calls, and a paired runner trying to reach more than its token and sessions give it.

## What it does not defend against

- Someone with access to the machine that runs the server, its database or its environment. They can read what the server can.
- What a runner does with the sessions you give it. A runner is your own machine: it sees the prompts, files and skills of its sessions and does the work on its machine. If you suspect one, delete it in Dispand, which revokes its token (see [Manage runners](../runners/manage.md)).
- A model provider or a tool server that you connect: a model provider sees every prompt, tool result and attachment sent to it, and a tool server sees the arguments and headers sent to it.

:::self-hosted
On a self-hosted install, you are the operator.
:::

:::hosted
On app.dispand.com, the operator is the Dispand team. See [The hosted service](hosted-service.md).
:::

Dispand has no SOC 2 report. Sign-in is an e-mail address and a password, with [two-factor sign-in](../workspace/account.md#two-factor-sign-in) if the person turns it on. A self-hosted install can also offer one OpenID Connect provider, which signs in only a person who linked it. It creates an account only for a pending invitation made by the organization owner, whose address the provider confirms, and with a password the person chooses. See [Sign-in methods](../workspace/account.md#sign-in-methods).

## Who can do what

Roles are read at each request, so a change of role applies at once.

| Role | Can |
| --- | --- |
| Read-only | Read tables, their rows and files, and the pages open to them. Nothing else: no agents, conversations, Inbox or connected AI apps, and no change anywhere. Never asked a question or for an approval. |
| Member | Chat with any agent. Create and edit agents, triggers, tables, fields, rows and memory. Stop their own Jobs. Turn a tool action off or on for the whole workspace. |
| Workspace manager | Everything a member can. Also connect harnesses and API keys, configure tools, plugins and marketplaces, register and revoke runners, set budgets, limits per Job, prices and the checkpoint, and see Audit and System, and manage People. |
| Organization owner | Everything a manager can, in every workspace of the organization. Also sets data retention and the files quota, and gives roles. |

See [People and roles](../workspace/people.md). A member is trusted with what these rights reach: a runner paired to a workspace, and a credential added to it, serve all of its members.

## Conversations are private until shared

A person's conversations with an agent are read only by that person, until they share one. Managers and the owner don't read them either. Sharing opens that one conversation and nothing else: not their other conversations or their private memory. A person who is removed from the workspace no longer keeps an agent working in their conversations. See [Private and shared conversations](../agents/conversations.md).

There is one exception. The organization's owner can download an encrypted copy of the whole workspace, and it holds everyone's private conversations, pages and memory. Whoever has the file and its passphrase can read all of it. Only the owner can start one, after confirming who they are, and everyone in the workspace is told in their Inbox.

Runs that belong to no conversation (a schedule's, a poll's, a button's or a table change's) are read by whoever could open what started them when they started: every member for a Workspace workflow or trigger, its owner alone for a Private one. An item made private later keeps its earlier runs readable as they were; a workflow's show "Private workflow" in place of its name to anyone who can't open it now. Reading a run gives no control of it: a person's chat, for example, is stopped only by that person. A manager may stop a Job outside a conversation, and the workflow run of someone who can no longer open the workspace.

## What an agent can do

An agent's Job reaches your data only through the tools it was given, and only within what you granted it. The exception is a CLI agent's machine: a Codex session on a bare runner can read files outside its run folder, such as `~/.ssh`. See [Sandbox and what a runner may do](../runners/sandbox.md).

- **Tables.** With **Work on data**, it reads, adds, changes and deletes rows of the tables it may use, and searches the documents kept in them. With **Change tables and fields**, it creates tables and changes their fields. "Deleting stays yours": it deletes a table or a field, or changes a field's type, only through a proposal that a person approves. Writing rows doesn't ask a person, so grant these rights with care.
- **Tool actions.** Each action is run, asked or off. An action set to **Ask before use** waits for a person, who sees the call in full. An approval holds for one exact call, unless you choose to remember it. See [Tool permissions](../inbox/permissions.md). By default Gmail asks before sending, and the Microsoft 365 mail connector can only create reply drafts: it has no send action.
- **Memory.** It writes only where its **Learns** setting allows.
- **Other agents and people.** It consults the agents under **May consult** and asks the people under **May escalate**.
- **A runner.** A CLI agent works on the runner's machine, in a fresh folder the runner makes for it, with the permission mode of its harness. A shell command asks first, unless something lets it through: bypass permissions on the harness (which a bare install's own configuration must allow with `allowBypass`, and a container runner allows), a saved allow rule, or, on Codex, an earlier "always allow" in the same session, or a `cat` of the session's own skill files.

### Changes to the workspace are proposals

An agent changes what agents may do, such as an agent, a trigger, a tool, a budget or the checkpoint, only when a person approved the change in the Inbox. A budget, a limit or the checkpoint needs a person who manages the workspace: no agent raises its own limit, or any other, without one. A proposal holds at most 60 changes and 64 KiB, and it is shown whole. See [The Inbox](../inbox/inbox.md) and [Stem](../agents/stem.md).

A page that an agent builds runs only after a person approves that version, and then it may do what its approval card listed. See [Pages](../data/pages.md).

### Text from outside is data

Anything an agent reads that someone else wrote (a mail, a table row, a tool result, a skill's files) can try to steer it. Dispand puts such text into a prompt as data, in a block it can't close, but no model is bound by that. Assume the author of a text can influence any Job that reads it. What contains the damage is the list above: what the agent was given, and the actions that ask.

Some outside text makes a Job **steered**: a community skill, results from the skill directory or a marketplace, or an answer from a consulted agent with fewer rights than its own. A steered Job's tools ask before every action, and nothing is remembered. A person can let an agent that changes the workspace keep its own settings after a consult only, its tools' permissions and its permission mode on a runner; its changes through Dispand still wait for approval. Mail, table rows and other tool results don't make a Job steered: the limits above are what contain them. An entry that an agent wrote in memory isn't read by agents that configure the workspace until a person accepts it.

Two settings add care for sensitive work:

- Keep every action that reaches outside Dispand on **Ask before use** for an agent that reads confidential data.
- Managers can turn on **Enable strict permissions** (the account menu, then **Harnesses**, in the **Permissions** section) so that remembered approvals expire when a tool, plugin or agent changes.

### What the browser shows

An agent's text is shown formatted and loads nothing from elsewhere. An artifact runs only for a reader who selected **Run** on it, alone in a sandboxed frame that gets none of the app's data, and it stops when they select **Stop**. Once it runs, it may send what it holds (its own code and what the reader types in it) outside Dispand, as the **Run** dialog warns. The app's own pages load from, and connect to, the app's own address only. Downloads never run inside the app: only a real raster image is shown inline.

## Secrets

- **API keys and tool headers** that you enter are sealed in the database and never shown again. The app returns only whether one is set. A tool address is sealed too when a query parameter is named like a secret; any other secret typed into an address (in its path, say) is stored as typed and members can see it, so put it in a header.
- **OAuth sign-ins** of tools (Gmail, Microsoft 365 and others) are sealed. Dispand's server uses their tokens itself and sends them only to the tool's server and its sign-in server; they never reach the browser, a runner or an agent. An OAuth tool serves everyone in the workspace.
- **A tool's headers never follow it to another origin.** If you point a tool at another origin or transport, it loses its saved headers; a change of path or query keeps them.
- **An encrypted copy of the workspace** is the only thing secrets leave the server in. It holds them all, encrypted with a passphrase that the organization's owner chooses for the file. Dispand keeps neither the passphrase nor a copy of the file. Keep the two apart.
- **Passwords** are stored hashed.
- **An access token** you make for a script only reads, through the [read API](api.md): what you may read now in its workspace and groups, never a chat.
- **Tokens** that the server makes (a runner's token, an access token, an invitation, a Job's token) are random and never stored in the clear. A Job's token is the only way into the Job endpoint and dies with the Job.

:::self-hosted
Secrets are sealed with `DISPAND_SECRET_KEY`. Keep it, back it up apart from the database, and rotate it as [Rotate the secret key](../self-hosting/secret-key.md) says. The server's own secrets come from its environment, never from git, logs or the browser.
:::

## Runners

A runner is a machine you control. Dispand treats a paired runner as your own computer: its limits contain mistakes, not a hostile runner.

- **It authenticates with a revocable token**, never a session. A pairing request works once, needs a manager's approval in Dispand and expires after 10 minutes. When a manager deletes a runner in Dispand, its token is revoked and it ends its sessions.
- **It does not trust the server blindly.** Its own configuration, which the server can't change, decides where sessions run (only fresh folders under its root) and whether permission bypass is allowed on a bare install (`allowBypass`, off by default; a container runner allows it, its worker container being the sandbox). The commands it starts for a session's tools come only from its own configuration.
- **The container runner isolates each conversation** in a worker of its own: not root, a read-only image, no capabilities, and a route out only through its supervisor. It uses gVisor when available.
- **A bare install does not isolate.** The CLIs run as the machine's user, with that user's own settings and sign-in.
- **A personal subscription** (your own Claude or ChatGPT sign-in) is spent only on its subscriber's own work, such as the Jobs and chats they start by hand, and it never enters a worker.
- **A session's tokens never leave the runner** in the arguments of a tool call: the runner masks them first.
- The runner's server address must be `https://`, or plain `http://` only to the same machine.

See [Sandbox and what a runner may do](../runners/sandbox.md) and [Model keys and machine logins](../runners/credentials.md).

## Telemetry and Audit record no content

**Telemetry** carries no secret and no content. Spans, logs and metrics carry ids, names, counts, durations and result kinds, never what a person typed or an agent wrote. A secret value, a header, a query string and an error message never reach it. A push notification carries only a sentence naming the kind of item that waits and the agent or workflow it is for, a count and an item id, never the Question's text.

:::self-hosted
No telemetry is sent unless you set `OTEL_EXPORTER_OTLP_ENDPOINT` (or a per-signal `OTEL_EXPORTER_OTLP_*_ENDPOINT`), and then only there. See [Telemetry and health](../self-hosting/telemetry.md).
:::

**Audit** is the managers' record of changes to the workspace: who changed what, when and how it ended. It holds ids, names, counts and amounts, never what an agent read or wrote. It is pruned after the number of days the organization owner sets (730 by default). See [Audit](../workspace/audit.md) and [Data retention](../workspace/retention.md).

## Sign-in and accounts

Each person can turn on two-factor sign-in, with an authenticator app and ten backup codes: see [Your account](../workspace/account.md#two-factor-sign-in). Nothing requires it.

:::self-hosted
The first account is made on the first visit with the setup code, once, and wrong codes are rate limited: see [Install with Docker Compose](../self-hosting/install.md#create-the-owner-account). The setup code also sets a new password for any account, from **Forgot password?**, turns its two-factor sign-in off and unlinks its identity providers, so whoever holds it can sign in as anyone: keep it as secret as the owner's password. Dispand terminates no HTTPS itself: the reverse proxy does, so serve it over HTTPS. See [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md).
:::

## Things to do

1. Give each agent only the tables and tools it needs.
2. Keep actions that send, delete or pay on **Ask before use**.
3. Use a runner you control, and prefer the container runner for agents that read outside text.
4. Delete a runner you no longer trust, and a tool you no longer use.
5. Read the Audit now and then.
