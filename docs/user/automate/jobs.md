---
title: Jobs
description: What a Job is, where to follow it, what its page shows, how a Job ends or is stopped, and what to do when one fails.
sidebar:
  order: 2
---

A Job is one piece of an agent's work. Something starts it, the agent works on it with its [harness](../agents/harnesses.md), and it ends as succeeded or failed. Each Job belongs to one agent.

## What makes a Job

- A fire of one of the agent's [triggers](triggers.md): a new **Chat** conversation, **Start** on a **Button** (or its form on a [page](../data/pages.md)), a **Schedule**, a **Table change** or a **Poll** item.
- A consult: another agent asks this one a question. See [When agents ask agents or people](../agents/asking.md).
- A page an agent built that starts the agent while you have it open.
- Stem gets a Job when you let it deal with a [plugin](../tools/plugins.md) update's conflicts.

Every Job has a root cause: a start by you, a message in a chat, a schedule, a table change or a poll item. [Checkpoints](checkpoints.md) count Jobs by root cause. Jobs that agents start through each other, such as a consult, count toward the cause that began the chain.

A Job has a person: who wrote in the chat or pressed the button, or, for a schedule, a table change or a poll, the trigger's owner: whoever created it, until someone takes it over, however many people edit it. A chat, with the Jobs it consults, is private to its person until they share it. Every other Job is the workspace's: every member can read it. See [Private and shared conversations](../agents/conversations.md).

## Where to see Jobs

- **Your work** (open the account menu, then **Your work**): every run of yours in this workspace, newest first, including the Jobs of the triggers you own. It lists workflow runs, Jobs and chats, each with its status, its spend, when it started and how long it took. Select **Load more** for older ones.
- The agent's **Jobs** tab: each Job of the agent you may read, with the trigger that started it (**Manual**, **Scheduled for** a time, **Table change**, **Poll**, **Webhook**, **Consulted by another agent**, **Plugin changes** or **AI app**) and, when it isn't yours, whose it is. A Job waiting on a consult shows "waiting on {agent}". The tab says "No Job yet" until a trigger fires. Select **Load more** for older ones.
- The agent's **Record** tab: see [The agent's Record tab](#the-agents-record-tab).
- The account menu, then **Workflows**, then the **Runs** tab: the workspace's latest runs you may read, workflow runs and Jobs, whoever started them. See [Workflows](workflows.md).
- A Job card inside a chat, with **Open**.

## The agent's Record tab

The **Record** tab, right after **Jobs**, counts the agent's Jobs week by week, for the last twelve weeks, newest first, in your time zone. A switch at the top shows **All triggers** or one trigger. Each week shows how many Jobs started, how many finished, failed or were stopped, the Approvals asked and refused, the Questions left unanswered, the median time from start to finish and the cost. A week with no Job says "No Jobs". Between weeks, a line says when the agent changed, so you can set a change beside the weeks around it: a new model or harness with the names of the model before and after, any other change as **Changed**, without saying which skill, tool or setting it was. To managers and the organization's owner, it can also say **Instructions changed**, or **Tools changed** for a tool's permissions.

Every member sees every Job it counts, whoever started it. Conversations aren't counted. It holds no score, no rate and no verdict: whether a Job did the right thing is on its page.

Select a count of Jobs, finished, failed or stopped to open the **Jobs** tab on those Jobs: the line "Filtered: …" names the status, trigger and week, and **Clear** shows every Job again.

## The Job page

Select a Job to open its page. It shows:

- the status, when it started and how long it took ("still going" while it runs);
- who can read the conversation, when the Job is a conversation. **Continue in the chat** opens it again, or **Open in the chat** when you can read it but not continue it;
- the spend so far, its limit per Job and what holds it, if anything. See [Budgets and spending](budgets.md);
- **Stop**, on a Job that is yours, while it runs or waits;
- on a failure, the reason and **Acknowledge**;
- **Consults** and **Consulted by**, each with **Open its Job**;
- the steps, each with **Outputs**, **System prompt**, a **Transcript** and **Questions**. A step that asked a person shows who it asked, and how many hops it went through.

On a manager's own Jobs, the page also shows the Job's [Audit](../workspace/audit.md) trail.

A Job that belongs to someone else opens read-only: "Read-only: this run belongs to {name}."

:::note
When your [retention](../workspace/retention.md) settings remove a Job's content, the page says so. What happened stays: the steps, the times, who or what started it and the token counts. The transcript and prompts are gone.
:::

## States

| State | Meaning |
| --- | --- |
| running | The agent is working. |
| waiting | The Job waits for an answer from a person or an agent. A [Question or Approval](../inbox/inbox.md) is open. |
| queued | It waits for a free session on its harness. See [Harnesses](../agents/harnesses.md). |
| paused | A budget, a limit per Job or a [checkpoint](checkpoints.md) holds it. The page says which. |
| succeeded | It finished. |
| failed | It ended with an error, or was stopped. The page shows the reason. |

In the sidebar's **Conversations**, chats show finer states, such as **Needs approval** or **Stopped**. See [Getting around](../get-started/navigation.md).

A chat Job completes by itself after 30 minutes without activity. Writing in the chat again reopens it.

## Stop a Job

- **Stop response**, in the chat, interrupts the agent's current turn. The conversation stays open, and the Job goes on.
- **Stop** on the Job's page ends the whole Job. Select **Stop this run** to confirm, or **Keep it going**. Its open steps fail with "Stopped.", its waiting Questions and Approvals expire and its sessions end. What it did so far stays.
- **Stop** shows only to the Job's person: your chats, your button presses, and the Jobs of the triggers you own. Nobody else stops it from its page, managers included.
- A paused Job held by a budget can be stopped from **Spending**, with **See what waits**. See [Budgets and spending](budgets.md#stop-what-waits).
- A [checkpoint](checkpoints.md) lets you stop all the Jobs of one root cause at once with **Stop this work**.
- A limit per Job lets you stop the Job from the Inbox with **Stop this Job**.

To stop a trigger from starting more Jobs, turn **Enabled** off in the trigger's settings (for a schedule, turn **Paused** on). See [Triggers](triggers.md).

## When a Job fails

A failed Job shows its reason on its page. A failure of your own Job also reaches your Inbox; repeated failures of one schedule, table change or poll trigger show as one item. A stopped Job doesn't reach it. Select **Acknowledge** to clear it: it leaves your Inbox and the Job stays failed. The Job's person can always acknowledge it. The organization owner and managers can also acknowledge failed Jobs of agents that they can read: not of workflows, and not of another person's private conversation.

Frequent reasons are the ones a runner reports, such as a CLI that is too old or not signed in. They come with the command to run. See [Troubleshooting runners](../runners/troubleshooting.md).

## Limits

A Job's spend is capped by its limit per Job ($5 by default; none for a chat) and by budgets, and a chain of Jobs pauses at a checkpoint. Every limit that applies to a Job, with where to change it, is in [Checkpoints and limits](checkpoints.md#every-limit-that-applies-to-a-job).
