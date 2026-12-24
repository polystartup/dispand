---
title: A paused workspace
description: What a workspace shows while it is paused, what you can still do, and what happens to its Jobs and to work that comes in meanwhile.
sidebar:
  order: 7
---

The organization's owner can have a workspace paused for a few minutes, for example while it is being moved to another server.

While it is paused, every page of it says at its top: "Acme is paused for a few minutes. Running Jobs are finishing: you can still answer their questions or stop them. You can read everything else, but not change it.", with your workspace's name. Other workspaces of the organization work as usual.

This isn't [Hold all automations](../automate/budgets.md#hold-all-automations), with which a manager stops only what starts by itself, for as long as they want, while people go on working. A pause doesn't end that hold: automations on hold before it still are after it.

## What you can still do

- Read everything: tables, pages, Jobs, chats, the Inbox.
- Answer a Question or an Approval that a running Job waits for, so that it can finish. An Approval that no running Job waits for, such as a manager's step of a setup, is refused until the pause ends, and so is a choice remembered for all future runs: allow or deny this call only, or for this run.
- Stop a running Job, if you may stop it at other times.
- Change your own profile and this device's notifications.

Anything else you try to change, a new chat message included, answers "Acme is paused for a few minutes. You can read everything, but not change anything." and changes nothing. [Connected apps](connected-apps.md) can read in a conversation they already have, and change nothing.

## What happens to the work

- **Running Jobs finish.** They keep their tools, and the files those return are kept. What a Job starts (another Job, a workflow run, a question to another agent) waits.
- **A workflow run** finishes the step under way and waits before the next one.
- **New work waits.** Schedules, polls, table changes and webhook deliveries start nothing during the pause.

Once the pause ends, waiting work starts again within about a minute, in its usual order and within each trigger's hourly cap. A schedule that came due several times starts once. See [Triggers](../automate/triggers.md) for how many webhook deliveries can wait. After the pause, new deliveries to a trigger get `429` until fewer than 100 wait for it; raising the trigger's hourly cap (**At most, Jobs an hour**) clears them sooner. With **One at a time** on, the waiting deliveries start one after another, so raising the cap doesn't clear them sooner.
