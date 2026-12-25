---
title: Export a workspace
description: Download an encrypted copy of a whole workspace, to move it to another install or keep as a backup, and release a workspace you exported to move.
sidebar:
  order: 8
---

The organization's owner can download a whole workspace as one encrypted file, to move it to another install or to keep as a backup. Nobody else can: not a manager, a member, an agent or a connected app.

## What goes in

Everything: tables, rows and files, agents, triggers, workflows, pages, skills, plugins and tools, the Jobs and their history, spending and the Audit. Also:

- the secrets: model keys, tools' headers and sign-ins, and what runners and connected apps reconnect with;
- how the workspace's people sign in: their passwords as hashes, never the passwords themselves;
- **each person's private conversations, pages and memory**, which nobody else can read in Dispand.

Whoever has the file and its passphrase can read all of it. The names and e-mail addresses of people who left stay with what they made, without how they sign in.

## Who is told

Everyone in the workspace gets a notice in their [Inbox](../inbox/inbox.md): who exported it, when, and that their private conversations are in the file. The [Audit](audit.md) keeps who did it, what for, and how many things went in, never what they say.

## Download the file

1. Open the account menu at the bottom of the sidebar, then **People**. Under **Move this workspace**, select **Download an encrypted copy**.
2. Dispand first checks that everything can go in. If something has to change to fit the file, such as a widget that names a field deleted since, the dialog lists it. It changes in the file, not in your workspace. A key or password that this install can no longer open, after a lost secret key, is left out and listed too: enter it again where the copy is loaded. If something can't go in, the dialog names it: fix it, then select **Check again**.
3. Choose what the copy is for:
   - **Move with this file**: the workspace stops working here and stays read-only until you release it.
   - **Keep a backup**: the workspace keeps working here.
4. Type a **Passphrase** of at least 12 characters, twice, or select **Suggest one** for five random words, then **Copy**.
5. Enter your password. Dispand asks for it again five minutes later. If you sign in without a password, sign out and in again, then come back within five minutes.
6. Select **Download**, and keep the window open until the file is saved.

The file is named after the workspace and the day, such as `acme-2026-03-04.dispand`. Dispand keeps no copy of it.

:::danger[Keep the passphrase]
Nobody can open the file without its passphrase, us included. If you lose it, the copy is lost. Keep it in a password manager, apart from the file.
:::

If the download stops before its end, nothing is saved, and the dialog checks the workspace again. The copy is checked once more as it is made, and everyone is told of it once that check passes. A large workspace takes minutes: the download goes on meanwhile. One copy is made at a time.

### If a skill is refused

An export refuses a skill whose `SKILL.md` frontmatter holds more than 50,000 values. It names the skill before it writes anything, so that you can shorten it.

## Move a workspace

With **Move with this file**, the workspace gets ready first: no new Job starts, and what is at work has 10 minutes to end. The dialog lists it: Jobs, sessions still running on a runner, calls of a tool, triggers checking for new items, notices on their way. The move goes on by itself once nothing is left. You can also:

- select **Stop the Job** to end the Jobs, whoever's they are, or **Stop it** when a session is listed too. The rest ends by itself within minutes;
- after 10 minutes, select **Keep waiting**;
- select **Cancel**, or close the window: new Jobs start again.

The dialog shows the time left: getting ready ends by itself after 30 minutes, and new Jobs start again.

### Idle chats

Getting ready ends the sessions that idle chats have on runners, and anything they left running in the background ends with them, such as a build or a server. Before you start, the dialog names the agents whose chats may still have something running, as far as their runners said. Each of these chats says in its history that its session was ended. The conversation stays: its next message goes on from there, in the copy or, if you cancel, here.

### A runner that is offline

A session on a runner that is offline may still be at work, so the move waits for it, even once its Job was stopped. It ends when the runner is back. If the machine is gone for good, [delete the runner](../runners/manage.md), or wait a day after it was last heard from.

A Job that waits, for an answer, a consent or a budget, isn't listed, unless another of its tools still runs: it goes into the file as it waits. After a long wait, Dispand may ask for your password again.

Then the workspace is held, before anything is read, and nobody changes anything, as [while a workspace is being moved](being-moved.md). It stays so, whether a file was made or not: [release it](#release-it) if you change your mind. If a download was cut short, select **Download** again without releasing it. Everyone gets a notice for each copy.

What webhooks send meanwhile, up to 100 deliveries for each trigger, goes into the file if it came before the file was made. If you release the workspace instead, their Jobs start here.

What webhooks send after the file was made isn't in it. This install keeps those deliveries, within the same 100 for each trigger, and the top of every page shows how many arrived: "3 deliveries arrived after the copy was made. They are kept here." Past 100, a sender gets `503` and has to send again. Point your webhooks to the new address soon after a move, and send again there what the old install counts.

A held workspace can also be kept as a backup. It stays held.

A copy may hold a workflow run whose Tool step was calling its tool: a backup's, or one that Dispand stopped in. There, the step has failed, with a message that says to check the tool, and never runs again by itself.

Then every page says at its top: "Acme was exported to move on Mar 4, 2026. This copy is read-only.", with your workspace's name.

### Release it

To use the workspace here again, the owner selects **Release Acme** at the top of any page, before or after the file is made, and confirms with their password. What waited starts again.

:::caution[Two copies at work]
If the copy was already loaded elsewhere, both will run the same triggers and schedules.
:::
