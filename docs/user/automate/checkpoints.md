---
title: Checkpoints and limits
description: A checkpoint pauses work after 100 Jobs from one cause and asks whether it goes on. How to answer it, change the number, and every limit that applies to a Job.
sidebar:
  order: 3
---

Agents can start work that starts more work: a schedule that fires an agent whose result changes a table that fires another agent. A checkpoint stops that from running away. After a set number of Jobs from one root cause, the work pauses and a person decides whether it goes on.

## How a checkpoint works

Every [Job](jobs.md) has a root cause: what began the chain. The cause is one of:

- a start by you (a **Start** press, a form on a page, or a page an agent built);
- a message in a chat;
- a schedule;
- a change to a table made by a person or a workflow;
- an item found by a poll.

Dispand counts the Jobs of each cause. Jobs that agents start through each other (a consult, a trigger that fires on another agent's Job, or one that fires on a row a Job changed) count toward the cause that began the chain.

When the count reaches the workspace's checkpoint, which is **100 Jobs** by default, that cause pauses. Its Jobs stop before their next turn (a turn under way finishes), and the table changes it caused wait. An Approval asks whether it goes on. Nothing is lost while it waits.

Workflow runs are not counted: they have no root cause.

## Answer a checkpoint

The Approval names the cause, how many Jobs it led to and since when, and lists the agents involved ("Agents: ..."). For example: "Your message in a chat has led to 100 Jobs since {date}. It is paused until you say whether it goes on."

It goes to the person of the Job that reached the checkpoint (see [Jobs](jobs.md#what-makes-a-job)). If that person can no longer open the workspace, it goes to the agent's creator, and otherwise to the organization owner. A checkpoint in a chat shows in the chat too. It appears in your [Inbox](../inbox/inbox.md), and as a browser notification if you turned them on (see [Notifications](../inbox/notifications.md)).

You have three answers:

- **Go on**: the work continues until the next checkpoint, which comes after another full count.
- **Don't ask again for this goal**: the work continues and this cause is never paused again.
- **Stop this work**: every Job of this cause stops for good. The table changes that waited are dropped without starting a Job; the row values already written stay as they are. Any new Job of this cause is refused with "Stopped at a checkpoint."

Once answered, the Inbox keeps the item as "Went on", "Went on, without asking again" or "Stopped".

## Change the checkpoint

Only managers change it.

1. Open the account menu, then **Spending**.
2. Select **Job limits and workspace settings**, then find **Checkpoint**.
3. Type the number in "Ask every ... Jobs": a whole number from 1 to 100,000.
4. Select **Save**.

Raising the number lets agents do more before anyone is asked. A member sees the value as "Ask every {n} Jobs". An agent that wants a different value can only propose it: a person who manages the workspace approves the proposal first. See [Stem](../agents/stem.md).

## When an agent makes many model calls

An agent on a model API (a harness with an API key, not Claude Code or Codex) asks before it goes past **50 model calls** in one turn, that is since its last message from you or its start. The Job waits, and an Approval says how many calls it made and what the Job spent so far, for example: "The agent has made 50 model calls in this turn and spent $0.84 so far. It waits until you say whether it goes on."

It goes to the same person as a checkpoint's Approval, in the chat for a chat, and waits with no time limit. You have two answers:

- **Go on**: the agent continues where it was, and asks again after another 50 calls.
- **Stop this Job**: the Job ends as if you had stopped it from its page. In a chat the button reads **Stop this turn**: the turn ends and the chat waits for your next message. Sending a message instead also ends the turn, and the agent reads your message next.

A Job that another agent consulted doesn't ask, since that agent waits on it: it fails with "The agent made too many tool calls in one turn.", and the agent that consulted it goes on without its answer. The number is fixed.

## Every limit that applies to a Job

A Job is bounded in several ways, each with its own place to change it:

| Limit | Default | Range | Where to change it |
| --- | --- | --- | --- |
| Checkpoint | 100 Jobs per cause | 1 to 100,000 | **Spending**, **Job limits and workspace settings**, **Checkpoint** |
| Limit per Job | $5 (none for a chat) | up to $1,000,000 | **Spending**, or the agent's or trigger's **Spending** section |
| Monthly budget of the workspace | $50 | none, or up to $1,000,000 | **Spending**, **Workspace budget**, **Edit recurring budget** |
| Budget of an agent or a trigger | none (Stem: $5 a day) | per day or per month | The agent's or trigger's **Spending** section |
| Jobs an hour for a **Table change** or **Poll** trigger | 60 | 1 to 1000 | The trigger's settings |
| Model calls in one turn, on a model API | 50, then the agent asks whether it goes on | fixed | not configurable |
| Files kept by a Job | 100 files, 200 MiB | fixed | not configurable |
| Idle time of a chat | 30 minutes | fixed | not configurable |

Spending limits are explained in [Budgets and spending](budgets.md), and the trigger limits in [Triggers](triggers.md). The whole list is in [Limits and defaults](../reference/limits.md).
