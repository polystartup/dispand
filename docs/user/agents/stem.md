---
title: Stem
description: Stem is the built-in agent of every workspace. It answers questions, proposes changes for a person to approve, and can review the workspace weekly.
sidebar:
  order: 1
---

Every workspace has one built-in agent called Stem. It knows how Dispand works, how your workspace is configured and the business it runs. Open it first: the app opens on a new conversation with Stem.

## What Stem does

- **Answers questions** about the platform, your setup and your business by reading them through its tools. For how to do something in Dispand, or what one of its words means, it answers from this user guide, for the version you run, and ends with a link to the page it used on the **Help** page.
- **Sets things up.** Ask it to create an agent, a table, a trigger or a tool. Agents, triggers, tools, deletions and spending changes go through a proposal that a person approves. A trigger it makes that starts by itself is off until you turn it on. Tables and fields it may create and change directly, as any agent with the **Change tables and fields** right can.
- **Guides you through setup steps** it can't do for you, such as signing in to a tool.
- **Reviews the workspace** every week, when you turn that on.

Stem is an agent like the others. Its page has the same tabs (**Settings**, **Triggers**, **Jobs**, **Memory**), and someone who holds **Change workspace settings** can change its system prompt, harness, model, tools, skills and tables, the text of the skills it carries included, make, change or delete its triggers that aren't Private (its chat among them), or open a Private one to others, and answer **Always** when it asks. Everyone else reads its settings, and its triggers that aren't Private, marked view only: it works in everyone's chats. A trigger they make on Stem is Private, theirs alone. Two things are fixed: Stem can't be deleted and it can't be renamed.

Stem starts with these settings:

| Setting | Value |
| --- | --- |
| What its Jobs may do | **Work on data** and **Change tables and fields**, on all tables |
| Learns | The workspace's memory |
| May consult | Auto |
| May escalate | Whitelist, nobody picked |
| Skill | The Dispand platform skill, which explains the product to it and holds this user guide |
| Trigger | **Chat**, and a weekly review that is off |
| Budget | $5 a day |

## First run

The first time someone opens the workspace, Stem needs a model to run on.

- A **manager** sees "One API key and we can start chatting." Choose **Anthropic** or **OpenAI** and paste the key. A key that starts with `sk-ant` picks Anthropic if you haven't chosen a provider. For **OpenAI-compatible**, enter the server's **Base URL** and add a key only if the server requires one. Choose **Connect** after the last field. Dispand checks the connection, saves a harness and starts Stem. Any key you enter is encrypted and used for this workspace only. Your provider charges for usage.
- To use Claude Code or Codex instead, choose **Use Claude Code or Codex instead**. It opens the CLI harness form, which needs a runner: see [Add a runner](../runners/add.md).
- A **member** sees "A workspace manager connects the AI model Stem uses." The page moves on by itself, within a few seconds, once a manager has added one.

If the provider refuses the key, the form says so: check that you copied all of it, or create a new one. If the key works but the provider refuses its calls, check the account's billing or the key's permissions. If Anthropic or OpenAI can't be reached or answers with an error, try again in a moment. If Dispand can't connect to your OpenAI-compatible server, the form names the address it tried or what the server answered: see [Create a cloud harness](harnesses.md#create-a-cloud-harness) for the address to use. Other harness types are described in [Harnesses](harnesses.md).

An empty conversation with Stem reads "Describe your business or use case and how you'd like to automate it." Two starters help you begin: **Set up an agent** and **Review my workspace**. Each puts a sentence in the message box for you to send or edit.

## Stem's icon

The dark shard with two bright eyes is Stem. In a new conversation it blinks and tilts toward your draft as you type. While the timer shows **Thinking**, a reflection moves up to the tip, down the right edge and along the base. The timer brightens as the reflection crosses the words, then dims again. When Stem uses a tool, the timer shows **Working** and the reflection moves faster.

A nod beside the time marks the end of a reply you watched. Check the reply or proposal to see what changed. Turn on reduced motion on your device to keep the icon and the timer text still.

## Proposals

For a change that needs a person, Stem, or any agent with the **Change tables and fields** right, posts a proposal. The proposal lists each change. You choose **Approve** or **Decline** in the chat, or **Approve** or **Deny** in the Inbox.

- Approving lets the agent make exactly the listed changes, once each.
- Replying in the chat approves nothing. A reply asks for changes.
- A change of what the workspace may spend goes through only when a manager approves it. If you don't manage the workspace, in a conversation it becomes a manager's step (see Setup steps).
- A limit on your own Claude or ChatGPT subscription, the share of a usage window at which Dispand stops using it, goes through only when you approve it yourself. A manager can't approve it for you. Ask for it in a private chat, one you haven't shared: anywhere else, the agent can't propose it.

The full rules are in [The Inbox](../inbox/inbox.md).

## Ready-made setups

Stem knows a few setups that already work, and can start you from one. Pick one under Stem's greeting in a new conversation, or, on a small screen, from the **Ready-made setups** button in the message box: it fills the message box with its name, for you to send. A link to `/assistant?starter=<id>` does the same, after you sign in if you aren't. You can also ask Stem for "a ready-made setup", or name what you want, such as chasing unpaid invoices. There are five:

- **Triage my inbox** (`inbox-triage`): new mail sorted into To answer, To read or Ignore, with replies drafted in Gmail. Needs Gmail (Gmail only for now) with a Google Workspace account: for a personal Gmail address, add [Gmail on a runner](../tools/gmail.md) to the agent yourself. Nothing is sent.
- **Chase unpaid invoices** (`invoice-chaser`): each weekday morning, a reminder written for each overdue invoice of an Invoices table, firmer as the delay grows. Tables only, or Gmail with a Google Workspace account to send them (each mail asks first).
- **Weekly business summary** (`weekly-summary`): every Monday, a summary of last week from the tables you choose.
- **Client follow-ups** (`client-follow-up`): each week, the clients to call back, with why and a suggested message.
- **Triage GitHub issues** (`github-issue-triage`): labels suggested, duplicates found and a first answer drafted for each new issue; labels and comments ask first.

Stem asks two or three questions to fit the setup to your business, then proposes it like any other setup. Its triggers that start by themselves arrive off: try one from its sheet (**Try it now** for a schedule; **Check**, then **Try it on this item** for a poll), and turn it on once the result is right.

Stem can also read plugins' release notes and write fixes for the people whose agents, workflows or triggers a new version changes. See [Stem reads release notes](../tools/plugins.md#stem-reads-release-notes).

## Setup steps

After a proposal, some steps can only be done by you: sign in to a tool, enter a tool's settings, connect a harness or a runner, or mark an outside step done. Stem shows them in a setup bar above the message box and in your Inbox. Each step has a button (**Sign in**, **Enter settings**, **Connect**, **See how**, **Set up** or **Mark as done**). Keys you enter go straight to the tool: the agent never sees them. In the Inbox, **Not now** takes the list out of the Inbox, and it stays in the conversation.

If you don't manage the workspace, a setup that needs a manager goes ahead without those parts (a tool such as Gmail, a plugin, a budget). Agents that need them are kept as drafts. A draft can't hold every setting, such as a model, skills or the agents it may consult: the card names what is left out ("The draft doesn't keep: …"), to add once the agent is made. The list gets a step such as "A manager adds Gmail". Pick a manager under it and choose **Send**, or ask Stem to send it to the manager you name. If it says "This conversation has ended. Send a message in it to go on, then send this step.", write in the chat first: a chat completes after 30 minutes without activity. The step then reads "Sent to …" until that manager approves it in their Inbox. If that person stops managing the workspace first, send it to another manager. Once approved, the parts are added, the step is done and Stem carries on. If the step shows **Send** again after it was approved, its parts weren't all added. Choose **Send** again: if adding them was cut short, what is left is added from that approval without asking a manager again (a change already underway when the server stopped may have been made: if Stem says so, check first; if it was made, tell Stem so it can mark it done, and if it is missing, choose **Send** again to ask a manager for it); if a part was refused, the step goes to a manager again once you have sorted out what Stem says. If someone changed a workflow the step saves, it can't be sent as it is: ask Stem to propose the change again. A declined step can be sent again too. If you decline the setup itself and Stem proposes it again, its new step replaces the old one, unless you sent that one and the manager hasn't answered yet.

## Weekly review

Stem has a trigger named **Review the workspace**. It runs every Monday at 09:00, one at a time, in the workspace's budget time zone at the time Stem was made. It is **off** by default.

To turn it on, open the account menu, then **Agents**, then Stem, then the **Triggers** tab. Open **Review the workspace**, turn off the **Off** switch and choose **Save**. Its proposals go to the trigger's owner: whoever opened Stem first, until someone takes the trigger over. See [Triggers](../automate/triggers.md#schedule).

The review looks for signals, such as an agent with no trigger, a table no agent works on, a tool that needs a sign-in, a Question or Approval open for more than three days, or a button pressed at the same hour often. It makes one proposal for each signal it can answer with a change. A tool that needs a sign-in or an open Question gets no proposal: Stem tells you about it instead. Once you decline a suggestion, the review leaves that signal out for 30 days.

When nobody is chatting with Stem, as in this review or any of its triggers but a chat, when another agent consults it, or in a workflow step that runs it, it works only with what everyone in the workspace may open: not with Private items, nor with Custom ones, even those its trigger's owner or the person whose work asked it is on the list of. In your own chat with Stem, it works with what you may open.

## Stem's budget

Stem is made with a budget of $5 a day. From then on it is an agent budget like any other: a manager changes it in the **Spending** section of Stem's **Settings** tab. **Edit in Spending**, below that section, opens the **Spending** page. See [Budgets and spending](../automate/budgets.md).

## Conversation controls

The conversation header shows who reads the conversation (**Private**, or **Shared with the workspace**), a button that starts a new conversation, and a button that expands the conversation to the full page (select it again, or press Escape, to leave). The full-page button is hidden on phones. See [Private and shared conversations](conversations.md).
