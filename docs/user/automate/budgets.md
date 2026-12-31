---
title: Budgets and spending
description: See what your agents spend, and cap it with a monthly workspace budget, agent and trigger budgets, a limit per Job and per-model prices.
sidebar:
  order: 4
---

Agents spend money on your model keys, on a cloud harness or through a CLI on a runner. Dispand estimates that spend and pauses work when a limit is reached. Everyone in the workspace can read the **Spending** page. Only managers change it.

The numbers are estimates: "Estimated from each model's price. Your provider's bill may differ."

## Defaults

| Limit                                | Default                                                    |
| ------------------------------------ | ---------------------------------------------------------- |
| Monthly budget of the workspace      | $50                                                        |
| Limit per Job                        | $5; none for a chat or work on a person's own subscription |
| Budget of Stem                       | $5 a day                                                   |
| Budget of any other agent or trigger | none                                                       |
| Budget time zone                     | UTC until a manager sets one                               |
| [Checkpoint](checkpoints.md)         | 100 Jobs                                                   |

Amounts are in US dollars, with up to two decimals, up to $1,000,000.

## The Spending page

Open the account menu, then **Spending**. From top to bottom it shows:

- **Hold all automations**, for managers, while they aren't on hold: see [Hold all automations](#hold-all-automations).
- A pause alert for each budget that holds work now, naming it, with what it spent against its limit and when it resets. It has **See what waits**, and for managers **Top up this period** and **Edit recurring budget**.
- **Workspace budget**: the percent of this month's budget used, the amount of it, and the dollars left until it resets. Without a budget it says "No monthly budget"; with a budget of $0 it says "$0 budget". Below, the two kinds of spend it counts are labelled apart: **Estimated API cost**, estimated from each model's price (your provider's bill may differ), and **Included in subscriptions, at list price**, which isn't charged. Then the month's tokens: select them to see each harness and model, with its tokens in (of which cached) and out.
- **Usage**: the workspace's tokens or what budgets counted, over **This month**, **Last 7 days**, **Last 30 days** or **Last 90 days**, for all providers or one. It counts calls on the workspace's keys and runners' shared plans, never a person's own subscription or Private model key. A chart shows each day by provider: move its **Day** slider, with the arrow keys too, to read a day. Below, the same dates grouped by **Model** (with tokens in, of which cached, and out, the share, and what was counted) or by **Day**. Days no longer kept say **Not kept**, never 0. The calls of someone's [private agent](../agents/agents.md#what-managers-see) read "Private agent" in place of the harness and the model for managers, and "Other" for members. When personal subscriptions were the only use in these dates, it says nothing was counted toward budgets rather than that nothing was used. These dates and filters change the chart and rows only, never the budgets above.
- **Agents and triggers**: each agent's spend this month beside its own budget, in its own period, with its state. Select an agent to see its triggers and **Chats, consults and other work**. A reached budget has **See what waits**.
- **Subscription usage**: the work on Claude and ChatGPT subscriptions in this workspace, personal and shared, at list price, over **This month** at first, or the **Last 7 days**, **Last 30 days** or **Last 90 days** from its own dates control (**Subscription usage dates**). Days no longer kept say so. The folded line shows the figures for the dates chosen. None of it is charged, and only shared plans count toward the budget. The first row is the total. Each person follows with their share of its value, their tokens and the value; select a name to see each of their subscriptions. Then come **Runners' shared plans** (a runner's own login, nobody's personal use), and, when they have use, **People no longer here** and **Not attributed** (personal use whose person wasn't recorded). Use with no price says **No priced use** rather than a share. Calls recorded before Dispand kept their value say so under their row: their tokens count, but they add nothing to the value or the shares. Managers see everyone by name; a member sees their own row and **Other people**. Below, **Shared plan limits**, which doesn't change with the dates, shows each runner's own subscription with its usage windows as the runner last reported them, and the share at which each one stops work nobody waits for (see [Keep part of a shared plan for people](#keep-part-of-a-shared-plan-for-people)); your own subscriptions' limits, and the share at which you want Dispand to stop using each, are on **Your usage** (see [Use your Claude or ChatGPT subscription](../runners/subscriptions.md)).
- **Job limits and workspace settings**: the workspace default and each agent or trigger with its own limit per Job, with how many Jobs wait at each; then the workspace settings below.
- **Model prices**: the price of each model on each cloud harness, with how many have no price.

:::note[Subscription use]
When a runner's CLI is signed in with a Claude or ChatGPT plan instead of a model key, its calls aren't charged to you. Dispand counts them at list prices as **Subscription use**, and budgets count it like any other spend, so runaway work can't use up the plan. See [Model keys and machine logins](../runners/credentials.md). A step that runs on a person's own subscription costs nothing here, and no budget holds it. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md). Work on a person's own Private model key (a [Private harness](../agents/harnesses.md#private-and-workspace-harnesses) holding a key they typed) is theirs in the same way: their provider bills them, it costs the workspace nothing, no budget holds it, and they see it on **Your usage**. Budgets on their own agent or trigger don't hold it either. The limit per Job in force caps what a Job spends on your own key, counted at that key's prices and apart from what it spends on the workspace's: once it is reached, the Job stops with that reason, and nobody can let it go on, so start a new one or ask someone who may set limits to raise it. The workspace's limits, Inbox items and amounts count only what the workspace pays for, so nobody else sees what your key spent. A trigger that can start many Jobs on your own key, such as a webhook, is bounded only by its Jobs per hour and that limit, so set a limit per Job and a spending cap at your provider. A Private harness with no key, such as an OpenAI-compatible endpoint, counts toward budgets like any other.
:::

## Keep part of a shared plan for people

A runner whose Claude Code or Codex is signed in to a subscription shares that plan between chats and automatic work. A manager can stop the automatic work before the plan runs out, so that people can go on chatting:

1. Open **Spending**, then **Subscription usage**. Under **Shared plan limits**, find the runner and its CLI.
2. Under a usage window, set **Dispand stops at** to **50% used**, **60% used**, **70% used**, **80% used** or **90% used**. It is **Off** by default, and saves at once ("Limit saved.").

Members read the share there and can't change it. An agent that can configure the workspace can propose one: only a person who manages the workspace can approve it.

Once the window reaches that share, by what the provider counts everywhere and not only in Dispand:

- **Work nobody waits for** waits before its next turn: Jobs started by a schedule, a table change, a poll, a webhook or a page, the steps of a workflow run started by its button or its schedule, and what those Jobs consult. The Job's page says which window it waits for and when it goes on. It goes on when the window resets, or as soon as a manager raises or removes the limit.
- **Chats, workflows opened by a chat, Jobs a person starts by hand and what they consult go on**, until the provider itself refuses.

A turn already under way finishes first, so use can go a little past the share. A window with no reset time, or that the runner hasn't reported, holds nothing. The limit is only for the machine's own login: it doesn't hold work on the runner's model key, on a cloud harness, or on a person's own subscription, which has [its own limit](../runners/subscriptions.md). An agent on **Match tags** takes another harness for that work when its tags match one that is free.

## Change a budget from Spending

You must be a manager. A budget changes in two separate ways, each with its own button and a preview before you save:

- **Top up this period** (**Top up this month** on **Workspace budget**) lets the budget spend more until its next reset only. The preview says what this period's limit becomes, what is left and when it resets, then that the recurring budget comes back after that. Select **Top up**.
- **Edit recurring budget** (or **Set budget** where there is none) changes the amount every period starts from: **Per day** (agents and triggers), **Per month**, or **No budget**. The preview says what was spent this period, what would be left and when it resets, or that the work would pause at once. Choosing another period says what was already spent in that period and what would be left, from the workspace's own total for that day or month; if that total can't be read, it says that what was spent counts too. **No budget** removes the budget, which isn't the same as $0: a $0 budget pauses the work until someone raises it, once this period's top-ups are spent: a top-up lasts until the reset whatever the recurring amount. Select **Save budget**.

Each opens beneath the row, the alert or **Workspace budget**. Escape or **Cancel** closes it. After a top-up it says "Topped up. Nothing else holds its work." or, when a limit still holds some of it, "Saved, but a limit still holds some of its work. See what waits." After a recurring change it says "Saved.", or the same warning when a budget still holds the work. If the budget changed meanwhile, a top-up says so and saves nothing. Once saved, the button stays off until you change the amount, so the same top-up isn't added twice. If the page can't read the budget, the editor says "Couldn't read this budget."

To set a budget on an agent that has none and isn't listed, pick it under **Set a budget on another agent**.

## Set the workspace settings

You must be a manager.

1. Open **Spending** and select **Job limits and workspace settings**.
2. For **Limit per Job**, type the amount.
3. For **Budget time zone**, type an IANA zone such as `America/New_York`. The field suggests the zones your browser knows. Days and months reset at midnight there. Changing it moves the next reset; this month's spend stays.
4. For **Checkpoint**, see [Checkpoints and limits](checkpoints.md).
5. Select **Save**. The page says "Saved."

Until a manager picks a time zone, the page asks managers "Which time zone do budgets count in?" with their browser's zone filled in. Select **Save** to confirm it. Until then, days and months count in UTC.

Members see these values as text, with "Managers change these."

## Budgets for an agent or a trigger

An agent or a trigger can have its own budget, per day or per month, and its own limit per Job.

1. Open the agent, then its **Settings** tab, and find **Spending**. For a trigger, open the trigger's settings and find **Spending**.
2. Under **Budget**, choose **None**, **Per day** or **Per month** and type the amount.
3. Under **Limit per Job**, keep the inherited value or choose **Its own** and type the amount. A trigger inherits its agent's limit, and an agent inherits the workspace's.
4. Select **Apply spending limits**. The limits apply at once, to Jobs already running.

The section also shows what was spent in the period ("{spent} of {limit} today · resets at midnight") and **Also limited by** the other limits on the same work. A chat has no limit per Job: the trigger of a chat takes a budget instead ("A chat has no limit per Job: give this trigger a budget instead.").

For a **Schedule** trigger, a reached budget makes the schedule wait, then fire once for its latest time. A schedule whose Jobs run on its owner's own subscription or Private model key, or on a model marked **This endpoint doesn’t charge**, goes on, since they cost the workspace nothing.

:::note
An agent can propose a budget or a setting, for example when Stem suggests one. A proposal is applied only once a person who manages the workspace approves it. See [Stem](../agents/stem.md) and [The Inbox](../inbox/inbox.md).
:::

## When a limit is reached

The work pauses and nothing is lost. A budget never pauses work that costs the workspace nothing: a step on a person's own subscription or Private model key, or on a model marked **This endpoint doesn’t charge**. A paused Job says why on its page, for example "Paused: this workspace reached its monthly budget ({amount})." and when it goes on. A message you sent in a chat is kept ("Your message is kept."). Table changes and poll items wait, and the trigger shows **Waiting for a budget**. Poll items and table changes that wait are refused if the trigger is turned off or its source changed meanwhile: see [Triggers](triggers.md#settings-of-a-trigger).

A budget and a [hold](triggers.md#put-a-trigger-on-hold) both keep work. What waits on a trigger on hold isn't counted under a budget: it starts once the trigger is released and the budget lets it.

A budget can also hold a call before it is reached: "{name}'s daily budget has too little left for the next call", because the next call could cost more than what is left.

### A budget is reached

An item reaches the Inbox of every manager of the workspace (for a [private agent](../agents/agents.md#what-managers-see), of its owner instead), with these choices:

- **Wait until midnight** or **Wait until {date}**: do nothing, the work resumes at the next period under the same budget. This helps only when the work fits the budget: a single call larger than the whole budget never fits, and only a large enough top-up or a raise lets it go on.
- **Let it spend {amount} more today** or **more this month**: top up the budget for the current period only.
- **Don't tell me again this month**, for an agent's or a trigger's budget.

Managers who turned on browser notifications also get one for this item and for a Job at its limit per Job, but not for the warning at 80 percent. See [Notifications](../inbox/notifications.md).

From **See what waits**, on the Spending page or in a reached budget's **Spending** section of an agent or a trigger, a manager can also use **Drop these items** to discard waiting poll items and table changes, so that they start no Job.

### A Job reaches its limit per Job

An item reaches the Inbox of every manager, and for a workflow run, of the person who started it too. For a [private agent](../agents/agents.md#what-managers-see), it reaches its owner alone. The title reads "A Job of {agent} reached its {limit} limit". The Job waits before its next model call, until someone answers, because a limit per Job never resets. You can:

- **Let it go on, up to {amount}** (managers): for this Job only, with a new limit higher than the current one.
- **Stop this Job**: "It ends now, before its next model call. What it did so far stays."
- **Change the limit per Job**.

A Job that a person's conversation consulted, and a workflow run, only their person can stop: the item says "Only the person it works for can stop it." Once the person who started a workflow run has left the workspace, a manager can stop it. A workflow run has no **Let it go on**: raise the agent's limit per Job, and its steps go on.

### Stop what waits

On **Spending**, **See what waits** opens **What waits** and lists the Jobs, chats, consults, workflow runs and items held by a budget. **Stop these Jobs** ends them: they don't resume, their items stay done, and waiting items keep waiting. A member stops only their own. A manager also stops the workspace's Jobs, but not another person's workflow run unless that person left the workspace, and nobody stops another person's chat: "A person's chat is stopped only by that person, from the chat."

### Warning at 80 percent

When a month passes 80% of the workspace's budget, managers get one notice in the Inbox: "This workspace has used 80% of its {month} budget". It comes once a month, with **Change the budget** and **Open Spending**. Agent and trigger budgets send none.

## Hold all automations

To stop everything that starts by itself at once, whatever it spends, open **Spending** and select **Hold all automations**. You must be a manager. Dispand asks first: "Schedules, polls, webhooks and table changes keep what arrives and start nothing. Chats, and Jobs people start themselves, go on. Jobs already running go on: stop them on their page." Select **Hold all automations** again, or **Cancel**.

Every page of the workspace then says at its top, to everyone, since when the automations are on hold, who held them and how many things wait: poll items, webhook deliveries, table changes and schedules that came due. Past 1,000, it says "1,000+". It checks only the 1,001 oldest table changes that came in: when there are more, some of which may start nothing, it says "At least", or that table changes may wait. **See what waits** counts them all, by trigger. A private trigger's waits show only to those who can open it: someone else's private trigger isn't counted or listed, even to a manager. From a week on, it shows the date and the age of the hold. The other managers get one notice in the Inbox. A hold has no end of its own: it lasts until a manager releases it. Nobody is kept from changing anything meanwhile.

From that banner, a manager can select:

- **See what waits**: what waits for each trigger, with the first and the last, and the schedules that are due.
- **Release them**: it says how many things wait and since when the oldest does (when it can't check every change, only at least how many). Select **Release**, with that number, and they start in their usual order, within each trigger's hourly cap, or **Keep on hold**. Each costs what a Job of it usually costs.

What each kind of trigger does with what arrives is in [Triggers](triggers.md#hold-all-automations).

## Prices

By default, Dispand counts each call at the model's list price; a price a manager sets overrides it. For a model that isn't in its price list, it counts at the highest listed rate: the Job's page says "This model has no price set, so it counts at the highest listed rate." with **Set its price**, or **Ask a manager to set its price.** if you aren't a manager.

To set the price of a model on a cloud harness, a manager opens **Spending**, selects **Model prices**, and selects **Set** or **Edit** on the model. The choices are:

- **List price**, or **Reset to list price** to go back;
- **Its own prices**: **Input**, **Output**, **Cache read** and **Cache write**, in dollars per million tokens, with up to six decimals;
- **This endpoint doesn’t charge**, on an OpenAI-compatible harness only: its calls count as $0, and no budget holds them.

An OpenAI-compatible harness also asks for its model's prices when you set it up. See [Harnesses](../agents/harnesses.md).

## Who can do what

|                                                      | Member | Manager |
| ---------------------------------------------------- | ------ | ------- |
| Read **Spending**                                    | Yes    | Yes     |
| Stop their own paused Jobs                           | Yes    | Yes     |
| Stop the workspace's paused Jobs                     | No     | Yes     |
| Change budgets, limit per Job, time zone, checkpoint | No     | Yes     |
| Set prices, top up, drop waiting items               | No     | Yes     |
| Hold all automations, and release them               | No     | Yes     |

Related: [Checkpoints and limits](checkpoints.md), [Jobs](jobs.md), [People and roles](../workspace/people.md), [Limits and defaults](../reference/limits.md).
