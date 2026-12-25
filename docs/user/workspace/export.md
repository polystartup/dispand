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

If the download stops before its end, nothing is saved, and the dialog checks the workspace again. The copy is checked once more as it is made. A backup is told of once that check passes, a move as soon as the workspace is held. A large workspace takes minutes: the download goes on meanwhile. One copy is made at a time.

### If a skill is refused

An export refuses a skill whose `SKILL.md` frontmatter holds more than 50,000 values. It names the skill before it writes anything, so that you can shorten it.

## Move a workspace

With **Move with this file**, the workspace is held before anything is read. New work waits and nobody changes anything, as [while a workspace is being moved](being-moved.md).

If Jobs are at work, the workspace isn't held yet and the dialog says how many. Select **Download** again once they have ended, or stop them. A Job that waits, for an answer, a consent or a budget, isn't counted, unless another of its tools still runs: it goes into the file as it waits.

Once held, the workspace stays so, whether a file was made or not: [release it](#release-it) if you change your mind. If a download was cut short, select **Download** again without releasing it. Each time, everyone gets a notice.

A held workspace can't be kept as a backup, as its members couldn't be told: release it first.

A copy may hold a workflow run whose Tool step was calling its tool: a backup's, or one of a workspace held while it was at work. There, the step has failed, with a message that says to check the tool, and never runs again by itself.

Then every page says at its top: "Acme was exported to move on Mar 4, 2026. This copy is read-only.", with your workspace's name.

### Release it

To use the workspace here again, the owner selects **Release Acme** at the top of any page, before or after the file is made, and confirms with their password. What waited starts again.

:::caution[Two copies at work]
If the copy was already loaded elsewhere, both will run the same triggers and schedules.
:::
