---
title: Memory
description: Memory holds short entries that agents read when a Job starts. Learn the scopes, who reads and writes each one, how to add and move entries, and the limits.
sidebar:
  order: 6
---

Memory is a set of short entries, one fact each, that agents read when their Jobs start. It is how an agent keeps what it learned for the next Job, and how you tell every agent how your business works.

Memory is not a log. What happened and what a Job did are in [Jobs](../automate/jobs.md) and your [tables](../data/tables.md).

## Scopes

| Scope | Who reads it | Who writes it |
| --- | --- | --- |
| **Workspace memory** | Everyone in the workspace, and every agent | People. Agents whose **Learns** includes the workspace's memory. |
| Agent memory | That agent | People, and the agent if **Its own memory** is on |
| Table memory | Agents working on that table | People, and agents with **Its tables' memory** on |
| **Your private memory** | You, and that agent when you chat with it privately | The agent, from your private conversations, when its **Learns** has any choice on |

Private memory is grouped by agent (**With** and the agent's name). It holds what each agent learned in your private conversations with it. Nobody else reads it. See [Private and shared conversations](conversations.md).

A Job starts with as much as fits of the workspace memory, its agent's memory, the memory of the tables it works on if it has **Work on data**, and, in a private conversation, your private memory with that agent. What doesn't fit is named in a closing line, and the agent reads it with `memory_read`. It reads memory as it is when the session starts. In a Job nobody chats in, such as a schedule, there is no private memory.

In a private conversation, an agent writes only to your private memory. A Job that used a restricted item writes to no memory others read: only to that item's own memory when it is the only one, or in a private conversation to your private memory. To write to a memory others read, an agent that can change the workspace makes a proposal for you to approve.

Set what an agent may write in its **Learns** setting. See [Create and edit agents](agents.md#learns).

## Where to find it

- Open the account menu, then **Data**, then the **Memory** tab: your private memory and the workspace memory.
- The **Memory** tab of an agent page: that agent's memory. Only its owner opens a [private agent](agents.md#private-agents)'s, and opening the agent to the workspace lets everyone read what is left there.
- The **Memory** tab of a table: what agents learned about it.

Any member can add, edit, remove and restore entries in the workspace, agent and table memories. Your private memory has no **Add entry**: you edit, remove, restore or move what agents wrote there.

## An entry

Each entry has:

| Field | Rule |
| --- | --- |
| **Path** | A file name ending in `.md`, in folders if you like: `clients/acme.md`. At most 120 characters, and unique within its memory. |
| **Name** | Up to 60 characters. |
| **Description** | One line, up to 150 characters, saying what the entry tells so an agent knows when to read it. |
| **Type** | **How the business works**, **How work is done**, **Facts** or **Where things are**. |
| **Body** | Up to 8,000 characters. |

## Add, edit and remove

1. Open the memory, then choose **Add entry**.
2. Fill in the fields and choose **Save**. A **Path** that an entry of this memory already has is refused ("An entry `<path>` exists already."): pick another, or edit that entry.
3. To change one, open it and choose **Edit**. To drop one, choose **Remove**. Removed entries are listed under **Removed**: open one and choose **Restore** to bring it back.

If an agent or another person changes an entry while you edit it, **Save** is refused, so you don't overwrite their text: "This entry changed since you started editing it. Nothing was saved: copy your text, then choose Cancel and Edit again."

Each entry shows who wrote it and when ("You", or an agent), with **Open the Job that wrote it** when a Job did.

## Entries agents wrote

An entry written by an agent that can't change the workspace is marked **Not read by agents that configure**. Agents that change the workspace ignore it until a person chooses **Accept** ("Accepting lets this entry instruct agents that configure the workspace."). If an agent changed the entry after you opened it, **Accept** is refused: close it, read it again, then accept. **Revert** brings back the entry's previous version; on an entry with no earlier version, it removes the entry.

## Move an entry

An entry in your private memory can move to a shared one. Open it, choose **Move to…**, pick the memory in **Where** (the workspace's memory, a table's memory or an agent's memory) and choose **Move**. The dialog reminds you: "Everyone in the workspace will read this entry, and agents will use it. It leaves your private memory."

## What deletes memory

Deleting an agent erases its memory, and the private memory of everyone who chatted with it, for good. Deleting a table erases that table's memory the same way. Only your own private entries can be moved, each person moves theirs; copy the entries of an agent or a table into another memory by hand first, because nobody can move them. See [Delete an agent](agents.md#delete-an-agent).

## Limits

A scope holds at most 100 entries, not counting removed ones. A full memory takes no new entry: "This memory holds 100 entries already: remove one first." When your private memory with an agent is full, the page says, for example, "Your private memory with Mail triage is full. Move or remove an entry so it can save more."
