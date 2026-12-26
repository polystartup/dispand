---
title: Triggers
description: Decide what makes an agent work. Chat, Button, Schedule, Table change, Poll and Webhook triggers, their settings, limits and the errors you can meet.
sidebar:
  order: 1
---

A trigger is what makes an agent work. Each time a trigger fires, the agent gets a [Job](jobs.md). An agent can have as many triggers as it needs, and each one has its own instructions, its own on/off switch and its own [budget](budgets.md).

There are six kinds. There is no inbound e-mail address: mail reaches an agent through a Poll.

| Kind | Starts when | Whose Job it is |
| --- | --- | --- |
| **Chat** | Someone opens a conversation with the agent. | The person who writes. |
| **Button** | Someone presses **Start**, or a button on a page. | The person who presses it. |
| **Schedule** | The clock reaches a time you set. | The trigger's owner: the person who created it, until someone takes it over. |
| **Table change** | A row of a primitive table is created, changed or deleted, or another agent's Job is created, finishes, or fails or is stopped. | The trigger's owner: the person who created it, until someone takes it over. |
| **Poll** | A tool lists something new. | The trigger's owner: the person who created it, until someone takes it over. |
| **Webhook** | Another service calls the trigger's URL. | The trigger's owner: the person who created it, until someone takes it over. |

The Job's person receives its Approvals first and is the one who can stop it from its page. For a schedule, a table change, a poll or a webhook, the trigger stays its owner's when someone else edits it: its later Jobs are still theirs, and a schedule's still use their subscription. Someone else makes it theirs only by taking it over. Who reads a Job and where its Questions go are in [Jobs](jobs.md) and [When agents ask agents or people](../agents/asking.md).

A trigger keeps its kind for life: to change it, create another trigger. A **Chat** trigger and a **Button** trigger can be switched into each other.

## Create a trigger

1. Open the account menu, then **Agents**, then the agent.
2. Open the **Triggers** tab and select **New trigger**.
3. Type a **Name** (up to 100 characters).
4. Under **Starts with**, pick **Chat**, **Button**, **Schedule**, **Table change**, **Poll** or **Webhook**. A line under the choice describes it.
5. Write the **Instructions**: what the agent is asked to do each time the trigger fires (up to 100,000 characters). They are required for every kind except **Chat**. A **Chat** trigger starts with the person's own words.
6. Fill in the settings of the kind, below.
7. Select **Create trigger**.

To edit a trigger, select it in the list, change it and select **Save**. A trigger that comes from a [plugin](../tools/plugins.md) can be edited but not deleted from here.

To delete one, select **Delete trigger**. Dispand asks first, and says how many forms on [pages](../data/pages.md) start the trigger, everyone's pages included, and how many of them are on other people's pages, without naming them: those forms are deleted with the trigger. **Cancel** keeps everything. While the trigger is on, **Turn off instead** only switches it off, so it starts nothing and its forms stay. Deleting can't be undone. When an agent proposes deleting a trigger, its approval card counts these forms the same way.

Every member can create and edit triggers. Only managers set the trigger's budget (see [Budgets and spending](budgets.md)).

For a trigger that starts by itself (any kind but **Chat** and **Button**), the sheet says above **Save** whose its Jobs are, so who receives their approval requests first. Saving someone else's trigger leaves it theirs, and they aren't told; Jobs already started stay whose they were. When its owner can no longer open the workspace, the sheet names no one: its Jobs' approval requests go to the agent's creator, or else the organization's owner, until someone saves it, which makes it theirs.

:::note
Any member can chat with any agent: if the agent has no enabled **Chat** trigger, Dispand creates one named "Chat" when someone starts a conversation. See [Chat with agents](../agents/chats.md).
:::

## Private triggers

A trigger is open to the workspace, or private to its owner.

- **Open to the workspace**: every member sees it, edits it and starts it, and reads its Jobs.
- **Private**: only its owner does. Its Jobs are private conversations: they are listed under the trigger, not among the owner's chats, and can't be shared. They ask their questions to the owner alone, use the owner's private memory with the agent, and never start a trigger set to **Another agent's Job**. The code of a [built page](../data/pages.md) can't start it, even when its owner has the page open.

The trigger's form has **Who has access**, with **Private** and **Workspace**. It appears when the trigger is private, unless its agent is too, and when it uses a private account: when it polls one, or when its agent may use one (a tool's private account, see [Private and shared accounts](../tools/tools.md#private-and-shared-accounts)). A trigger that uses a private account is **Private** by default, and the form says "Only you see this trigger and its Jobs, which may use your {tool} account." Only the person whose account it is, as the trigger's owner, can choose **Workspace**; the form then says "Everyone in the workspace will read what its Jobs bring back from your {tool} account." Either way, the trigger uses the accounts that line names, as they are connected when you read it, and no other. While you have none connected, the lines are "Only you see this trigger and its Jobs." and "Everyone in the workspace sees this trigger and its Jobs.", and the trigger uses none. To anyone else the option is off, with "Only {person} can make this trigger visible to the workspace, because it uses their private account." The owner of a trigger open to the workspace reads "People in the workspace can change what it reads with your account." A trigger that uses a private account becomes private when you create it, and when your own change makes it use one: the form then shows **Private**, and you can choose **Workspace** before you save. Giving an agent its first tool with private accounts also makes your own triggers on that agent private, those open to the workspace included. They run without your account until you allow each one in its form. Other people's triggers on it stay as they are.

When you open a private trigger to the workspace, what it took in while it was private is deleted from it, for you too: its latest polls, the items they found, the deliveries it received, and those still waiting, which start no Job. For a poll or a webhook, the form says so before you save: "Everything it collected while private is deleted, including what arrives until this change is applied." Under it, it says what is there now: "{n} waiting items will be dropped." and, for a poll, "Its poll history will be cleared." An item or a delivery it already took isn't taken for a new one afterwards. The Jobs it already ran stay private to you. The table changes that wait on it stay, because those rows belong to the workspace, and start Jobs that everyone reads: the form says how many before you save ("{n} waiting table changes will start Jobs of the workspace."). The [Audit](../workspace/audit.md) keeps its records: to people who can read it, they say that polls ran and deliveries came, when, how many items and how big, never what they held. For a poll or a webhook, the form says so before you save, whether anything else goes or not: "The Audit keeps how many items it received and their size, never their content." What comes in after you save is the workspace's, and stays when someone takes the trigger over. A poll still reading its pages as you save stays in the history, with only what it finds from then on.

When an agent proposes to create a trigger that would use your private accounts, or to change who has access to yours, the proposal names those accounts, in the same line as the form. The trigger is opened for those alone. If you connect another account between your approval and the change, the trigger doesn't use it: allow it in the trigger's form. After any other proposal that has a trigger start using your account, one that takes a trigger over included, you allow it in the trigger's form. When an agent proposes to open your private trigger, or to take over a poll of a private account, the proposal also says what is deleted, in the form's words, before you approve it. The counts are those of the moment you read them: whatever has come in by the time the change is applied goes too, however many. Approving an opening agrees to the sentence, which covers what waits and the poll history even when none was there as you read it. A take-over names only what it counted: if items wait when it named none, the change is refused, nothing is deleted, and the agent has to propose it again for you to look at.

A trigger can use a private account only once its owner allows that account on that trigger, for example after you connected your first account on the tool, after someone took the trigger over and gave it back, or after you disconnected or shared your account, connected another one, left the workspace and came back, or signed in again where Dispand couldn't confirm it is the same account. Until then its Jobs run without the account and never ask for it. Its owner alone reads "This trigger runs without your {tool} account until you allow it." in the form, with **Allow it to use my {tool} account**, which leaves who has access as it is. While your account isn't connected, or its sign-in stopped working, the form says "This trigger runs without your {tool} account: connect it in Tools, then allow it here." instead, and its Jobs and skipped polls say that the tool needs your sign-in and how to connect it. The button covers the accounts it names, and no other. It is the same when you save a trigger as **Private** or **Workspace**: it covers the accounts the form named, even if someone gives the agent another tool while the form is open, and nothing the trigger was allowed before is kept. An account whose sign-in stopped working isn't named, so the trigger loses it: when your save or the button would do that, the form says so first, "Saving drops your {tool} account, whose sign-in stopped working. Sign in again, then allow it here." A save that leaves who has access and what it polls as they are keeps it. An account you connect after you opened the form, the first one or another in its place, isn't covered: the form asks for it again. When its agent is given another tool with private accounts later, or given back one you didn't allow, the trigger runs without your account there, the first you connect included, and the form names it until you allow it. Allowing the agent on that account, in a chat or your Inbox, doesn't allow the trigger.

A **Chat** trigger never becomes private this way: each person's chat uses their own account already.

Its Jobs then use the account of the trigger's owner, and only theirs:

- Only the owner can open the trigger to the workspace, or point it at a private account. Once it is open, everyone reads its Jobs, with what those read in the owner's account.
- When someone else edits a trigger open to the workspace, it goes on using the owner's account. People in the workspace can change what it reads with your account, a poll's arguments included.
- When someone takes the trigger over, or someone has it poll another account, its Jobs use no private account until its owner selects **Allow it to use my {tool} account**, or changes who has access.
- The first time the agent tries to use the account in one of these Jobs, its owner is asked once, in their [Inbox](../inbox/inbox.md#a-tool-approval). The Job doesn't wait: it goes on without the tool, and the trigger keeps running. Once the owner selects **Allow**, later Jobs use the account. If they select **Deny**, the trigger's Jobs don't ask again, and the agent can still ask in a chat.
- What the owner allowed is this agent with this account. When someone changes the agent's instructions, skills or model, nothing is asked again and nothing pauses. When someone gives the agent another tool with private accounts, the trigger's Jobs run without that account until the owner allows the trigger to use it; then the owner is asked once about the agent there too. When someone takes a tool away from the trigger's agent, the trigger's Jobs, and the agents they consult, stop using the owner's account there; given back, they use it again.
- A poll of a private account only reads: it can call only the actions the tool marks read-only. Someone who picks another one reads "A poll of a private account only reads: the tool doesn't mark this action read-only."
- Dispand checks a poll's action each time you save it, on or off. You can always turn a poll off, even when its action can no longer be read.
- A poll doesn't ask: you chose what it reads. When you remove the agent from your account, its polls of that account record nothing until you allow the agent again, then start from the present.

People who manage the workspace know that a private trigger exists, on which agent, whose it is and what it costs, under the name "Private trigger". On the agent's page the trigger shows as a row, "Private, {person}'s", with what it cost this month and **Delete**. They can't open it or turn it off. **Delete** asks "Delete {person}'s private trigger?" and says how many forms on pages go with it; **Delete trigger** confirms, and it can't be undone. When its owner leaves the workspace, a private trigger stops and stays there until the owner is back or a manager deletes it. A private trigger that came with a plugin doesn't follow the plugin's updates.

The triggers of a [private agent](../agents/agents.md#private-agents) are all private, and can't be opened while it is ("This agent is private, so its triggers are too: open the agent to the workspace first."). Opening the agent leaves them private: open each one here.

A private trigger goes with its agent: deleting the agent deletes its triggers, other people's private ones included.

Jobs a trigger started before it became private stay readable by the workspace.

## Settings of a trigger

- **Enabled**: when off, the trigger starts nothing. The switch appears once the trigger exists. For a schedule it is the **Paused** switch inside the schedule settings.
- **One at a time**, for a **Schedule**, a **Table change**, a **Poll** or a **Webhook**: a Job from this trigger never starts while another Job from it is still going. What happens to the fire differs by kind:
  - **Schedule**: the time is skipped.
  - **Table change**, **Poll** and **Webhook**: the change, item or delivery waits until the Job ends.
- A **Spending** section, once the trigger exists, with the trigger's own budget and limit per Job. See [Budgets and spending](budgets.md).

A signing secret and spending limits have their own buttons (**Save secret**, **Apply spending limits**). While one is typed but not yet saved, the sheet's **Save** refuses and says which, so nothing you typed is lost when the sheet closes.

The list of triggers shows a line for each one: its kind, and for a schedule its next time and its last fire as "Last: {when}, {status}". The status is **started**, **skipped, a Job was still going** or **refused** (with the reason). **Waiting for a budget** shows while a budget holds the trigger.

## Chat

A conversation with the agent. See [Chat with agents](../agents/chats.md). The agent's Job lives as long as the chat does: a chat completes after 30 minutes without activity, and a new message reopens it.

## Button

One click starts the Job. In the trigger list, a **Button** trigger has a **Start** button. After you press it, Dispand opens the Job's page.

Both **Chat** and **Button** triggers have **Add to a page**, which puts a form for the trigger on a [page](../data/pages.md), so people can start it from there.

## Schedule

The Job starts by itself, on a schedule.

1. Under **Repeat**, pick **Every hour**, **Every day**, **Weekdays**, **Every week**, **Every month** or **Custom**.
2. Fill in what the preset asks: **Minute** past the hour, **Time**, the **Day** of the week, or the **Day of the month** (up to the 28th, so every month has it).
3. For **Custom**, type a **Cron** expression of five fields: minute hour day month weekday, for example `*/15 9-17 * * 1-5`. Use numbers, not `H`.
4. Check the **Timezone**. A new schedule starts at 09:00 every day (`0 9 * * *`) in the budget time zone, or in your browser's until a manager sets one.
5. **Next runs** shows the next three times in that zone, and **Recent** shows the latest fires.
6. Under **Runs on**, pick **Your subscription** (offered once you enroll one on a runner), or **Workspace model key**. On someone else's schedule, their subscription (for example **Ada's subscription**) keeps it on theirs.

A cron expression or time zone that can't fire is shown but never saved: the sheet says "Fix the schedule first".

After downtime, the times a schedule missed collapse into one fire, for the latest of them. If a schedule reaches a budget, it waits and then fires once for its latest time.

A schedule's Jobs run on its owner's [subscription](../runners/subscriptions.md) when they have one enrolled on the runner, even after someone else edits the schedule, its agent or its instructions; the sheet says who changed it last. Otherwise, and when **Runs on** is **Workspace model key**, they run on the runner's model key, or on a bare install on the machine's own CLI login: see [Model keys and machine logins](../runners/credentials.md). Anyone who can edit the schedule can put it on the model key; only its owner takes it back. Picking **Your subscription** on someone else's schedule makes it yours when you save: its future Jobs and their approval requests come to you. **Make it mine**, next to the owner's name above **Save**, does the same for any trigger that starts by itself, without changing what it runs on. An agent such as Stem may propose either change: the approval card shows **Runs on** before and after, and only you can approve putting a schedule on your own subscription. Taking over a trigger that isn't a schedule shows **Its Jobs** instead: only whose they become, since only a schedule's Jobs use a subscription. The runner must also be online at the scheduled time. A Job for a runner that is off, such as a laptop that sleeps, waits and starts when the runner reconnects, so for work on a schedule, use a machine that stays on. See [Runners](../runners/index.md).

## Table change

The Job starts when a row of a table changes, and is told the change.

1. Under **Table**, pick the table. Only **primitive** tables are listed, plus **Another agent's Job**.
2. Under **Starts when**, tick **A row is created**, **A row is changed** and **A row is deleted** as needed (at least one).
3. For changes, **A change to** lets you tick **Any field** or only some fields.
4. Set **At most, Jobs an hour**: a whole number from 1 to 1000, default 60. Past it, changes wait their turn and none is lost.

A table is primitive when someone turns on **Changes to its rows are events** in its menu, under **Events and parent** (see [Tables](../data/tables.md)). If no table is primitive yet, the list says "No table's changes are events yet: open a table's menu, Events and parent."

The agent must be able to read the table. If it can't, saving fails with "The agent can't read this table: give it data on the table first." If the table isn't primitive: "Only a primitive table's changes start Jobs: make the table primitive first." A change made by this same agent's own Job doesn't fire it again: it shows "Skipped: this agent's own Job made the change".

**Another agent's Job** fires when a Job of an agent is created (**One is created**), finishes (**One finishes**) or **One fails or is stopped**. It covers only the workspace's Jobs and shared conversations: a private conversation's Jobs never fire it. See [Private and shared conversations](../agents/conversations.md).

Questions and Approvals can't start Jobs.

## Poll

A tool is asked for its list every few minutes. Each new item starts a Job, and the Job is told the item.

1. Under **Tool**, pick one of the agent's tools. A catalog tool with a poll preset (the mail tools below) fills in the rest for you ("Filled in from the tool's catalog entry: change what you need.").
2. Under **Action**, pick an action. Only actions that polls may read are listed: read-only, and no agent asks before using them. If there is none, the sheet says "No action of this tool may be read by a poll: let polls read one on the tool's page."
3. Set **Arguments (JSON)**: a JSON object, at most 16 KiB. In a value, `{{lastPoll}}` stands for when the newest item was found, and `{{lastPollEpoch}}` for that time in seconds since 1970.
4. Set **Items at**: where the list is in the result, keys separated by dots (`value`, `data.items`). Leave it empty when the result is the list.
5. Set **Item id at**: what identifies an item within it (`id` by default).
6. Set **Every (minutes)**: from 1 to 1440, default 5.
7. Set **At most, Jobs an hour**: from 1 to 1000, default 60. Past it, new items wait their turn and none is lost.

The first poll only records what exists: the trigger shows "First poll: {n} item(s) recorded, no Job". The same happens after you change the tool, the action, the arguments, **Items at** or **Item id at**, or turn the trigger back on, and when someone signs in to the tool again. For a poll of a private account, it also happens when the trigger's owner changes: new items waiting for a Job are then dropped, and the form says how many before you save ("{n} waiting items will be dropped."). A poll of a shared account goes on where it was when someone makes the trigger theirs. Later polls start a Job for each item whose id is new. An item bigger than 256 KiB is refused ("The item is larger than 256 KiB."). A walk reads at most 20 pages of a result; the rest comes at the next poll. While a tool waits for a sign-in, its polls are skipped until its owner signs in on the tool's page.

**Latest polls** in the trigger's settings lists the last polls with how many items they found, how many were new, and what each item did: **Started a Job**, **Waiting: the hour's cap is reached, or a Job is still going**, **Skipped: the agent may no longer read this action**, **Refused** or **Stopped**.

### Mail presets

Mail arrives as a Poll. Pick one of these tools and the settings are filled in:

- **Gmail** and **Gmail (on a runner)**: a new thread in the inbox is one item. A reply in a thread already seen starts no Job. A poll of **Gmail (on a runner)** reads at most the 50 newest threads. See [Gmail](../tools/gmail.md).
- **Microsoft 365 mail**: a new message in the inbox is one item. See [Microsoft 365](../tools/microsoft-365.md).

## Webhook

Another service (GitHub, Stripe, a form on a site, a script) calls a URL, and each call starts a Job told what it sent.

1. Set **At most, Jobs an hour**: from 1 to 1000, default 60. Past it, deliveries wait their turn and none is lost.
2. Select **Create trigger**. The sheet stays open on the **Webhook URL**.
3. Select **Copy** and paste the URL in the service's webhook settings. Dispand shows it only this once. Anyone with the URL can start this agent's Jobs with text they choose: keep it like a password.
4. Send a test from the service, or run the `curl` command the sheet shows. **Latest deliveries** lists it with what it did.

The service must send a `POST` whose body is text (JSON, a form, plain text), at most 256 KiB. Dispand answers `202` at once and starts the Job within about 15 seconds. The agent gets the body, its content type and the delivery's id, and nothing of the headers. It treats the body as data, never as instructions; still, whoever can call the URL can steer that Job within what the agent may do.

What the service gets back:

| Answer | When |
| --- | --- |
| `202` | The delivery is stored, or it is a repeat of one already stored. |
| `404` | The URL is unknown, was replaced, or the trigger is off or deleted; or, with **Check signatures** on, the signature is missing or wrong. |
| `413` | The body is larger than 256 KiB. |
| `415` | The body isn't text. |
| `429` | Too many calls: 100 deliveries already wait for this trigger, or one address sent more than 120 calls in a minute. Try again later. Deliveries sent together (GitHub often sends several for one action) wait their turn, up to 3 seconds, instead of getting `429`. |
| `503` | The organization can't be used right now, so the delivery isn't stored. Try again later: deliveries are taken again once the organization can be used. |

A delivery sent again with the same id starts no second Job. Dispand reads the id from GitHub's `X-GitHub-Delivery` header, else from an `Idempotency-Key` header. Without either, every call is a new event, even with the same body: a service that sends the same body each time (a deploy hook, a ping) starts a Job each time. Such a service that retries after a lost answer can start a second Job for one event; to avoid it, have it send an `Idempotency-Key` header that stays the same across its retries of one event.

**Check signatures** makes the trigger take only deliveries signed with a secret you share with the service, so a leaked URL alone starts nothing. Pick the service, type its **Signing secret**, and select **Save secret**:

- **GitHub**: the secret you typed in GitHub's webhook settings. GitHub signs each delivery in `X-Hub-Signature-256`.
- **Stripe**: the endpoint's signing secret, starting with `whsec_`. A signature older or newer than 5 minutes is refused, and a delivery sent again with the same event id starts no second Job.
- **HMAC (X-Signature)**: for a sender you write yourself. It sends `X-Signature: sha256=<hex>`, the HMAC-SHA256 of the body, as sent, with the secret.

Dispand never shows the secret again: the sheet says it is set, with **Replace secret** and **Remove check**. A delivery whose signature is missing or wrong gets `404` and is listed in the Audit as refused.

**Replace URL** makes a new URL; the old one stops working at once, so update every service that calls it. Turning the trigger off makes its URL answer `404` until you turn it on again; deliveries already waiting are refused.

**Latest deliveries** shows the last 20: when, how big, and **Started a Job**, **Waiting: the hour's cap is reached, or a Job is still going**, **Refused** or **Stopped**. It never shows what was sent: open the Job to read it.

If Dispand's address can't be reached from the internet (a computer at home, a private network), the sheet says so: only services on the same network can call the URL. Give Dispand a public address, or use a **Poll**.

## Errors you can meet

| Message | What to do |
| --- | --- |
| Give the trigger a name | Fill in **Name**. |
| Say what the agent does when this trigger fires. | Fill in **Instructions**. |
| Fix the schedule first | Correct the cron expression or the time zone. |
| Pick the table whose changes start the Job | Choose a table. |
| Pick at least one change | Tick an operation. |
| Pick the fields whose change starts the Job, or Any field | Tick fields, or **Any field**. |
| The hour's cap is a whole number from 1 to 1000 | Correct **At most, Jobs an hour**. |
| Pick the tool and the action a poll reads | Choose both. |
| The arguments aren't JSON / The arguments are a JSON object: { … } | Fix **Arguments (JSON)**. |
| Say where an item's id is | Fill in **Item id at**. |
| A poll runs every 1 to 1440 minutes | Correct **Every (minutes)**. |
| A trigger's kind can't change. | Create a new trigger. |
| This trigger is disabled. | Turn **Enabled** on. |

Related: [Jobs](jobs.md), [Checkpoints and limits](checkpoints.md), [Budgets and spending](budgets.md), [Workflows](workflows.md).
