---
title: Jobs
description: What a Job is, where to follow it, what its page shows, how a Job ends or is stopped, and what to do when one fails, and how to keep its input as a case.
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
- The agent's **Jobs** tab: each Job of the agent you may read, with the trigger that started it and, when it isn't yours, whose it is. A Job waiting on a consult shows "waiting on {agent}". The tab says "No Job yet" until a trigger fires.
- The account menu, then **Workflows**, then the **Runs** tab: the workspace's latest runs you may read, workflow runs and Jobs, whoever started them. See [Workflows](workflows.md).
- A Job card inside a chat, with **Open**. Once the Job ends, the card says the rows it changed ("3 rows created, 12 changed"), or "Changed nothing".

## The Job page

Select a Job to open its page. It shows:

- the status, when it started and how long it took ("still going" while it runs);
- who can read the conversation, when the Job is a conversation. **Continue in the chat** opens it again, or **Open in the chat** when you can read it but not continue it;
- the spend so far, its limit per Job and what holds it, if anything. See [Budgets and spending](budgets.md);
- **Stop**, on a Job that is yours, while it runs or waits;
- on a failure, the reason and **Acknowledge**;
- **What it did**: in each table, the rows created, changed and deleted, each tool action with how often it ran and how it ended, the questions and approvals it asked and how they were answered, memory written, files handed over in its chat, consults and refused calls. See [What it did](#what-it-did);
- **Consults** and **Consulted by**, each with **Open its Job**;
- **Files**, the files the Job handed over, each with **Download**. See [Files agents hand over](../data/files.md#files-agents-hand-over);
- **Keep as a case**, on a Job started by a poll, a webhook or a table change. See [Cases](#cases);
- the steps, each with **Outputs**, **System prompt**, a **Transcript** and **Questions**. A step that asked a person shows who it asked, and how many hops it went through.

On a manager's own Jobs, the page also shows the Job's [Audit](../workspace/audit.md) trail.

### What it did

Everyone who can read a Job sees **What it did**, read from the Job's own [Audit](../workspace/audit.md) rows. A change the Job had to ask its person for first, as a trial's changes do, counts under its approvals, not as a refused call, though Audit lists it as refused. What a tool did outside Dispand, such as a mail it sent, shows as a call, not as its effect. A write to your private memory shows only to you.

When a Job finishes having changed nothing (a file it handed over counts as a change), the block says "Finished without changing anything." This is not a warning: a poll item that needed nothing is normal. Your work, the agent's **Jobs** tab and **Runs** mark such a Job "Changed nothing". Conversations don't get this line. On Claude Code or Codex it says "No row changed and no tool action through Dispand." instead, because Dispand doesn't see what the CLI did in its own shell or through its runner's own tools.

In a chat, you can ask Stem what a Job did, such as "what did last night's Job do": it reads the same counts.

A Job that started before the Audit period of your [retention](../workspace/retention.md) settings says that not all of what it did is kept.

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
| failed | It ended with an error, was stopped, or finished without what its trigger's **Done when** asks for ("Finished, but its result isn't there"). The page shows the reason. |

A Job started by **Try it** on a trigger is tagged **Trial** in every list and on its page. See [Triggers](triggers.md).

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

## Cases

A case is the input of a Job kept so you can see how the agent does on it later, after you change the agent. Only a Job started by a **Poll**, a **Webhook** or a **Table change** trigger has an input to keep: a chat, a schedule or a button Job has none, and its page has no **Keep as a case**.

- **Keep as a case**, on the page of such a Job once it ends, opens a form. You can write a line under "What should a right result look like?". The form says "A case keeps a copy of this Job's input until {date}, when the Job's own content goes." A case never outlives its Job's content: when [retention](../workspace/retention.md) removes the content, the case goes with it. Once it has, the page says "This Job's input is no longer kept." and offers nothing.
- The agent's **Cases** tab lists them: each case's name (the input's title, or the first line of the delivery), your line, a link to the Job it was kept from, "Kept until {date}, when its Job's content goes." and **Delete**. An agent keeps at most 20 cases: "An agent keeps at most 20 cases: delete one first." Anyone who works in the workspace can keep, run and delete cases. Deleting a case that waits for its turn in a run stops that Job before it starts, and the next case goes on.
- **Run {n} cases** asks first: each case starts a Job with the agent as it is now, one at a time, and they cost about what that many Jobs cost. Each is a trial: nothing is changed for real. It stops at the first change it would make, or at the first question it would ask, and records what that was. A case whose trigger is gone, that takes another input now or that reads what the agent may no longer read is skipped, and the tab lists it.
- Each result sits beside the Job it was kept from, under **Then (Job of {date})** and **Now**. Each side shows the reply, its duration and its cost, and **Open the Job** for the Job of then. **Now** then says **It would have:** the change, for example "Create a row in Leads: Name, Email", or "It would have asked you: {question}", "Finished without changing anything.", or how it failed. A case waits as "Waiting", or "Waiting for the budget" while a [budget](budgets.md) holds it. Nothing is approved or applied from there, and the page of a case's own Job has no **Turn it on** or **Try once more**.

Cases run only on agents that use a model's API for now. On an agent that runs on a runner, **Run the cases** is off and says why: the agent's own tools act outside Dispand's checks there.

## Limits

A Job's spend is capped by its limit per Job ($5 by default; none for a chat) and by budgets, and a chain of Jobs pauses at a checkpoint. Every limit that applies to a Job, with where to change it, is in [Checkpoints and limits](checkpoints.md#every-limit-that-applies-to-a-job).
