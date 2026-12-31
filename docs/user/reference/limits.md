---
title: Limits and defaults
description: Every limit and default in Dispand, for spending, files, tables, agents, tools, skills, runners and retention, and where each is changed.
sidebar:
  order: 1
---

This page lists the numbers you can run into, grouped by area. Each value holds in both editions, unless its section or the sentence after a table says it is for a self-hosted install or for app.dispand.com.

The last column says where a value is changed, starting from the account menu, and who may change it. "Fixed" means no screen or setting changes it: only a new version of Dispand does. Values that belong to other products, such as how long a Google or Microsoft sign-in lasts, the size of a cloud machine for a runner, or the versions of the software you run, are on the pages that use them.

## Spending and checkpoints

| What | Value | Changed in |
| --- | --- | --- |
| Monthly budget of the workspace | $50 | The account menu, then **Spending**, **Workspace budget** (managers) |
| Limit per Job | $5; a chat, and work on a person's own subscription, have none | The account menu, then **Spending**, in **Job limits and workspace settings** (managers). An agent or a trigger may set its own in its **Spending** section |
| Budget of an agent or a trigger | None, until a manager sets one for a day or a month | The account menu, then **Agents**, then the agent, then the **Settings** tab (for a trigger, the **Triggers** tab), in the **Spending** section (managers) |
| Stem's budget | $5 a day, set when Stem is made | The account menu, then **Agents**, then Stem, then the **Settings** tab, in the **Spending** section (managers) |
| An amount: a budget or a limit per Job | Up to $1,000,000, with up to two decimals | Fixed |
| Price of a model | Its list price; a model with no list price counts at the highest listed rate | The account menu, then **Spending**, in **Model prices** (managers) |
| A price you set | Dollars per million tokens, with up to six decimals, up to $1,000,000 | Fixed |
| Warning before the monthly budget is reached | One notice to managers once a month passes 80% of it | Fixed |
| Budget time zone | UTC until a manager sets one | The account menu, then **Spending**, in **Job limits and workspace settings** (managers) |
| Checkpoint | 100 Jobs from one root cause, from 1 to 100,000 | The account menu, then **Spending**, in **Job limits and workspace settings** (managers) |

See [Budgets and spending](../automate/budgets.md) and [Checkpoints and limits](../automate/checkpoints.md).

## Chats, Jobs and the Inbox

| What | Value | Changed in |
| --- | --- | --- |
| A chat completes after | 30 minutes without activity; a new message reopens it | Fixed |
| Message length | 100,000 characters | Fixed |
| Size of your messages to a running Job its agent hasn't read yet | 1 MB, each message counting for at least 1 KB (each is kept and held on a runner shared with other work, whatever its length); what it has read isn't limited | Fixed |
| Sessions working at once on a harness | 5, from 1 to 100; the rest queue | The account menu, then **Harnesses**, in the **Sessions at once** section (managers; the section shows once a harness exists) |
| A Question asked outside a conversation | 72 hours for each person asked, then the next; when nobody is left, the agent is told that nobody answered | Fixed |
| A Question asked in the chat itself | Waits with no time limit | Fixed |
| A Question from an agent that a conversation consulted | 72 hours, then it settles unanswered | Fixed |
| An Approval | Waits with no time limit | Fixed |
| Model calls in one turn of an agent on a model API | 50, then the agent asks whether it goes on (a consulted agent stops instead); Claude Code and Codex have no such count | Fixed |
| A proposal holds at most | 60 changes and 64 KiB | Fixed |
| Count on the **Inbox** row | Up to "99+" | Fixed |
| **Done** in the Inbox | The latest 100 Questions and Approvals, and the latest 100 notices | Fixed |
| Browser notifications | Items asked within 10 seconds of the first go out as one; a device that can't be reached is tried again after 1 minute, then twice as long each time, up to 1 hour | Fixed |
| Notices by e-mail | At most one an hour per workspace; a mail service that doesn't accept one within 15 seconds is tried again later | Fixed |

See [Chat with agents](../agents/chats.md), [Jobs](../automate/jobs.md), [Harnesses](../agents/harnesses.md), [When agents ask agents or people](../agents/asking.md), [The Inbox](../inbox/inbox.md) and [Notifications](../inbox/notifications.md).

## Agents and harnesses

| What | Value | Changed in |
| --- | --- | --- |
| Agent name | 100 characters | Fixed |
| Agent description | 2,000 characters | Fixed |
| **System prompt** | 100,000 characters | Fixed |
| Agents an agent may consult (**May consult**) | 50; with **Auto**, the first 50 by name that qualify | Fixed |
| People an agent may escalate to (**May escalate**) | 50; with **Auto**, the first 50 by name of the members with a profile | Fixed |
| Tools chosen for an agent itself, besides those its skills bring | 100 | Fixed |
| Tables an agent may be limited to (**Only these tables**) | 100 | Fixed |
| Text of **Your profile** | 1,000 characters | Fixed |
| Harness name | 100 characters | Fixed |
| **Max tokens (optional)** of a cloud harness | From 1 to 1,000,000 | The account menu, then **Harnesses**, then the harness (managers) |
| **Temperature (optional)** of an OpenAI-compatible harness | From 0 to 2 | The account menu, then **Harnesses**, then the harness (managers) |
| Stem's **Review the workspace** trigger | Mondays at 09:00, in the budget time zone Stem was made with; off by default | The account menu, then **Agents**, then Stem, then the **Triggers** tab |
| What the review counts as a signal | A Question or Approval open more than 3 days; a button pressed at least 4 times at the same hour within 14 days | Fixed |
| A suggestion of the review you declined | Not raised again for 30 days | Fixed |

See [Create and edit agents](../agents/agents.md), [When agents ask agents or people](../agents/asking.md), [Harnesses](../agents/harnesses.md) and [Stem](../agents/stem.md).

## Triggers

| What | Value | Changed in |
| --- | --- | --- |
| Trigger name | 100 characters | Fixed |
| Trigger **Instructions** | 100,000 characters | Fixed |
| Schedule, when you add one | `0 9 * * *`, every day at 09:00, in the budget time zone, or in your browser's time zone until a manager sets one | The trigger, on its agent's **Triggers** tab |
| **Day of the month** of a schedule | Up to the 28th | Fixed |
| Scheduler check | Every 15 seconds; the **System** page shows schedules and polls as stopped after 5 minutes without one | Fixed |
| Poll interval (**Every (minutes)**) | 5 minutes, from 1 to 1,440 | The trigger, on its agent's **Triggers** tab |
| Jobs a Table change, Poll or Webhook trigger starts in an hour (**At most, Jobs an hour**) | 60, from 1 to 1,000; the rest wait their turn | The trigger, on its agent's **Triggers** tab |
| Poll **Arguments (JSON)** | 16 KiB | Fixed |
| One item a poll finds | 256 KiB as JSON; a larger one is recorded and starts no Job | Fixed |
| Pages one poll reads | 20; the rest comes at the next poll | Fixed |
| Items waiting for one poll while automations are on hold | 1,000, then it stops reading until the release; the last page it read is kept whole | Fixed |
| **Gmail** poll preset | 50 threads a page | Fixed |
| **Gmail (on a runner)** poll preset | The 50 newest threads since the last poll; older ones start no Job | Fixed |
| **Microsoft 365 mail** poll preset | 25 messages a page | Fixed |

See [Triggers](../automate/triggers.md), [Gmail](../tools/gmail.md) and [Microsoft 365](../tools/microsoft-365.md).

## Workflows

| What | Value | Changed in |
| --- | --- | --- |
| Steps in a workflow | 50 | Fixed |
| Links between steps | 200 | Fixed |
| An agent step's **Prompt** | 100,000 characters | Fixed |
| An agent step's `result`, its last message | 200,000 characters, then cut, ending with "[truncated]" | Fixed |
| Values one step may be asked for (**Expected outputs**) | 100 | Fixed |
| Rows a **Find rows** data step takes | 20, from 1 to 100 | The step's **At most**, in the workflow editor |
| Filters in a data step | 20 | Fixed |
| Filters in a wait step | 20 | Fixed |
| A wait step's **Deadline** | 7 days, from 1 hour to 90 days | The step's **Deadline**, in the workflow editor |
| How far away a wait step's **Date and time** may be | 90 days | Fixed |
| Repeats of a **For each** loop | 20, from 1 to 100 | The step's **At most**, in the workflow editor |
| A loop's `results` | 1,000,000 characters | Fixed |

See [Workflows](../automate/workflows.md).

## Tables, memory and pages

| What | Value | Changed in |
| --- | --- | --- |
| Table and field names | 1 to 100 characters | Fixed |
| Fields per table | 200 | Fixed |
| Choices per single select field | 100 | Fixed |
| Text field | 10,000 characters | Fixed |
| Long text field | 100,000 characters | Fixed |
| URL field | 2,000 characters | Fixed |
| Filters and sorts of a table view | 20 filters and 3 sorts | Fixed |
| Rows shown in the grid | 100 at a time, then **Load more** | Fixed |
| Rows in a CSV or Excel download | 100,500 | Fixed |
| Rows and size of a CSV or Excel import | 5,000 rows, 10 MiB | Fixed |
| Time a table's total or a Number or Chart widget's figures may take | 5 seconds, then it is refused: filter the table to total fewer rows | Fixed |
| Groups in a Chart widget, or in a total an agent or a page asks for | The 200 with the most rows | Fixed |
| Rows offered when you edit a **Link to a row** cell | The first 100 of the table | Fixed |
| Rows an API read returns per page | 500 at most | Fixed |
| Memory entries per scope | 100 | Fixed |
| Memory entry name | 60 characters | Fixed |
| Memory entry path | A relative path ending in `.md`, at most 120 characters | Fixed |
| Memory entry description | 150 characters, one line | Fixed |
| Memory entry body | 8,000 characters | Fixed |
| Page title | 1 to 100 characters | Fixed |
| Built pages per workspace | 50 | Fixed |
| Widget pages per person in a workspace | 50 | Fixed |
| Versions kept of a built page | 20 | Fixed |
| Calls one open built page may make | 60 a minute | Fixed |
| Fields a Grid or Table widget shows | 20 | Fixed |
| Filters of a Number or Chart widget | 20 | Fixed |
| Rows a widget shows | Grid: the first 100; Table: 50 at a time, then **Load more** | Fixed |

See [Tables](../data/tables.md), [Memory](../agents/memory.md) and [Pages](../data/pages.md).

## Files

| What | Value | Changed in |
| --- | --- | --- |
| Size of one file | 10 MiB | Fixed |
| Files per message | 20 | Fixed |
| Files per **Files** cell | 20 | Fixed |
| Files one tool result keeps | 20; past it, none of them is kept | Fixed |
| Files a Job keeps in all, a chat's included | 100 files and 200 MiB | Fixed |
| A file attached to a message never sent | Kept 24 hours | Fixed |
| Unused files | Checked every hour, and removed once more than an hour old | Fixed |
| Files of a Job that no table and no message took | Removed one to two hours after the Job ends | Fixed |
| What a cloud harness reads of a file | Images up to 3.75 MB, PDFs up to 100 pages (counted in 5 seconds of processor time), text cut at 100,000 characters, that of a Word or Excel file included; per model call, 16 MiB of files and 300,000 characters of text | Fixed |
| Reading one Word or Excel file, as text for an agent or as rows to import | 20 seconds of processor time, 512 MB of memory (256 MB of it for the document itself) and 8 MB of text or rows; two files are read at once, the others wait their turn. A read the busy server can't finish within a minute is tried again later | Fixed |
| Files read for search | 4 every 15 seconds for the whole install, the oldest first | Fixed |
| What is kept of a file read for search | Its first 200,000 characters; for a PDF, of its first 300 pages | Fixed |
| Reading the text of one PDF for search | 20 seconds of processor time and 512 MB of memory (128 MB of it for the document itself). A read the busy server can't finish within a minute is tried again on a later pass, three times at most until the server restarts | Fixed |
| A search of documents by an agent | 20 files, best match first, with up to three passages of 300 characters each; 500 characters of words | Fixed |
| Files quota of the organization | Set by the organization owner | The account menu, then **Harnesses**, in the **Files** section (organization owner; the section shows once a harness exists) |

:::self-hosted
On a self-hosted install, the files quota is 10 GiB until the organization owner changes it, from 1 MiB to 1 TiB.
:::

See [Files](../data/files.md).

## Tools, skills and plugins

| What | Value | Changed in |
| --- | --- | --- |
| Tool name | 1 to 100 characters, unique in the workspace | Fixed |
| Tool address (URL) | 2,000 characters | Fixed |
| Headers per tool | 20, each value one line of at most 4,000 characters | Fixed |
| Actions a tool server may list | 200, in at most 64 pages | Fixed |
| Size of one action's schema | 64 KiB; a larger action is left out, named on the tool's page | Fixed |
| Waiting for a tool server's list of actions | 30 seconds | Fixed |
| Waiting for a tool call | 5 minutes | Fixed |
| Waiting for Microsoft's answer to a send or a draft | 45 seconds | Fixed |
| What a tool server may send in one listing or one call | 16 MiB | Fixed |
| Text of a tool result | 200,000 characters, then cut with "[truncated]" | Fixed |
| Finishing a tool's OAuth sign-in | 10 minutes after you start it | Fixed |
| Name of an MCP server in a runner's `config.json` | Letters, digits, `_` and `-`, up to 64 characters; not `dispand`, `job` or `job_tools` | Fixed |
| Skill name | 64 characters: lowercase letters, digits and hyphens | Fixed |
| Skill description | 1,024 characters | Fixed |
| Skill instructions | 100,000 characters | Fixed |
| **Required tools** of a skill | 20 | Fixed |
| Files in a skill package | 500 | Fixed |
| One file of a skill package | 2 MiB | Fixed |
| All files of a skill package | 8 MiB | Fixed |
| A path in a skill package | 255 characters and 10 segments | Fixed |
| A `SKILL.md` or agent file's frontmatter | 8,192 characters; 131,072 for all of a package's or a plugin's together | Fixed |
| Skills a CLI session takes | 50; the others are left out with a warning | Fixed |
| Skills a conversation may load | 50 | Fixed |
| Runner tools a CLI session takes | 20 | Fixed |
| Native plugins a CLI session takes | 20 | Fixed |
| A plugin may hold | 200 skills, 100 MCP servers and 100 agents | Fixed |
| Address a plugin gives an MCP server | 1,048,576 characters; one with a longer address isn't imported | Fixed |
| Fetching a Git source of plugins or skills | Cut at 60 seconds or 200 MiB | Fixed |
| A skill directory search | 8 queries, 8 results each, only skills with at least 100 installs | Fixed |
| Repositories a Job opens with GitHub's **checkout_repository** | 10 | Fixed |
| What one fetch of an opened repository brings | 1 GiB | Fixed |
| What a Job fetches from all its repositories | 2 GiB | Fixed |
| One fetch of an opened repository, to its last byte | 10 minutes | Fixed |
| One `git push` of a Job | 100 MiB, 1,000 new commits, no file over 100 MiB, all of it sent within 5 minutes | Fixed |
| Pushes a Job keeps staged for **publish_branch** | 10 branches; a new push to one of them replaces its staged push | Fixed |
| A file the **publish_branch** card flags as large | Over 10 MiB | Fixed |

See [Tools](../tools/tools.md), [Skills](../tools/skills.md) and [Plugins](../tools/plugins.md).

## Runners

| What | Value | Changed in |
| --- | --- | --- |
| Pairing code | Works once, expires after 10 minutes | Fixed |
| Runner name | 100 characters | Fixed |
| Sessions one runner holds at once | 1,000 | Fixed |
| Claude Code on a runner | 2.1.248 or later | Fixed |
| Codex on a runner | 0.166.0 or later; 0.167.0 or later for restricted sessions | Fixed |
| Node.js for a bare install | 26 or later | Fixed |
| `mcpServers` in a runner's `config.json` | 100 servers | Fixed |
| `allowedPlugins` in a runner's `config.json` | 100 records, each plugin name up to 64 characters | Fixed |
| Subscription enrollment challenge | Works once, expires after 10 minutes | Fixed |
| Subscription grant | 5 minutes, checked again before each model request | Fixed |
| Codex renewing a subscription sign-in | Stops after 3 failures in a row | Fixed |
| Backlog when Dispand can't be reached | 20,000 events or 32 MiB; past it, sessions end, and none starts until it drains below half | Fixed |
| Reconnecting | After a random wait that starts at 1 second and grows up to 30 seconds | Fixed |
| Runner ping | Every 25 seconds | Fixed |
| Stopping on SIGTERM or SIGINT | Turns go on for up to 5 minutes, then pause at a safe point; stopped at most 2 minutes later (a tool call still running is stopped, its effect unknown), at once with nothing running. Within 10 seconds without `DISPAND_RUNNER_DRAIN`, or at a second signal | Fixed |
| Container stop timeout | 8 minutes | `--stop-timeout` of its container, `stop_grace_period` in its `compose.yaml` |
| Claude Code install at the container runner's start | Waited for 20 seconds at most | Fixed |
| `cloud-init.sh` pulling the runner image | Tried again for up to 5 minutes | Fixed |
| A bare install's update | Checked for every 5 seconds; failed after 11 minutes | Fixed |

See [Add a runner](../runners/add.md), [Update a runner](../runners/update.md), [Runner configuration](../runners/config.md), [Use your Claude or ChatGPT subscription](../runners/subscriptions.md) and [Troubleshooting runners](../runners/troubleshooting.md).

## People, sign-in and Audit

| What | Value | Changed in |
| --- | --- | --- |
| Password | 8 to 128 characters | Fixed |
| A sign-in lasts | 7 days; using Dispand extends it, at most once a day | Fixed |
| Invitation link | Valid 7 days; an install without mail never e-mails it, you hand it over. Where an install does e-mail it, the invite dialog says so | Fixed |
| E-mail address of an invitation | 254 characters | Fixed |
| Audit rows | 50 at a time, then **Load more** | Fixed |
| The **System** page | Refreshes every 15 seconds | Fixed |

See [Your account](../workspace/account.md), [People and roles](../workspace/people.md), [Audit](../workspace/audit.md) and [System](../workspace/system.md).

## Read API

| What | Value | Changed in |
| --- | --- | --- |
| Calls with one access token | 600 an hour | Fixed |
| Rows of a table in one answer | 100, up to 500 | Fixed; each call sets its own with `limit` |

See [Read API](api.md).

## Data retention

The organization owner sets these in the account menu, then **People**, in the **Data retention** section. Each is a whole number of days from 1 to 3,650.

| What | Default |
| --- | --- |
| Days before a deleted person and their data are removed for good | 90 |
| Days Audit records and spending records are kept | 730 |
| Days run transcripts, row change values and polled items are kept | 90 |

Deleted people are purged once a day, at 03:00 on the server's clock. Audit rows, spending records and content are pruned every hour. A run's status, times, starter and token counts are kept for at least 730 days, even when the Audit period is shorter. See [Data retention](../workspace/retention.md).

:::self-hosted
## Self-hosted installs

| What | Value | Changed in |
| --- | --- | --- |
| Workspaces per install | 1; a second one is refused with "Self-hosted version is restricted to one workspace" | Fixed |
| Organization and workspace names on first setup | 120 characters each | Fixed |
| Setup code | At least 16 characters | `DISPAND_SETUP_CODE` |
| Wrong setup codes | After 5 from one address, that address is refused; after 20 in all, every code is refused. Both last 15 minutes from the first wrong code, and a restart clears the count | Fixed |
| `DISPAND_SECRET_KEY` | Exactly 32 bytes in base64 | Fixed |
| `/api/health` answers `stale` | When no scheduler check completed in the last 5 minutes | Fixed |
| Health check of the reference `compose.yaml` | Every 30 seconds; `unhealthy` after 3 failures in a row, with a 20-second grace at start | `healthcheck` in `compose.yaml` |
| App start retried | Every 5 seconds | Fixed |
| Idle connection kept by the app | 150 seconds | Fixed |
| Heartbeat of run and Question streams | Every 25 seconds, so the proxy's read timeout must be above 30 seconds | Fixed |
| Request body | 1 MiB; 11 MiB for file uploads and skills; about 268 MiB for the files a runner tool returns | Fixed |
| Shutdown grace period | 60 seconds: tool calls under way get up to 50 to finish, then requests up to 5 | `stop_grace_period` in `compose.yaml`; the 50 seconds are fixed |
| Processes in the app container | 256 | `pids_limit` in `compose.yaml` |
| Database connection that stops answering | The app exits after about 20 seconds; the lock of an app whose host died is free within about 15 seconds | Fixed |
| Metrics export | Every 60 seconds | `OTEL_METRIC_EXPORT_INTERVAL` |
| Example telemetry stack keeps | Metrics 30 days, traces 14 days | The files in `deploy/otel` |

A body over its cap gets a 413, and a body with no length (chunked) gets a 411. Your reverse proxy has to let the same sizes through: see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md). The example stack's alerts and their thresholds are in [Telemetry and health](../self-hosting/telemetry.md), and every variable with its default is in [Environment variables](../self-hosting/configuration.md).
:::

:::hosted
## On app.dispand.com

| What | Value | Changed in |
| --- | --- | --- |
| Workspaces in the organization | Basic: 1. Premium: 10. Enterprise, a custom plan arranged with sales: unlimited | The plan: the account menu, then **Billing** (organization owner) |
| Sign-up link | Valid 24 hours | Fixed |
| **Your name** when you sign up | 200 characters | Fixed |
| **Workspace name** of a new workspace | 120 characters | Fixed |

No plan limits people, agents, runners or Jobs. The owner can ask for a refund of the first payment within 14 days of it, and for a copy of the organization's content for 30 days after the subscription ends. app.dispand.com is backed up every night, and each backup is scheduled for deletion 31 days after it is made. See [Plans and billing](../workspace/billing.md), [Organizations and workspaces](../workspace/organizations.md) and [The hosted service](hosted-service.md).
:::

## When a limit is reached

Past a size or count limit on something you enter or upload, the app refuses it with a message that names the limit, for example "A message takes at most 20 files." A tool result's text and an agent step's `result` are cut instead, and end with "[truncated]". The rows that say "queue", "wait" or "left out" work as they say.
