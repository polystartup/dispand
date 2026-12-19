---
title: Budgets and spending
description: See what your agents spend, and cap it with a monthly workspace budget, agent and trigger budgets, a limit per Job and per-model prices.
sidebar:
  order: 4
---

Agents spend money on your model keys, on a cloud harness or through a CLI on a runner. Dispand estimates that spend and pauses work when a limit is reached. Everyone in the workspace can read the **Spending** page. Only managers change it.

The numbers are estimates: "Estimated from each model's price. Your provider's bill may differ."

## Defaults

| Limit | Default |
| --- | --- |
| Monthly budget of the workspace | $50 |
| Limit per Job | $5; none for a chat or work on a person's own subscription |
| Budget of Stem | $5 a day |
| Budget of any other agent or trigger | none |
| Budget time zone | UTC until a manager sets one |
| [Checkpoint](checkpoints.md) | 100 Jobs |

Amounts are in US dollars, with up to two decimals, up to $1,000,000.

## The Spending page

Open the account menu, then **Spending**. It shows:

- The current month, headed with its name: what the workspace spent since the month began, against its budget, and when it resets. Without a budget it says so: only the limit per Job and any agent or trigger budgets cap the spend.
- **By agent** and **By harness and model**: where the spend went, with tokens in (cached) and out.
- **Budgets**: one row per budget (the workspace, each agent and each trigger that has one), with its period, spend, limit and state. A budget that is reached shows "Reached" and when it resumes.
- **Limits per Job**: the workspace default and each agent or trigger that has its own, with how many Jobs wait at the limit.
- **This workspace**: the four workspace settings below.
- **Prices**: the price of each model on each cloud harness.

:::note[Subscription use]
When a runner's CLI is signed in with a Claude or ChatGPT plan instead of a model key, its calls aren't charged to you. Dispand counts them at list prices as **Subscription use**, and budgets count it like any other spend, so runaway work can't use up the plan. See [Model keys and machine logins](../runners/credentials.md). A step that runs on a person's own subscription costs nothing here, and no budget holds it. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md).
:::

## Set the workspace limits

You must be a manager.

1. Open **Spending** and go to **This workspace**.
2. For **Monthly budget for this workspace**, choose **Per month** and type the amount, or choose **None** to remove it.
3. For **Limit per Job**, type the amount.
4. For **Budget time zone**, type an IANA zone such as `America/New_York`. The field suggests the zones your browser knows. Days and months reset at midnight there. Changing it moves the next reset; this month's spend stays.
5. For **Checkpoint**, see [Checkpoints and limits](checkpoints.md).
6. Select **Save**. The page says "Saved."

Until a manager picks a time zone, the page asks managers "Which time zone do budgets count in?" with their browser's zone filled in. Select **Save** to confirm it. Until then, days and months count in UTC.

If you lower the budget to what was already spent this month or less, a warning says so before you save: "This workspace has spent {spent} this month. At {limit}, its work pauses until {date}." The work pauses as soon as you save.

Members see these values as text, with "Managers change these."

## Budgets for an agent or a trigger

An agent or a trigger can have its own budget, per day or per month, and its own limit per Job.

1. Open the agent, then its **Settings** tab, and find **Spending**. For a trigger, open the trigger's settings and find **Spending**.
2. Under **Budget**, choose **None**, **Per day** or **Per month** and type the amount.
3. Under **Limit per Job**, keep the inherited value or choose **Its own** and type the amount. A trigger inherits its agent's limit, and an agent inherits the workspace's.
4. Select **Apply spending limits**. The limits apply at once, to Jobs already running.

The section also shows what was spent in the period ("{spent} of {limit} today · resets at midnight") and **Also limited by** the other limits on the same work. A chat has no limit per Job: the trigger of a chat takes a budget instead ("A chat has no limit per Job: give this trigger a budget instead.").

For a **Schedule** trigger, a reached budget makes the schedule wait, then fire once for its latest time.

:::note
An agent can propose a budget or a setting, for example when Stem suggests one. A proposal is applied only once a person who manages the workspace approves it. See [Stem](../agents/stem.md) and [The Inbox](../inbox/inbox.md).
:::

## When a limit is reached

The work pauses and nothing is lost. A paused Job says why on its page, for example "Paused: this workspace reached its monthly budget ({amount})." and when it goes on. A message you sent in a chat is kept ("Your message is kept."). Table changes and poll items wait, and the trigger shows **Waiting for a budget**.

A budget can also hold a call before it is reached: "{name}'s daily budget has too little left for the next call", because the next call could cost more than what is left.

### A budget is reached

An item reaches the Inbox of every manager of the workspace, with these choices:

- **Wait until midnight** or **Wait until {date}**: do nothing, the work resumes at the next period under the same budget.
- **Let it spend {amount} more today** or **more this month**: top up the budget for the current period only.
- **Don't tell me again this month**, for an agent's or a trigger's budget.

Managers who turned on browser notifications also get one for this item and for a Job at its limit per Job, but not for the warning at 80 percent. See [Notifications](../inbox/notifications.md).

From **See what waits**, on the Spending page or in a reached budget's **Spending** section of an agent or a trigger, a manager can also use **Drop these items** to discard waiting poll items and table changes, so that they start no Job.

### A Job reaches its limit per Job

An item reaches the Inbox of every manager, and for a workflow run, of the person who started it too. The title reads "A Job of {agent} reached its {limit} limit". The Job waits before its next model call, until someone answers, because a limit per Job never resets. You can:

- **Let it go on, up to {amount}** (managers): for this Job only, with a new limit higher than the current one.
- **Stop this Job**: "It ends now, before its next model call. What it did so far stays."
- **Change the limit per Job**.

A Job that a person's conversation consulted, and a workflow run, only their person can stop: the item says "Only the person it works for can stop it."

### Stop what waits

On **Spending**, **See what waits** opens **What waits** and lists the Jobs, chats, consults, workflow runs and items held by a budget. **Stop these Jobs** ends them: they don't resume, their items stay done, and waiting items keep waiting. A member stops only their own. A manager also stops the workspace's Jobs, but not another person's workflow run, and nobody stops another person's chat: "A person's chat is stopped only by that person, from the chat."

### Warning at 80 percent

When a month passes 80% of the workspace's budget, managers get one notice in the Inbox: "This workspace has used 80% of its {month} budget". It comes once a month, with **Change the budget** and **Open Spending**. Agent and trigger budgets send none.

## Prices

By default, Dispand counts each call at the model's list price; a price a manager sets overrides it. For a model that isn't in its price list, it counts at the highest listed rate: the Job's page says "This model has no price set, so it counts at the highest listed rate." with **Set its price**, or **Ask a manager to set its price.** if you aren't a manager.

To set the price of a model on a cloud harness, a manager opens **Spending**, finds **Prices**, and selects **Set** or **Edit** on the model. The choices are:

- **List price**, or **Reset to list price** to go back;
- **Its own prices**: **Input**, **Output**, **Cache read** and **Cache write**, in dollars per million tokens, with up to six decimals;
- **This endpoint doesn’t charge**, on an OpenAI-compatible harness only.

An OpenAI-compatible harness also asks for its model's prices when you set it up. See [Harnesses](../agents/harnesses.md).

## Who can do what

| | Member | Manager |
| --- | --- | --- |
| Read **Spending** | Yes | Yes |
| Stop their own paused Jobs | Yes | Yes |
| Stop the workspace's paused Jobs | No | Yes |
| Change budgets, limit per Job, time zone, checkpoint | No | Yes |
| Set prices, top up, drop waiting items | No | Yes |

Related: [Checkpoints and limits](checkpoints.md), [Jobs](jobs.md), [People and roles](../workspace/people.md), [Limits and defaults](../reference/limits.md).
