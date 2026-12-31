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

A Job has a person: who wrote in the chat or pressed the button, or, for a schedule, a table change or a poll, the trigger's owner: whoever created it, until someone takes it over, however many people edit it. A chat, with the Jobs it consults, is private to its person until they share it. The Jobs of a [private trigger](triggers.md#private-triggers) are private to its owner, and can't be shared. Every other Job is the workspace's: every member can read it, except one that used a **Managers only** table, which only managers can read (see [Tables](../data/tables.md)). See [Private and shared conversations](../agents/conversations.md).

## Where to see Jobs

- **Your work** (open the account menu, then **Your work**): every run of yours in this workspace, newest first, including the Jobs of the triggers you own. It lists workflow runs, Jobs and chats, each with its status, its spend, when it started and how long it took. Select **Load more** for older ones.
- The agent's **Jobs** tab: each Job of the agent you may read, with the trigger that started it (**Manual**, **Scheduled for** a time, **Table change**, **Poll**, **Webhook**, **Consulted by another agent**, **Plugin changes** or **AI app**) and, when it isn't yours, whose it is. A Job waiting on a consult shows "waiting on {agent}". The tab says "No Job yet" until a trigger fires. Select **Load more** for older ones.
- The agent's **Record** tab: see [The agent's Record tab](#the-agents-record-tab).
- The account menu, then **Workflows**, then the **Runs** tab: the workspace's latest runs you may read, workflow runs and Jobs, whoever started them. See [Workflows](workflows.md).
- A Job card inside a chat, with **Open**. Once the Job ends, the card says the rows it changed ("3 rows created, 12 changed"), or "Changed nothing".

## The agent's Record tab

The **Record** tab, right after **Jobs**, counts the agent's Jobs week by week, for the last twelve weeks, newest first, in your time zone. A switch at the top shows **All triggers** or one trigger. Each week shows how many Jobs started, how many finished, failed or were stopped, the Approvals asked and refused, the Questions left unanswered, the median time from start to finish and the cost. A week with no Job says "No Jobs". Between weeks, a line says when the agent changed, so you can set a change beside the weeks around it: a new model or harness with the names of the model before and after, any other change as **Changed**, without saying which skill, tool or setting it was. To managers and the organization's owner, it can also say **Instructions changed**, or **Tools changed** for a tool's permissions.

Every member sees every Job it counts, whoever started it. Conversations aren't counted. It holds no score, no rate and no verdict: whether a Job did the right thing is on its page.

Select a count of Jobs, finished, failed or stopped to open the **Jobs** tab on those Jobs: the line "Filtered: …" names the status, trigger and week, and **Clear** shows every Job again.

## The Job page

Select a Job to open its page. It shows:

- the status, when it started and how long it took ("still going" while it runs);
- "Work waits for the runner Office-mac.", while the runner it needs isn't connected;
- who can read the conversation, when the Job is a conversation. **Continue in the chat** opens it again, or **Open in the chat** when you can read it but not continue it;
- the spend so far, its limit per Job and what holds it, if anything. See [Budgets and spending](budgets.md);
- **Stop**, on a Job that is yours, while it runs or waits;
- on a failure, the reason, **Acknowledge** and **Run again**. See [Run a failed Job again](#run-a-failed-job-again);
- "Outcome unknown", for each tool action whose answer was lost: the action, the tool and when. It may or may not have happened, such as a mail that may have been sent, so check the service before doing it again. Actions that only read get no such line. Until it is settled, the agent can't make that same call again: it checks the service itself, or asks you. In your Inbox, answer **It happened**, **It didn't happen: do it again** (the agent may make it once more, asking for approval as usual; nothing runs by itself) or **Don't do it again**. A Tool step of a workflow waits for that answer: "do it again" makes its call once more, and the other two fail the step and the workflow. If the tool's address or account changed since, it isn't made again: you are asked once more, with only **It happened** and **Don't do it again**;
- **What it did**: in each table, the rows created, changed and deleted, each tool action with how often it ran and how it ended, the questions and approvals it asked and how they were answered, memory written, files handed over in its chat, consults and refused calls. See [What it did](#what-it-did);
- **Consults** and **Consulted by**, each with **Open its Job**;
- **Helpers**, on Claude Code: the helpers the agent's CLI started inside the Job (its subagents). See [Helpers](#helpers);
- **Files**, the files the Job handed over, each with **Download**. See [Files agents hand over](../data/files.md#files-agents-hand-over);
- **Keep as a case**, on a Job started by a poll, a webhook or a table change. See [Cases](#cases);
- the steps, each with **Outputs**, **System prompt**, a **Transcript** and **Questions**. A step that asked a person shows who it asked, and how many hops it went through.

On a manager's own Jobs, the page also shows the Job's [Audit](../workspace/audit.md) trail.

### What it did

Everyone who can read a Job sees **What it did**, read from the Job's own [Audit](../workspace/audit.md) rows. A change the Job had to ask its person for first, as a trial's changes do, counts under its approvals, not as a refused call, though Audit lists it as refused. What a tool did outside Dispand, such as a mail it sent, shows as a call, not as its effect. A write to your private memory shows only to you.

When a Job finishes having changed nothing (a file it handed over counts as a change, and so does a tool call whose outcome was unknown, as it may have happened), the block says "Finished without changing anything." This is not a warning: a poll item that needed nothing is normal. Your work, the agent's **Jobs** tab and **Runs** mark such a Job "Changed nothing". Conversations don't get this line. On Claude Code or Codex it says "No row changed and no tool action through Dispand." instead, because Dispand doesn't see what the CLI did in its own shell or through its runner's own tools.

In a chat, you can ask Stem what a Job did, such as "what did last night's Job do": it reads the same counts.

A Job that started before the Audit period of your [retention](../workspace/retention.md) settings says that not all of what it did is kept.

### Helpers

On Claude Code and Codex, the agent can start helpers: subagents that work on part of the Job inside its session. A helper is part of its Job, not an agent of your workspace. It uses the Job's tools and asks the same approvals, its network is the Job's, and its cost counts in the Job's spending and budget. It ends with the Job.

Dispand sets no number limit on helpers: a Job's spending limit, time limit and the limits of its runner's container bound them. It also raises the CLIs' own limit on how many work at once (Codex's helpers, Claude Code's workflow agents) to 100. How deep helpers can start one another is up to the CLI. On a container runner, a Claude Code agent can also send a message to one of its helpers.

A helper can also work in the background while the agent goes on. A Job that runs without a conversation waits for its helpers still working before it ends; on Claude Code, the agent then reads what they found. The Job's limits apply while it waits: its time limit, spending limit and budget can pause or end it, and **Stop** ends it with its helpers.

The Job page lists them under **Helpers**, each with its state (**Running**, **Succeeded**, **Failed** or **Stopped**), what it was started for, how long it took, its model, how many tool calls it made and what it cost. A helper that another helper started is listed under it. Open a helper to read what it was asked (its first 8,000 characters) and, on Claude Code, the end of what it wrote (its last 20,000). A Codex helper in a container runner shows the name of its task instead of what it was asked, as Codex reports only that. Everyone who can read the Job can read its helpers. Audit has a row when each helper starts and ends, never what it was asked or wrote. A helper still running when its session or its Job ends shows as **Stopped**.

To stop one helper still running, select **Stop** on its row: the Job and its other helpers go on. Anyone who can stop the Job can stop its helpers, and Audit records who asked. A runner older than this version can't stop one helper alone: stop the Job instead.

When your [retention](../workspace/retention.md) settings remove a Job's content, its helpers go with it.

### Workflows

On a container runner, a Claude Code agent can run a workflow: a short script that starts several agents and gathers what they found. Its agents are part of the Job, like helpers: they use the Job's tools, ask the same approvals, and their cost counts in the Job's spending and budget.

- You're asked before each workflow, and the Approval shows its whole script. Choose "Remember this for this and all future runs" to let the agent's workflows run without asking (**Allow**) or to turn them off for the agent (**Deny**). **Remembered CLI permissions** on the agent's page lists that rule; remove it to be asked again. Either way, each call a workflow's agents make is checked and asked about like any other.
- A workflow runs only from the script given in its call: a saved workflow, a script file or a resumed run is refused.
- A Job that runs without a conversation waits for its workflows before it ends, as for background helpers, within the same limits.
- The Job page lists a workflow under **Helpers**, by its name, and its agents under it: each agent's state, what it was asked, its tool calls, how long it took and the start of its result. The CLI gives no tokens per agent, so an agent's cost isn't shown on its own: it counts in the Job's spending. **Stop** on the workflow stops it with its agents; an agent can't be stopped alone.
- A bare runner and a session on a person's own subscription don't offer workflows.

A Job that belongs to someone else opens read-only: "Read-only: this run belongs to {name}."

:::note
When your [retention](../workspace/retention.md) settings remove a Job's content, the page says so. What happened stays: the steps, the times, who or what started it and the token counts. The transcript and prompts are gone.
:::

## States

| State | Meaning |
| --- | --- |
| running | The agent is working. |
| waiting | The Job waits for an answer from a person or an agent (a [Question or Approval](../inbox/inbox.md) is open), or for a time, other Jobs, an event or a row. See [When a Job waits](#when-a-job-waits). |
| queued | It waits for a free session on its harness. See [Harnesses](../agents/harnesses.md). |
| paused | A budget, a limit per Job or a [checkpoint](checkpoints.md) holds it. The page says which. |
| succeeded | It finished. |
| failed | It ended with an error, was stopped, or finished without what its trigger's **Done when** asks for ("Finished, but its result isn't there"). The page shows the reason. |

## Proof

A Job's page shows a **Proof** block when there is something to show:

- **Checked by Dispand**: each check of its trigger's **Done when**, made by Dispand as the Job ended, passed or not, with its time. A command's check names the commit it ran on and its exit code, and **What the check wrote** shows the end of its output; while it runs it says **Checking** *branch*… While its agent corrects a failed check, it says **Correcting (try 2 of 3)** under it, as the Job lists do. A check the agent ran itself while it worked says so: it doesn't count. A Job accepted at the end of its tries shows **Accepted without proof by** *person* under its failed check, and one marked failed says so. See [Triggers](triggers.md).
- **Published commit** *sha* **to** *branch*: each branch the Job's **publish_branch** pushed to GitHub, with the commit it sent. Under it, **GitHub confirmed it has this commit** when Dispand read the branch back from GitHub after the push and found that commit; otherwise it says Dispand couldn't confirm it (GitHub didn't answer, or showed another commit). A Job from an imported workspace says its push came from the imported file, which Dispand didn't see. This is what the Job sent, not a check.
- **The agent says: …**: what the agent reports it checked (the tests it ran, their result), in muted text. These are the agent's own words: Dispand didn't check them, and they never make a Job succeed.

The Job lists say **Checked** for a Job whose checks all passed, **Checking…** while a command's check runs, and **Not checked** for one that has only the agent's words. Once retention removes a Job's content, its checks stay, and the agent's words, the commits it published (on its page, not the branches on GitHub) and a command's output go.

A Job started by **Try it** on a trigger is tagged **Trial** in every list, and its page opens with a banner saying it is a trial and that what you approve happens for real. See [Triggers](triggers.md).

In the sidebar's **Conversations**, chats show finer states, such as **Needs approval** or **Stopped**. See [Getting around](../get-started/navigation.md).

A chat Job completes by itself after 30 minutes without activity. Writing in the chat again reopens it.

## When a Job waits

An agent can pause its own Job with the `jobs_wait` tool, with a deadline of 7 days by default and 90 days at most:

- until a time;
- until other Jobs end (all of them, or the first one);
- until an event: a row of a table is created or changed, optionally only with given values, or a new item arrives on a webhook or poll trigger of the Job's own agent (for a poll, while the agent may still use its tool), one the trigger would start a Job for, optionally only one whose fields the trigger lists in **Fields agents may filter on** are, or aren't, given values ([Triggers](triggers.md#settings-of-a-trigger));
- until a row has given values.

While it waits, the Job holds no session of its harness and no place in its queue, so other Jobs can run.

- The step says "Waiting until {date}", "Waiting for 2 linked Jobs", "Waiting for an event" or "Waiting for a row to change", with "Until {date}", the deadline.
- When the time comes, the Jobs end, the event happens, the row has the values or the deadline passes, the agent is told in its transcript and its session goes on where it was. For an event or a row, it is told the row's values as that change left them, or the item. If retention already removed the change's or the item's values, it is told what happened, without them. Only a Job that trigger started is told an item's content: another Job or a chat of the agent is told only that an item arrived on the trigger, when, and its kind, and checks the result with its own tools. When its wait had filters, it is told only that an item meeting them arrived, never the values or which field matched. An item whose content retention already removed doesn't meet them. For an event, it is also told the wait's id, to pass as `since` in its next wait. Until a place is free on its harness, the step says "The wait is over. Waiting in the queue for a place to go on."
- Only what happens after the wait counts, and not what the Job itself changed. A row that already has the values doesn't wait at all. An agent can ask a new event wait to count also what came after an earlier one of the same Job, so nothing in between is missed and nothing is told twice.
- A deleted row ends a row wait: the agent is told so. Changes that delete rows don't count as events.
- If the earlier session can't be resumed by then, a new one goes on, told the conversation so far, and the transcript says so.
- The agent can wait only for Jobs, tables, rows and triggers it may read. If, when the wait is checked, one of them can no longer be read, was deleted or turned off, or a field its values name was deleted or changed so that its values no longer fit it, the wait can't be met: the agent is told so, without what happened to it. A wait for Jobs, an event or a row is checked again about every 10 minutes (later when many are due at once), so this doesn't wait for its deadline.
- A workspace holds at most 1,000 waits at once. Stem in a connected AI app never waits, and a conversation's messages are no event to wait for.
- Whoever may stop the Job sees two buttons beside the line, except that a Job running on a person's own subscription shows them to that person only:
  - **Go on now** ends the wait at once, with no confirmation: the agent is told that a person had it go on, and decides what to do.
  - **Change deadline** opens a dialog to pick a **New deadline**, between now and 90 days after the wait began. Choose **Save deadline**. For a wait until a time, that time is the deadline.
  - If the wait ended meanwhile, the page says "This wait just ended, so nothing changed."
- A chat waits too. The card under the agent's last answer shows the line and "Send a message to end the wait.": your next message ends the wait, and the agent is told why before it reads your message.
- **Stop** ends the wait with the Job.
- A manager can turn off **Can wait before going on** on the agent's settings, under its tools: its Jobs and chats are then no longer offered `jobs_wait`. Turning it off doesn't end waits already open. A setup export carries it.

An agent with a GitHub tool can also wait for a pull request with **wait_for_pull_request**: for its checks, for a review or comment, or for it to merge ([Tools](../tools/tools.md#pick-a-tool-from-the-catalog)). It is a wait like the ones above: the same deadline, line, **Go on now**, **Change deadline**, message in a chat and **Stop**. Its line says "Waiting for the checks on pull request #{number}", "Waiting for reviews on pull request #{number}" or "Waiting for pull request #{number} to merge".

The Audit records each wait, its end (with who ended it) and each deadline change, by ids only.

## Add context to a Job

While a Job that runs for you is running or waiting, its page has **Add context for this Job**: write what the agent should know and select **Send**. A Job runs for you when you started it, or when its trigger or schedule is yours.

- The agent reads it at its next turn. A Job waiting with `jobs_wait` keeps waiting: the agent reads your words once the wait ends (use **Go on now** to end it sooner).
- It answers no Approval or Question, and lifts no hold, budget, checkpoint or stop: a held Job reads it when it goes on.
- It stays in the Job's record as your message, and the workspace's [Audit](../workspace/audit.md) records that you added to it, never your words.
- Send as many as you like. Only what the agent hasn't read yet is bounded, to 1 MB, each message counting for at least 1 KB: past it, a new message is refused with "Wait until the agent has read your last messages, then send this one." Nothing stops meanwhile.

Anyone else who can read the Job sees it live and reads why they can't add to it: "Only Maya can add to this Job: it runs for them.", or, for a manager, "...: it runs on their subscription." when it spends that person's own plan. A conversation takes messages in its own chat instead. You can also open a running Job from the sidebar: choose its agent in the menu above your conversations (see [Getting around](../get-started/navigation.md#conversations)).

Once a Job ended, **Continue in a conversation** opens a new chat with its agent, its message started with a link to the Job. Nothing starts until you send it.

If the Job ended before its agent took a message of yours, its page lists that message under **Not read: the Job ended first**, and **Continue in a conversation** puts it in the new chat's message after the link, so you don't type it again. A message the Job received during its agent's last reply, but stopped before taking, can still count as read and not appear there.

## Stop a Job

- **Stop response**, in the chat, interrupts the agent's current turn. The conversation stays open, and the Job goes on.
- **Stop** on the Job's page ends the whole Job. Select **Stop this run** to confirm, or **Keep it going**. Its open steps fail with "Stopped.", its waiting Questions and Approvals expire and its sessions end. A [Done when](triggers.md) check still running on a runner stops too, unless the runner needs an update, where it runs on until its time limit and its result is ignored. What it did so far stays.
- **Stop** shows to the Job's person: your chats, your button presses, and the Jobs of the triggers you own. A manager of the workspace also stops a colleague's Job, but not a chat or a Job a chat consulted: only their person stops those. A workflow run is stopped by its person too, or by a manager once that person can no longer open the workspace.
- A paused Job held by a budget can be stopped from **Spending**, with **See what waits**. See [Budgets and spending](budgets.md#stop-what-waits).
- A [checkpoint](checkpoints.md) lets you stop all the Jobs of one root cause at once with **Stop this work**.
- A limit per Job lets you stop the Job from the Inbox with **Stop this Job**.

To stop a trigger from starting more Jobs and keep what arrives, [put it on hold](triggers.md#put-a-trigger-on-hold). To lose what arrives, turn **Enabled** off in the trigger's settings (for a schedule, turn **Off** on): poll items, webhook deliveries and table changes that wait are refused then, and never start a Job. See [Triggers](triggers.md#settings-of-a-trigger).

## When a Job fails

A failed Job shows its reason on its page. A failure of your own Job also reaches your Inbox; repeated failures of one schedule, table change or poll trigger show as one item. A stopped Job doesn't reach it. Select **Acknowledge** to clear it: it leaves your Inbox and the Job stays failed. The Job's person can always acknowledge it. The organization owner and managers can also acknowledge failed Jobs of agents that they can read: not of workflows, and not of another person's private conversation.

### Run a failed Job again

A failed Job of a schedule, a button, a poll, a webhook or a table change can run again once. Whoever can acknowledge it can run it again. Select **Run again** on its page:

1. If the failed Job already changed something, the page lists it under "Running it again may do this twice:". When what it did can't all be shown (its oldest Audit rows are gone, it can't be read now, it ran on a CLI, whose own shell isn't seen, or it consulted another agent, whose changes are that agent's Job's), the page says so instead. Select **Run it again** to go on, or **Keep it as it is**.
2. A new Job of the same trigger starts from the same input: the same scheduled time, poll item, webhook delivery or table change. It uses the agent as it is now. Its page opens.

The failure is acknowledged at the same time. The new Job is the failed Job's person's. It uses their own subscription only when they select **Run again** themselves. Each Job links to the other: **Run again: open the new Job** and **Runs again a failed Job: open it**.

It counts toward the trigger's Jobs per hour. It isn't one of a poll item's automatic tries. A Job can't run again when it was stopped, when it is a chat or a trial, when its trigger is off, deleted or now takes another input, when its agent can no longer read that input, when retention removed it, while a budget holds its trigger, or when its poll item is tried again by itself or was handled by another Job since. The page says which.

Frequent reasons are the ones a runner reports, such as a CLI that is too old or not signed in. They come with the command to run. See [Troubleshooting runners](../runners/troubleshooting.md).

## Cases

A case is the input of a Job kept so you can see how the agent does on it later, after you change the agent. Only a Job started by a **Poll**, a **Webhook** or a **Table change** trigger has an input to keep: a chat, a schedule or a button Job has none, and its page has no **Keep as a case**.

- **Keep as a case**, on the page of such a Job once it ends, opens a form. You can write a line under "What should a right result look like?". The form says "A case keeps a copy of this Job's input until {date}, when the Job's own content goes." A case never outlives its Job's content: when [retention](../workspace/retention.md) removes the content, the case goes with it. Once it has, the page says "This Job's input is no longer kept." and offers nothing.
- The agent's **Cases** tab lists them: each case's name (the input's title, or the first line of the delivery), your line, a link to the Job it was kept from, "Kept until {date}, when its Job's content goes." and **Delete**. An agent keeps at most 20 cases: "An agent keeps at most 20 cases: delete one first." Anyone who works in the workspace can keep, run and delete cases. Deleting a case that waits for its turn in a run stops that Job before it starts, and the next case goes on.
- **Run {n} cases** asks first: each case starts a Job with the agent as it is now, one at a time, and they cost about what that many Jobs cost. Each is a trial: nothing is changed for real. It stops at the first change it would make, the first note it would leave you or the first question it would ask, and records what that was. A case whose trigger is gone, that takes another input now or that reads what the agent may no longer read is skipped, and the tab lists it.
- Each result sits beside the Job it was kept from, under **Then (Job of {date})** and **Now**. Each side shows the reply, its duration and its cost, and **Open the Job** for the Job of then. **Now** then says **It would have:** the change, for example "Create a row in Leads: Name, Email", or "It would have asked you: {question}", "Finished without changing anything.", or how it failed. A case waits as "Waiting", or "Waiting for the budget" while a [budget](budgets.md) holds it. Nothing is approved or applied from there, and the page of a case's own Job has no **Turn it on** or **Try once more**.

Cases run only on agents that use a model's API for now. On an agent that runs on a runner, **Run the cases** is off and says why: the agent's own tools act outside Dispand's checks there.

## Limits

A Job's spend is capped by its limit per Job ($5 by default; none for a chat) and by budgets, a chain of Jobs pauses at a checkpoint, and an agent on a model API asks before it goes past 50 model calls in one turn. Every limit that applies to a Job, with where to change it, is in [Checkpoints and limits](checkpoints.md#every-limit-that-applies-to-a-job).
