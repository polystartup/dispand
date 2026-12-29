---
title: A workspace being moved
description: What waits, and what you can still do, during a move.
sidebar:
  order: 7
---

While the organization's owner moves a workspace to another server, nothing in it changes for a few minutes.

First it gets ready, for some 10 minutes. Every page says at its top: "Acme is getting ready to be moved. New Jobs wait, and those at work go on.", with your workspace's name. You can still change everything.

Then every page says: "Acme is being moved. Work starts again in a few minutes. You can read everything, but not change anything." Other workspaces of the organization work as usual.

A workspace its owner [exported to move](export.md#move-a-workspace) says since when instead, with how many webhook deliveries arrived since, and stays read-only until they release it.

## What you can still do

- Read everything: tables, pages, Jobs, chats, the Inbox.
- Change your own profile and this device's notifications.

Anything else you try to change, a new chat message, an answer or stopping a Job included, answers with the same sentence and changes nothing. Removing or deleting a person of the organization answers instead: "Acme is being moved: cancel the move first, then try again." [Connected apps](connected-apps.md) can read in a conversation they already have, and change nothing.

## What happens to the work

- **A Job or a chat at work ends its turn first.** The move waits for it, for its tool calls and for the notices on their way. The organization's owner can also stop it: it then says "Stopped by the move: run it again there." If the move is cancelled, or the workspace is released here, it says "Stopped while getting ready for a move that was cancelled: you can run it again here."
- **Every other session ends as the workspace gets ready**, and one in its turn as soon as that turn is over. A chat says so in its history. Nothing it had running in the background gives a result, nor does a turn it had just begun by itself. The conversation stays: your next message goes on from there.
- **A Job or a chat that waits for an answer** keeps waiting: its question stays open. Questions and Approvals can be read, and answered once the work starts again. The conversation then goes on in a new session.
- **A Job that waits for a time, a change or another Job** keeps waiting: nothing wakes it during the move. If the move is cancelled, its wait is checked again here. Where the workspace goes, the wait ends and the Job is told it can't be met there.
- **A runner that is offline holds the move up** until it is back, or until the owner marks it gone. So does one that runs sessions without containers, online or not, until the owner marks it gone.
- **New work waits.** Schedules, polls and table changes start nothing during the move.
- **Webhook deliveries are kept**, up to 100 for each trigger, and start their Jobs afterwards, in the order they came. Past that, a sender gets `503` and has to send again.
- **[Connected apps](connected-apps.md) stay connected.** One whose access runs out meanwhile is told to try again later.

Once the work is released, waiting work starts again within about a minute, in its usual order and within each trigger's hourly cap. A schedule that came due several times starts once.
