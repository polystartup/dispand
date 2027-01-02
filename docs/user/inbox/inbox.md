---
title: The Inbox
description: Where agents ask you a Question or an Approval, who receives each one, how to answer, when items expire and what approving grants.
sidebar:
  order: 1
---

The Inbox is the list of what your agents wait for you to decide, and of what was answered. Open it from the **Inbox** row in the sidebar. The row shows how many items wait for you, up to "99+".

An Inbox holds these kinds of requests:

- A **Question**: an agent needs information or a choice from a person.
- An **Approval**: an agent needs permission. It can be for a tool call, for a request in the agent's own words, or for a **proposal** (a set of changes to the workspace).
- A **checkpoint**, an Approval of its own kind: a piece of work has led to many Jobs and is paused until you say whether it goes on.

Dispand never answers for you. An Approval waits until a person answers it. A Question asked outside a chat moves on to the next person after 72 hours. When nobody is left, the agent is told that nobody answered, or, if its **May escalate** is **Disabled**, that it may not ask a person ([Who receives what](#who-receives-what)).

## Read the Inbox

The page is titled **Inbox**, with the subtitle "What your agents ask you, and what was answered." It shows:

- First, what waits for you: Questions, Approvals, spending items and other notices, and setup items, newest first. You answer each one in place. Approvals from one agent for the same action [stand together](#several-approvals-for-the-same-action), where the newest of them is.
- **Stuck**: work that can't go on by itself and won't fail on its own. Each item leaves once its cause is fixed. A setup item doesn't list the same step again. The items:
  - A tool whose sign-in stopped working: "Gmail's sign-in stopped working.", how many agents and triggers use it, and who signed it in and when. **Sign in again** starts the tool's sign-in and brings you back to its page. The person who signed the tool in and the workspace's managers see it.
  - A runner gone for 15 minutes or more, offline or refused until it is updated, while open Jobs wait for it: "3 Jobs wait for the runner Office-mac." and since when. It counts only the Jobs you may open, and says "Work waits for the runner…" when only others' private conversations wait. A chat whose answer is finished doesn't count. **Open the runner** opens it in Settings. Managers see it.
  - A poll whose last 3 polls failed or were skipped: "The last 3 polls of New orders failed." and when it last tried. **Open the trigger** opens its agent's triggers. The trigger's person, who last saved it, and the managers see it. It leaves once a poll goes through or the trigger is turned off.
- **Failed**: runs of yours that failed by themselves. **Acknowledge** takes one out of your Inbox. The run stays failed. **Run again** starts a new Job from the same input, on an item of one Job of a schedule, a button, a poll, a webhook or a table change. See [Run a failed Job again](../automate/jobs.md#run-a-failed-job-again).
- **Updates**: notes your agents left you without stopping, such as "3 reply drafts wait in your Gmail Drafts; 2 messages needed nothing." Unread notes come first. **Mark as read** keeps a note in the list, muted, with the 20 latest read ones. Nothing waits on a note, so the Inbox count doesn't include it. See [Notes from your agents](#notes-from-your-agents).
- **Done**: the latest answered or expired items: up to 100 Questions and Approvals, and up to 100 notices.

When nothing waits, the page says "Nothing waits for you". At the bottom of the page, a line links to **Your profile**, where you choose what you hear about and how, and turn on notifications in this browser ([Notifications](notifications.md)).

Each item shows a tag (**Approval** or **Question**), the name of the agent or workflow and, when there is one, the trigger that started it, and **Open the run** to see the Job that asked. An item asked in a chat also carries **Asked in a chat**. When a schedule, a poll, a webhook, a change to a table or another Job’s start or end started the Job, and you may open its run, a line below says what started it and when, for example "Started by a new item its poll found, Dec 23, 2026, 2:02 PM" or "Started by a row changed in Clients, …". A trial of a trigger is your own start, so it gets no such line. Its Approvals are tagged **Trial** and their buttons say **Do it for real** and **Skip**: what you approve in a trial happens for real. It never shows the item or the row itself: **Open the run** does. While an Approval outside a chat waits, another line says what the Job did before asking, as the tools whose calls ended before it asked and how often (not the call it asks about, one still going beside it, nor one you denied), the most used first, for example "So far the Job used Read 3 times and Bash once." It names five tools at most and counts the others. A Done item says "Answered by you" or "Answered by the agent *name*", with the time.

An allowed Approval in Done also says what came of it:

- For an action of an installed tool, which Dispand calls itself: "Done." or "The tool answered with an error."
- For anything else, such as a command of Claude Code or Codex, Dispand never learns what the agent did with your answer: it says "The answer reached the agent." or "The Job ended before the answer reached it." It says the same for a tool call whose result Dispand didn't record, such as one your remembered answer let run, and for one the tool never answered (it timed out or its reply was lost): that tool may still have acted, so check before you ask again.
- For a set of proposed changes: how many were made, for example "2 of 3 changes made.", and how many were refused.

### Notes from your agents

An agent that works with nobody watching, such as one started by a schedule, can leave you a note at the end of its Job: what it did, and what waits for you elsewhere. The Job doesn't stop for it, and you don't answer it. Each note shows the agent's name, the trigger that started its Job when there is one, when it came, and **Open the run**.

- A note goes to the person an Approval of that Job would go to: the person who started the Job or owns its trigger, else the agent's creator, else the organization's owner. You see a note only while you can open every private agent and trigger its Job used.
- A Job leaves at most 3 notes, of at most 2,000 characters each. In a chat an agent doesn't leave notes: it writes to you in the chat.
- A note is the agent's own words, shown as plain text: a web address in it isn't a link. An agent that read text from outside the workspace, such as a mail, may have been misled by it, so check what a note says on the run before acting on it.
- A note's text goes with its Job's content after the retention period ([Retention](../workspace/retention.md)).
- You hear of notes on your devices or by e-mail only if you turn on **An agent leaves me a note** in **Your profile** ([Notifications](notifications.md)).

### See what an agent waits for

The **Inbox of** selector at the top shows **Me** by default. Pick an agent to see its own inbox, which holds the consults other agents addressed to it ([When agents ask agents or people](../agents/asking.md)). An agent's inbox is read only: its own Jobs answer it. It reads "Nothing waits for this agent" when empty. An agent's page has an **Inbox** link that opens the same view.

## Answer an item

How you answer depends on the kind of item.

### A Question

Pick an option for each question (some take several), or type your own answer in the **Other…** field, then select **Send answer**.

### A tool Approval

The card reads "The agent wants to use *tool*: *action*", with the action's description and, below them, the input the agent will send. When that input is longer than its box, the box can be reached with the Tab key and scrolled with the arrow keys. Select **Allow** or **Deny**. Outside a chat there is also an optional message box, "Optional message to the agent", which goes to the agent with your answer.

When it is offered, a group named **Remember this decision** lets you choose how long the answer holds. See [Tool permissions](permissions.md#remember-a-decision).

The first time an agent would use your own account on a tool, the card also says so. Selecting **Allow** then lets the agent use that account from now on, in your own conversations and in the Jobs of [your triggers that use it](../automate/triggers.md#private-triggers).

When a trigger's Job is the one that tried, the card shows no input, because the Job already went on without the tool. Your answer is for its later Jobs, and you are asked once.

One Approval allows exactly the call shown, once. If the agent asks again with other arguments, it asks again.

Some cards, such as publishing a branch or merging a pull request, describe the call in Dispand's own words: what it pushes or merges, read from GitHub or from what Dispand staged. The call itself then sits under **Show the exact call**, closed. When the call holds anything the card's words don't show, it stays open instead.

### Several Approvals for the same action

When two or more Approvals from the same agent for the same action of an installed tool wait for you, they stand together under a heading, such as "4 waiting: Gmail send_message, by Support agent". Each keeps its full card below it, with its own buttons.

- **Allow these 4** and **Decline these 4** answer the ones shown in one go. They work once every card was on your screen, from its top to its end. When another one arrives, look at it first. When an input is longer than its box, scroll that box to its end too: the card counts as seen only then.
- A card on which you typed a message or changed **Remember this decision** is left out of the group: the buttons don't answer it, the heading says "1 left for you to answer: you started a reply on it.", and it joins the group again once you clear the message and put the choice back.
- Each one is still its own answer: it is checked and recorded in the [Audit](../workspace/audit.md) as if you had answered it alone. The Audit rows of one go share an id, **Answered together**.
- With more than 10, the heading says "Showing 10 of 14", and the buttons answer only the 10 shown. The next ones show once those are answered.
- A line then says what happened, such as "Allowed 3. 1 was already answered.", and lists each one that wasn't answered and why. The others stay answered.

Nothing is remembered for later calls: to remember a decision, answer on a card. Different agents or actions are never answered together, nor are Approvals of a trial, proposals, checkpoints, an agent's own requests, or commands of Claude Code and Codex.

### An agent's own request

An agent can ask for approval in its own words. The card shows the agent's text and an **Approve** button instead of **Allow**. The agent waits for you however long it takes, and this request asks in every permission mode.

### A proposal

An agent that changes how the workspace is set up, such as Stem, proposes changes instead of making them. The card opens on what the changes achieve, in the agent's words, or on "The agent asks you to approve these changes. Approving lets it make exactly these, once each." It shows each change: a table as its fields will be, with what changes marked, triggers on a schedule under **Schedules**, and the rest one by one. In the Inbox you answer with **Approve** or **Deny**; in the chat, with **Approve** or **Decline**.

- Approving grants nothing beyond the listed changes. If one change is refused when the agent makes it, the changes already made stay made. If the server stops while the agent makes a change, the agent goes on from there once it runs again; a change that may already have been made is marked “cut short, may be done” and isn't made again by itself. Ask the agent to check: if the change was made, the agent records it and goes on; if not, the agent makes it under the approval you gave.
- If someone changes a workflow while a proposal to change it waits, approving doesn't undo their version: the agent's change is refused, and it proposes again from the workflow as it is.
- A trigger or a workflow shows only the settings that do something for what starts it. For example, a button shows neither **Jobs at once** nor **Jobs an hour**, since each press starts a Job.
- A change that can't be undone says "This can't be undone."
- A proposal can carry an **On approval** block. With more than one change, it opens with a short overview, such as "3 new agents can work on data in Ventures and Work". It is the last thing above the buttons. Under the overview, sections list who follows third-party instructions, what costs change and what will be lost. **Access and other details** opens who gains access, who receives information and what else starts running. Read them before you approve.
- A proposal holds at most 60 changes and 64 KiB.
- A proposed tool has an address and no key. After approval, a manager enters its key, or a member signs in, on the tool's page. The agent never sees either ([Tools](../tools/tools.md)). The chat then shows what still can't run in its setup card. Steps Stem asks you to do yourself, outside Dispand, join that card once you approve the proposal.
- Only the person the Approval was sent to can read and answer it. Anyone else sees "This asks for a proposal to be approved. Only the person it was sent to can read and answer it."
- Changing a budget, a limit per Job, a model's price, the budget time zone, the checkpoint or a workspace team needs a manager. A non-manager sees "Only someone who manages this workspace can approve this change. Ask one of them to make it, or decline it."
- A proposal holding any change that needs a permission (these, adding or deleting a tool, installing a plugin, adding a marketplace, or a page whose powers take one) can only be approved by someone who holds every permission it needs when they approve it. Managers and the owner hold them all. Anyone else who presses **Approve** sees "Only a person who manages the workspace can approve this. Ask one who does (…) to make the change, or decline it." with their names, and the proposal still waits. Anyone it is addressed to can decline it. An agent whose Job isn't a conversation can't ask someone who doesn't hold those permissions for such a change: it is refused, and told who can approve it. Only the person a proposal is addressed to can answer it, so a manager asked makes the change themselves, or asks an agent in their own chat.
- A request that names no attached proposal says "This request names a proposal that isn't attached to it. Approving approves these words only: no listed change."

Replying in the chat does not approve anything. It records "Answered in the conversation, not approved" and denies the Approvals waiting above your message.

### Confirming values

When an agent has gathered what it needs, it can ask "The agent has what it needs. Go ahead with these?" with **Go ahead** and **Not yet**. Before you pick **Not yet**, say what should change in the box "What should change? (for “Not yet”)".

### A checkpoint

After 100 Jobs from one cause by default, work pauses and the Inbox asks whether it goes on. The buttons are **Go on**, **Don't ask again for this goal** and **Stop this work**. See [Checkpoints and limits](../automate/checkpoints.md).

### A plugin update

When Stem merges values for a plugin update, the Inbox lists each value. Answer each one: until you accept a value, yours stays. A change to a **Managers only** table shows, to someone who is no longer a manager, only that a manager can change it. See [Plugins](../tools/plugins.md).

### A page's request

A [page](../data/pages.md#pages-that-ask-for-approval) can ask you to approve a change of rows. The card says who asks and from which page: "Ana Diaz asks you to approve, from the page Expenses". Under **If you approve** it shows the change, read with your rights, such as "Change a row in Expenses (Taxi 12/22)", every row a deletion names, with "Status: Pending → Approved". Under **If you decline** it shows the change the page gave for a no, or "Nothing changes.". When the row changed after they asked, the card says "This row changed after Ana Diaz asked." A note the page wrote comes last, quoted under **Note from the page**: it's the page's text, not Dispand's.

**Approve** makes the change with your rights, even if the page is closed, and **Decline** makes the change for a no, if any. Each button works only once what it changes has been read. If you can't open the table the change is about, the card shows none of it: you can only decline, and not at all when declining would change something too. **Open page** opens the page. **Stop requests from this page** withdraws what the page asks of you, and it can't ask you again: "Ana Diaz doesn't take requests from this page." is what it gets. Its card under **Done** then says "You don't take requests from this page." with **Take requests again**. A request can't be passed to a colleague or taken over. A request to one of your [teams](../workspace/people.md#teams-and-permissions) says "Asked of the team Finance: the first answer settles it.", and once someone else in it answers, your card says who: "Approved by Ben Ruiz."

### Other items

- A spending item, about a budget or a limit per Job that was reached, goes to every manager, and the first answer settles it for all. One about a [private agent](../agents/agents.md#what-managers-see) goes to its owner alone ([Budgets and spending](../automate/budgets.md)).
- A **Setup** item lists steps you still have to do. **Not now** takes it out of the Inbox; the list stays in the conversation.
- A manager's step a member sent you is an Approval of the parts of their setup that need permissions they don't hold. It goes only to people who hold every permission those parts need. The card says who asks and for which setup: "Lea asks you to approve what their “Mail desk” setup needs from a manager. Approving lets Dispand make exactly these changes, once each, and tells their agent to carry on." It shows those changes, not the member's conversation, and with them any change that names one (such as giving the new tool to an agent): review them all. **Approve** adds them and tells the member's agent to carry on, or **Deny** them.
- When the organization's owner exports the workspace, everyone in it gets a notice of their own: who did it, when, and that their private conversations are in the file. **Acknowledge** closes yours alone, once the workspace is released if it was exported to move ([Export a workspace](../workspace/export.md)).
- When the organization's owner [loads a copy](../workspace/export.md#load-a-copy) into the workspace, everyone in it gets a notice of their own: who did it, when, and that their private conversations are in it. **Acknowledge** closes yours alone.
- When someone else answers an item of an action that runs on your own Claude or ChatGPT subscription, the action goes on only once you select **Continue with this answer** ([Use your Claude or ChatGPT subscription](../runners/subscriptions.md)).

## Where a card shows

An item asked in a chat shows both in the chat and in the Inbox. Answering in one place updates the other. If it was answered elsewhere you see "This item was already answered, or it moved to someone else."

## Who receives what

**In a chat**, the Question or Approval goes to the person in the conversation, and to nobody else. One the chat's own agent asks waits with no time limit. A Question from an agent the conversation consulted waits 72 hours, then the agent is told that nobody answered. Each also appears in that person's Inbox, tagged **Asked in a chat**.

**Outside a chat**, an Approval goes to the first of these who can still open the workspace:

1. the person the run is for: who started it by hand, or the trigger's owner;
2. the agent's creator;
3. the organization owner.

**Outside a chat**, a Question goes to one person at a time, each with 72 hours to answer. The person who started the run by hand is asked first, whatever the agent's settings. Beyond that, it goes on only while the agent's **May escalate** isn't **Disabled**: to a person the agent picks (when nobody started the run by hand), then the agent's creator, then the organization owner. An item that reached you this way says why, such as "*name* didn't answer in 72 h". [When agents ask agents or people](../agents/asking.md) gives the full order, the settings and what the agent is told when nobody answers.

**What the Job used** counts too. Outside a chat, and for a checkpoint's Approval, an item goes only to someone who can open every private agent and trigger the Job used, and it moves on from someone who no longer can. When nobody nearer can, it goes to the organization owner. If the owner can't open them all either, the item never shows in their Inbox, on their devices or in their e-mail, and the Job keeps waiting. Anyone who may oversee private items, the owner included, still sees such a Job under **Workflows › Runs**, unnamed, with only when it started, its status and its cost, and can stop it.

**Passed or taken over**, an item from outside a chat waits for someone else. The person it waits on can pass it to a colleague, and a manager can take over one that has waited 24 hours for the same person. The new person must be a member or a manager who can open the run, and must hold every permission the item needs when it needs some. They answer it, and the person before them no longer can, though any manager can still resolve a plugin update from the plugin's page. A Question gives them a fresh 72 hours. **Remember this decision** isn't offered on such an item. What a chat, a private agent's or a private trigger's Job asks, an item about someone's own private account, a checkpoint, a spending item, an item of an action that runs on a personal subscription and a proposal to move a schedule onto its owner's own subscription can't be passed or taken over.

Consults between agents never reach a person's Inbox. A Question about a Job out of tries may say "*name* is looking at this. You can still decide.": an agent its trigger names may send it back first ([Done when](../automate/triggers.md)); it reaches your notifications only once the agent leaves it to you or doesn't decide within 60 minutes.

## Pass an item to a colleague

When an item waits on you and a colleague knows the answer, open **More for this item** on its card, in the Inbox or on the Job's page, and choose **Pass to…**. The Job's page offers it only while you are in that Job's workspace. The dialog **Pass this to a colleague** lists the people who may receive it, each with their role. Type in **Search by name** to narrow the list: it shows the first 50 matches, and says **Type to find more people.** when there are more. People who can't open what the item is about aren't listed. When there is nobody, the dialog says **Nobody else can open what this is about.**

Pick a person, then select **Pass to** and their name. The item leaves your Inbox and the page says **Passed to** and their name. No note goes with it: the Job's page already says what it is about. If the item was answered or moved while the dialog was open, the page says "This item was already answered, or it moved to someone else." If the pass fails, the dialog stays open with a line to try again. When the server refuses it, the dialog says why.

The person who receives it gets a push, if they set one up, and an Inbox item that says "*name* passed this to you." They answer it as their own, and **Remember this decision** isn't offered. They may pass it on again, to anyone who may receive it.

On the Job's page, under **Asked of**, a line says where the item is now: **Passed by** one person **to** another, or **Taken over by** a manager.

## Take over an item

A person who manages the workspace sees, on the Job's page, how long an item has waited: "Waiting on *name* since *time*." The page shows it only while you are in that Job's workspace. Once it has waited 24 hours for the same person, **More for this item** offers **Take over**. Before then, the line is shown and the button isn't. A dialog asks **Take over this Approval?** or **Take over this Question?** and says that the item moves to your Inbox and the person can no longer answer it. Focus starts on **Cancel**, and Escape cancels. Select **Take over** to confirm.

If the person answers first, the first saved answer wins, and the other sees "This item was already answered, or it moved to someone else."

## Expiry

- Approvals have no time limit.
- Stopping or ending a run expires its waiting items: "Expired: its run ended before an answer."
- If an agent is restarted while it waits, the item reads "The agent was restarted since it asked. Your answer will reach it as a message." Once the agent asks again, the old item reads "Expired: the agent was restarted and asked again."

## Read a Done item

A Done item shows how it was answered: "Approved", "Allowed", "Allowed for this run", "Allowed for this and future runs", "Denied", "Denied for this run", "Denied for this and future runs", or "Denied" followed by your message. A checkpoint reads "Went on", "Went on, without asking again" or "Stopped".

## Errors you may meet

- "Could not load the Inbox." Reload the page.
- "This can't be remembered: the tool or its permission has changed since." Choose **Allow** or **Deny** without remembering. The agent can ask again.

:::caution[Read what you approve]
An Approval on a tool that reaches outside Dispand can send out what the agent has read. For an agent that reads confidential data, keep its outside actions on **Ask before use** and read the input of each call.
:::
