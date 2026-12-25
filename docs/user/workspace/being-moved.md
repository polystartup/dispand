---
title: A workspace being moved
description: What a workspace shows while it is being moved to another server, what you can still do, and what happens to its Jobs and to work that comes in meanwhile.
sidebar:
  order: 7
---

While the organization's owner moves a workspace to another server, nothing in it changes for a few minutes.

First it gets ready, for some 10 minutes. Every page says at its top: "Acme is getting ready to be moved. New Jobs wait, and those at work go on.", with your workspace's name. You can still change everything.

Then every page says: "Acme is being moved. Work starts again in a few minutes. You can read everything, but not change anything." Other workspaces of the organization work as usual.

## What you can still do

- Read everything: tables, pages, Jobs, chats, the Inbox.
- Change your own profile and this device's notifications.

Anything else you try to change, a new chat message, an answer or stopping a Job included, answers with the same sentence and changes nothing. [Connected apps](connected-apps.md) can read in a conversation they already have, and change nothing.

## What happens to the work

- **A Job at work ends first.** The move waits for it, for its tool calls and for the notices on their way. The organization's owner can also stop it, as a person does on the Job's page. One on a runner that is offline ends once the runner is back.
- **An idle chat's session ends.** The chat says so in its history. Anything it had running in the background ends too, and gives no result. The conversation stays: your next message goes on from there.
- **A Job that waits**, for an answer, a consent or a budget, keeps waiting. Questions and Approvals can be read, and answered once the work starts again.
- **New work waits.** Schedules, polls and table changes start nothing during the move.
- **Webhook deliveries are kept**, up to 100 for each trigger, and start their Jobs afterwards, in the order they came. Past that, a sender gets `503` and has to send again.
- **[Connected apps](connected-apps.md) stay connected.** One whose access runs out meanwhile is told to try again later.

Once the work is released, waiting work starts again within about a minute, in its usual order and within each trigger's hourly cap. A schedule that came due several times starts once.
