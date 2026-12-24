---
title: First steps
description: A tutorial from an empty workspace to a first working agent. Connect a harness, create an agent, chat with it, add a trigger and follow its Job.
sidebar:
  order: 3
---

This tutorial takes you from an empty workspace to an agent that works on a schedule. You need to be a workspace manager or the organization owner (the person who set the workspace up), because connecting a harness is a manager's task.

## Before you start

:::self-hosted
Install Dispand first. Follow [Install with Docker Compose](../self-hosting/install.md): it ends with the setup screen, where you create the owner account. Dispand then signs you in and opens the app.
:::

:::hosted
Sign up first and choose a plan: see [Sign up](sign-up.md). After checkout, Dispand opens your workspace.
:::

You also need one of these:

- An API key from Anthropic or OpenAI, or the base URL of an OpenAI-compatible server and a key if it requires one.
- A Linux machine you control, to run Claude Code or Codex through a runner, plus an Anthropic API key for Claude Code (or an OpenAI key for Codex) that the runner holds as its model key. See [Runners](../runners/index.md).

:::note
A Claude or ChatGPT subscription enrolled on a container runner serves your own work: the Jobs and chats you start by hand, and the Jobs of your own schedules, unless a schedule is kept on the workspace's model key. Other people's schedules and table changes and polls use the runner's model key: see [Use your Claude or ChatGPT subscription](../runners/subscriptions.md). To run scheduled work on the machine's own CLI login, use a [bare install](../runners/bare-install.md), which has no sandbox.
:::

## 1. Open the workspace and meet Stem

Opening the app lands on a new conversation with Stem, the workspace's built-in assistant. Stem needs a model first. On a first run, a manager sees "Let's get to work." and "One API key and we can start chatting.", with a field to paste a key. A member sees that a workspace manager connects the model, and waits for one to do it.

Once Stem runs, each new conversation with it opens on "Describe your business or use case and how you'd like to automate it."

You can also find your way around with [Getting around](navigation.md).

## 2. Add a harness

An agent needs a harness to run on. Pick one path.

**With a model API**

1. In the Stem chat, choose your provider. For **Anthropic** or **OpenAI**, paste your key into **Paste API key**. If you paste a key starting with `sk-ant` first, Dispand selects Anthropic.
2. For **OpenAI-compatible**, enter the server's **Base URL**. Fill in **API key (optional)** only if the server requires one.
3. Choose **Connect**. Dispand checks the connection and creates a cloud harness. If a **Default model** field appears, pick a model and choose **Connect** below it. Stem then starts, and the chat opens.

If the key is refused, Dispand says so: check that you copied all of it, or create a new one. If the provider accepts the key but refuses its calls, check the account's billing or the key's permissions.

You can add more harnesses later, or set up one by hand: open the account menu, then **Harnesses**, then **New harness**, then **Cloud**. See [Harnesses](../agents/harnesses.md).

**With Claude Code or Codex**

1. In the Stem chat, choose **Use Claude Code or Codex instead**. The **New CLI harness** form opens. Later, the same form opens from the account menu, then **Harnesses**, then **New harness**, then **CLI**.
2. Under **Runner**, choose **Add a runner…** and set up the machine under **1. Set up a machine**. For Codex on the **Docker Compose** target, install gVisor first: see [Install gVisor](../runners/docker-compose.md#install-gvisor). The other targets install it for you.
3. Under **2. Pair it**, copy the **Pair command** and run it on the machine. It shows a link and a short code. Open the link signed in as a manager, check that the page shows the same code and this machine, name the runner and approve it. The code expires after 10 minutes. The harness form comes back as soon as the runner comes online. See [Add a runner](../runners/add.md).
4. On the machine, run the **Model key command**. The model key is the credential the runner's Claude Code or Codex sessions run on, scheduled Jobs included. The command asks for the key, then restarts the runner. It is written for Claude Code (`anthropic`): for Codex, replace `anthropic` with `openai`.
5. Back on the form, the new runner is picked. Give the harness a **Name**, pick the **CLI** (Claude Code or Codex), keep **Permissions** on **Ask before acting** (commands and file edits ask you first, except what a remembered CLI permission allows and the commands Codex knows as read-only; Dispand tools follow each agent's own settings, see [Permission modes](../agents/harnesses.md#permission-modes)), and choose **Create harness**. Stem then starts on it.

**Create harness** stays off while the hint under **Runner** says the runner hasn't reported Claude Code, for example "build-01 hasn’t reported Claude Code." Wait for the runner to restart. If the hint stays, see [Add a runner](../runners/add.md#after-pairing).

A bare install has no model key: it runs on the machine's own CLI logins. See [Model keys and machine logins](../runners/credentials.md).

## 3. Create an agent

You can ask Stem ("Set up an agent" is one of its starter prompts) and approve what it proposes. This tutorial creates one by hand.

1. Open the account menu, then **Agents**, then **New agent**. If you see **Add a harness first**, go back to step 2.
2. Fill in **Name** (for example `Weekly summary`) and **Description** (what it is for).
3. Open **Model** and pick the harness, then keep its default model or pick another.
4. Write the **System prompt**: what the agent is and how it works. For example: "You write a short summary of what happened in the workspace this week."
5. Choose **Create agent**. The **Agents** list opens with "Agent saved." Skip **Configure a manual workflow**: this tutorial adds a trigger in step 5.

The other settings (skills, tools, what its Jobs may do with tables, memory, who it may consult) are covered in [Create and edit agents](../agents/agents.md). You can leave them as they are for now.

## 4. Chat with it

1. In the sidebar, choose **New conversation**.
2. Choose the button by the message box that shows the agent and model (Stem at first), then pick your agent in its **Agents** column. See [Chat with agents](../agents/chats.md#start-a-conversation).
3. Type a message in the **Message** box. **Enter** sends it, **Shift+Enter** makes a new line. On a phone or a tablet with no mouse or trackpad, the Return key makes a new line: tap the send button (the arrow).

The agent answers in the conversation. If you send a message while it is working, the message is queued and sends when it finishes its turn. The stop button, a square beside the message box, interrupts the current turn. More in [Chat with agents](../agents/chats.md).

A new conversation is private to you. See [Private and shared conversations](../agents/conversations.md).

## 5. Add a trigger

A chat is one trigger. To make the agent work on its own, add another.

1. Open the agent: the account menu, then **Agents**, then the agent's name.
2. Open the **Triggers** tab and choose **New trigger**.
3. Fill in **Name**, for example `Every morning`.
4. Under **Starts with**, choose **Schedule**. The default is every day at 09:00, in the workspace's budget time zone, or your browser's when none is set.
5. In **Instructions**, write what the agent is asked to do each time the trigger fires, for example "Summarize this week's activity."
6. Choose **Create trigger**.

The other choices are **Chat**, **Button**, **Table change**, **Poll** and **Webhook**. See [Triggers](../automate/triggers.md). The schedule fires at its next time. To try it now, add a **Button** trigger as well and choose **Start** next to it in the list. On a CLI harness, a Job you start by hand runs on your own enrolled subscription, and so does the Job of a schedule you own, unless it is kept on the workspace's model key (**Runs on**): a nightly schedule spends your plan, and pauses, without moving to the model key, when the plan can't be used. See [Use your Claude or ChatGPT subscription](../runners/subscriptions.md). See [Model keys and machine logins](../runners/credentials.md).

A runner must also be online at the scheduled time. A Job for a runner that is off, such as a laptop that sleeps, waits and starts when the runner reconnects: for work on a schedule, use a machine that stays on.

## 6. Follow the Job

Each time a trigger fires, the agent gets a Job.

- The agent's **Jobs** tab lists the Jobs it made.
- Open the account menu, then **Your work**, to list your own runs.
- Choose a Job to open its run page: status, spend so far, steps and transcript. **Stop** ends the Job.

Your chats are listed in the sidebar under **Conversations**, each with a state such as **Working**, **Needs an answer** or **Completed**. Jobs from other triggers, such as a schedule, aren't listed there. See [Jobs](../automate/jobs.md).

## 7. Answer the Inbox

When the agent needs you, an item appears in the **Inbox** row of the sidebar, with a count. In a chat, the agent asks you. A scheduled Job asks a person a Question only if the agent's **May escalate** setting allows it, and a new agent's is **Disabled**: see [When agents ask agents or people](../agents/asking.md). Approvals from a scheduled Job come to you, as its trigger's owner, whatever **May escalate** says, and the Job waits until you answer. On a CLI harness with **Ask before acting**, that includes each command the agent runs, except what a remembered CLI permission allows and the commands Codex knows as read-only. See [Who receives what](../inbox/inbox.md#who-receives-what).

Open the Inbox:

- For a Question, pick an option or write an answer, then choose **Send answer**.
- For an Approval of a tool action, choose **Allow** or **Deny**, and decide how long your answer lasts.
- For a proposal, choose **Approve** or **Deny** (in the chat: **Approve** or **Decline**).

See [The Inbox](../inbox/inbox.md). To get a notification when something waits, turn on browser notifications in the Inbox: [Notifications](../inbox/notifications.md).

## Next

- Give the agent a table to work on: [Tables](../data/tables.md).
- Connect a tool such as Gmail: [Tools](../tools/tools.md).
- Set spending limits: [Budgets and spending](../automate/budgets.md). By default the workspace may spend $50 a month, and a Job outside a chat $5.
- Invite your team: [People and roles](../workspace/people.md).
