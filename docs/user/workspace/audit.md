---
title: Audit
description: The record of what your agents and people did in a workspace, with filters, trace ids and retention. Managers only.
sidebar:
  order: 3
---

**Audit** is the workspace's record of what happened: who did what, when, on what, and how it ended. It holds ids, names, counts and amounts. It never holds what an agent read or wrote.

## Who sees it

Managers and the organization owner. Open the account menu, then **Audit**. Members don't see the entry, and a member who opens the address sees "Only the workspace’s managers see this page." An agent whose Jobs may **Change tables and fields** can read it too through its tools, without the rows about tables it doesn't work on, and without people's sign-ins, sign-outs, password changes and resets, and two-factor sign-in turned on or off.

## What it records

Each row names an actor, an action, what it was about, and how it ended (**Done**, **Refused** or **Failed**). Rows are listed newest first, 50 at a time: choose **Load more** for the next 50. When nothing was recorded yet, the page says "Nothing recorded yet".

The actions are grouped in families, which are also the options of the **What** filter:

| Family | Examples |
| --- | --- |
| **Jobs** | Job created, queued, started, waiting for an answer, paused at a budget or its limit per Job, or while its runner restarted, its session ended to move the workspace, finished, failed, reopened; conversation settings changed. A Job's wait records how its filters compare (is, is not), never the fields they name or their values. |
| **Checkpoints** | Checkpoint reached and answered. |
| **Questions and Approvals** | Question asked, answered, expired, moved to the next person. |
| **Consults** | Agent consulted, consult ended. |
| **Conversations** | Conversation shared with the workspace or no longer shared; setup steps ticked, unticked or declined; setup taken out of the Inbox. |
| **Dispand tool calls** | Every Dispand tool a Job called, refusals included. |
| **Tool actions** | Every action of an agent's tools and how it ended; an action whose answer was lost, so nobody knows whether it happened, and who settled it and how; tools changed, signed in to an account, or moved to another runner. |
| **Polls** | Each poll, with the number of new items it found. |
| **Row changes** | Changes to rows of primitive tables, by a person or a Job: the table, the operation and how many fields changed, never the values. |
| **Tables** | Rows imported into a table; a table made managers only, or opened to everyone again. |
| **Memory writes** | Writes to memory. |
| **Agents** | Agents changed or deleted. |
| **Harnesses**, **Skills** | Harnesses or skills changed. |
| **Triggers** | Triggers created, changed or deleted, with how many fields agents may filter on when they change, never their names. |
| **Pages** | Pages renamed, deleted or put back to an earlier version; changes made from a page. |
| **Plugin changes** | Plugin changes decided; native plugins granted, approved, requested or removed. |
| **Workspace access** | Invitations issued, revoked and accepted; access given and removed; removal from the organization; ownership transfers; people deleted, purged and restored; runners registered, renamed and revoked, and their access changed; a stopping runner's wait cut short; harnesses moved to another runner; personal subscriptions enrolled and ended; data retention changed; strict permissions switched on or off; automations put on hold and released; the workspace held, exported, loaded from a copy and released; the checkpoint or the files limit changed, with the values before and after; content removed by retention; workspace teams created, changed, renamed and deleted, a permission given to or taken from a team ("Gave the workspace team Members Install plugins"), and people added to or removed from Admins. |
| **Profile** | "Profile updated"; signed in, signed out, changed their password; a password reset with the setup code; two-factor sign-in turned on or off, by the person (`self`) or the organization owner (`owner`); "Identity provider linked" and "Identity provider unlinked", with the provider. |
| **Audit downloads** | Each time a manager downloads the Audit, with the number of rows. |
| **Budgets** | Changes to budgets, limits per Job, prices and the time zone; a workspace budget 80% spent; a budget or a limit per Job reached and answered; paused work stopped, dropped or resumed. |
| **Access tokens** | Access token made, revoked, or ended with its person's access. |
| **Other versions** | What another version of Dispand recorded in a workspace loaded from a copy, under the name it had there. |

Actors read as **You** for you, the person's name for others, **A former member** for a person purged after deletion, the agent's name or **A deleted agent**, or **Scheduler** for what Dispand did on its own schedule.

## Filter

Above the list, combine these filters (the lists start at **Any**):

- **Who**: **A person**, **An agent's Job**, **An agent, unattended** or **Scheduler**.
- **Person**: **Everyone**, or one of the workspace's people, to see only what they did. Former members aren't listed, but a saved link to one shows them as **A former member**.
- **Agent**.
- **What**: a family of actions.
- **On what**.
- **How it ended**: **Done**, **Refused** or **Failed**.
- **From** and **To**: a range of days.

The filters live in the page address, so you can share a filtered view with another manager.

The page of a Job you started also shows an **Audit** section with that Job's rows, if you manage the workspace.

## Download

Next to the filters, **Download** offers **CSV (for spreadsheets)** and **JSON Lines (for other systems)**. The file holds the rows the filters keep, **Person** included, newest first, and is made in your browser. While it is prepared the page says "Preparing the download…", then "Downloaded 120 rows."

Both files have the same columns, in every language: `time_utc`, `actor_kind`, `actor_name`, `action`, `resource_kind`, `resource_id`, `result` and `trace_id`. Times are UTC. `action` is the code Dispand stores, for example `profile.signedIn`. The CSV is UTF-8 with a byte-order mark; a name with `=`, `+`, `-`, `@`, a tab or a line return at its start, or right after a `;` or a line break, gets a `'` in front of it so a spreadsheet doesn't run it. The file is named `audit-`, the workspace's name, the day (UTC) and `.csv` or `.jsonl`.

A file holds at most the newest 10,000 rows. When more match, its name ends in `-newest-10000` and a message stays above the list until you dismiss it: narrow the filters to get the rest. When no row matches, nothing is downloaded and the page says so. If your session ended, sign in again and download again.

Each download that gave rows is itself recorded, as "Downloaded the Audit" with the number of rows, never what the filters were.

## Trace ids

A row recorded inside a trace shows **Trace** and the trace id. The copy button beside it copies the id.

:::self-hosted
To look a trace up in your tracing tool, set `DISPAND_TRACE_URL` to where a trace opens there: an `http(s)` URL with `{traceId}` in it, for example `https://traces.example.com/trace/{traceId}`. The server refuses to start if the value isn't an `http(s)` URL containing `{traceId}`. Set, each trace id links there. Unset, the page shows the id to copy. See [Environment variables](../self-hosting/configuration.md) and [Telemetry and health](../self-hosting/telemetry.md).
:::

## How long rows are kept

730 days by default. The organization owner sets it from 1 to 3,650 days under [Data retention](retention.md); rows older than the setting are deleted every hour, and spending records older than it go with them, unless a pending item is tied to one. Agents can't read or change that setting, so only the owner can shorten it.

## Jobs in private conversations

A manager who can't open a Job's private conversation sees its id without a link, with the words "a private conversation" beside it. See [Private and shared conversations](../agents/conversations.md).

Rows about someone else's [private trigger](../automate/triggers.md#private-triggers) or [private agent](../agents/agents.md#private-agents) aren't listed, even to a manager.

Rows about someone else's Private runner or harness are listed only to them and to whoever has **Oversee private items**, as the Runners and Harnesses pages show them. So is who registered a runner or harness: the row that registered it shows only to that person and to whoever has **Oversee private items**.

Reading the names in a Job's rows takes access to each restricted item the Job used. Without it, the rows are still listed, and each name in them shows as "A restricted item".
