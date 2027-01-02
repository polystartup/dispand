---
title: Private and shared conversations
description: Every conversation starts private. See who can read what, how to share a conversation with the workspace or stop sharing, and what private runs mean.
sidebar:
  order: 5
---

A conversation is your chat with an agent. Every conversation starts private: only you, and the agent while you chat, can read it. Sharing is always your choice.

## Who sees what

| Who | Private conversation | Shared conversation |
| --- | --- | --- |
| You | Read and write | Read and write |
| Other members | Don't see it | Read it, can't write |
| Managers | See that it took place, what it cost and what it changed. Never what was said. | Read it, can't write |

The conversation header says **Private** or **Shared with the workspace**. On a conversation someone else shared, it says "Shared by" and their name. Everyone sees what a conversation changes in the workspace, such as an approved proposal.

In the sidebar, the menu above the conversations shows **Yours** by default: your own conversations, with "Shared" on the ones you shared, and **View All** to open **Your work**. Choose **Shared by others** for the conversations others shared, or an agent for its conversations and Jobs that you can open. Another person's private conversation never appears there. See [Getting around](../get-started/navigation.md).

## Share a conversation

1. Open the conversation and choose **Private** in its header. A conversation with no message yet has nothing to share.
2. Read what sharing shows: the whole conversation from your first message and everything that comes next, its files, its proposals and your answers, and what it asked other agents and what they did. It also lists what the conversation quoted from your other private conversations or your private memory with that agent. If it used your private account on a tool, it says "This chat used your private {tool} account. Once shared, everyone in the workspace reads what it brought back, and it stops using your account."
3. Choose **Share with the workspace**, or **Keep it private**.

A conversation in which a [private agent](agents.md#private-agents) worked can't be shared: "A private agent worked in this conversation, so it can't be shared."

Nor can one that used something not everyone in the workspace can open, such as your private triggers, agents or pages: its header shows **Private**, with no way to share it. The same goes for a conversation that read another of your private conversations that can't be shared for that reason, since it may quote it. If you try as it happens, sharing says why: "This conversation used {name}, which not everyone in the workspace can open, so it can't be shared." It names the item only if you can open it, and otherwise says "a restricted item".

If sharing fails, the conversation is still private ("Couldn't share this conversation. It is still private.").

Once shared:

- Everyone who can open the workspace can read it (only managers, if the conversation used a **Managers only** table: see [Tables](../data/tables.md); if its agents later use something not everyone can open, such as a private trigger an approved proposal made, only those who can open it), and it appears under **Shared by others** in their sidebar. New messages are shared as you send them.
- Only you can send messages in it. The message box warns that everyone in the workspace can read it.
- You get **Copy link**, to send the link to a teammate.
- A new session of its agents reads only what the workspace reads, and saves what it learns only to the memories its **Learns** setting allows. A session already running when you share keeps its private context and writes to your private memory until your next message starts a new session. See [Memory](memory.md).
- Its Jobs can start triggers set to **Another agent's Job**. A private conversation's Jobs never do. See [Triggers](../automate/triggers.md).

## Stop sharing

Open the share control in the header (**Shared with the workspace**) and choose **Stop sharing**. Only you can open it again. What people already read or copied, and what agents already used or saved, stays. If no answer comes back, the dialog says "No answer came back. Try again to know whether this conversation is shared."

## Runs inherit what started them

Only the Jobs a private conversation consults are private too. A Job started by a row the conversation's agent changes, through a **Table change** trigger, can be read by every member, row data included. What an agent learns in a private conversation goes to your private memory with that agent, not to the workspace. An agent you consult from a private conversation can't save anything to memory, because what it saves would reveal your question.

A conversation also lives on a machine when its agent works through Claude Code or Codex. Before you share it, the dialog names that runner, for example "It runs on build-01: that machine keeps a copy." On a runner installed without its container (a bare install), it adds that anyone who chats with an agent on that runner can have it read that copy. See [Bare install](../runners/bare-install.md).

## When someone leaves

If the person who started a conversation has left the workspace, it can't go on: the message box says so. A conversation ends when its person leaves, and its open Approvals with it: nobody else is asked them, and what they held stops. Retention rules also apply: see [Data retention](../workspace/retention.md).
