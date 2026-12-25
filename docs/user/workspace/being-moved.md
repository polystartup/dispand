---
title: A workspace being moved
description: What a workspace shows while it is being moved to another server, what you can still do, and what happens to its Jobs and to work that comes in meanwhile.
sidebar:
  order: 7
---

While the organization's owner moves a workspace to another server, nothing in it changes for a few minutes.

Meanwhile, every page of it says at its top: "Acme is being moved. Work starts again in a few minutes. You can read everything, but not change anything.", with your workspace's name. Other workspaces of the organization work as usual.

## What you can still do

- Read everything: tables, pages, Jobs, chats, the Inbox.
- Change your own profile and this device's notifications.

Anything else you try to change, a new chat message, an answer or stopping a Job included, answers with the same sentence and changes nothing. [Connected apps](connected-apps.md) can read in a conversation they already have, and change nothing.

## What happens to the work

- **A Job at work is cut**, and goes on once the work starts again. What its runner did meanwhile is told then. A tool call that was under way may have run: it is never made again by itself. The Job's agent is told so, and a workflow's Tool step fails with "This tool call was cut, by a restart of Dispand or a move of the workspace, and may have run: check the tool before running again."
- **A Job that waits**, for an answer, a consent or a budget, keeps waiting. Questions and Approvals can be read, and answered once the work starts again.
- **New work waits.** Schedules, polls and table changes start nothing during the move.
- **Webhook deliveries get `503`**, and nothing of them is kept. A sender that tries again delivers later. For one that doesn't, send them again from its own page once the work starts.

Once the work is released, waiting work starts again within about a minute, in its usual order and within each trigger's hourly cap. A schedule that came due several times starts once.
