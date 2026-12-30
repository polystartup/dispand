---
title: Export a workspace
description: Move a workspace with an encrypted copy, or back it up.
sidebar:
  order: 8
---

The organization's owner can download a whole workspace as one encrypted file, to move it to another install or to keep as a backup. Nobody else can: not a manager, a member, an agent or a connected app.

## What goes in

Everything: tables, rows and files, agents, triggers, workflows, pages, skills, plugins and tools, teams, saved cases, the Jobs and their history with their helpers, spending and the Audit. A trigger on hold stays on hold. Also:

- the secrets: model keys, tools' headers and sign-ins, and what runners and connected apps reconnect with;
- how the workspace's people sign in: their passwords as hashes, never the passwords themselves. Some people may have to sign up again, with the same e-mail address, where the copy is loaded: the dialog says how many. On an install that several organizations share, only your own sign-in goes in the copy: no one else's password or second factor, and everyone else is invited where it is loaded. Their private conversations, pages and memory still go in;
- **each person's private conversations, pages and memory**, which nobody else can read in Dispand.

Whoever has the file and its passphrase can read all of it. The names and e-mail addresses of people who left stay with what they made, without how they sign in. Pending invitations go in, but not expired ones: loading the copy sends nobody an invitation that had run out.

## Who is told

Everyone in the workspace gets a notice in their [Inbox](../inbox/inbox.md): who exported it, when, and that their private conversations are in the file. The [Audit](audit.md) keeps who did it, what for, and how many things went in, never what they say.

## Download the file

1. Open the account menu at the bottom of the sidebar, then **People**. Under **Move this workspace**, select **Download an encrypted copy**.
2. Dispand first checks that everything can go in. If something has to change to fit the file, such as a widget that names a field deleted since, the dialog lists it. It changes in the file, not in your workspace. A key or password that this install can no longer open, after a lost secret key, is left out and listed too: enter it again where the copy is loaded. If something can't go in, the dialog names it, or for a file of someone's private conversation, whose conversation it is: fix it, then select **Check again**.
3. Choose what the copy is for:
   - **Move with this file**: the workspace stops working here and stays read-only until you release it.
   - **Keep a backup**: the workspace keeps working here.

   A shared install only exports: where several organizations share the install, there is no choice, and the copy is a backup. The workspace keeps working here, and is moved by loading the copy elsewhere.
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

A shared install only exports, so this section is for an install of one organization. With **Move with this file**, the workspace gets ready first: no new Job starts, and every session ends. What is at work has 10 minutes to end. The dialog lists it: sessions, Jobs, runners that hold the move up, calls of a tool, triggers checking for new items, notices on their way. The move goes on by itself once nothing is left. You can also:

- select **Stop it**, or **Stop them**, to end the sessions and the Jobs now, whoever's they are. Each says "Stopped by the move: run it again there." The rest ends by itself within minutes;
- after 10 minutes, select **Wait** for 10 more;
- select **Cancel move**, or close the window: new Jobs start again. A Job you stopped then says "Stopped while getting ready for a move that was cancelled: you can run it again here."

The dialog shows the time left: getting ready ends by itself after 30 minutes, and new Jobs start again. If your confirmation runs out while it waits, the dialog asks for your password again, and the workspace stays getting ready meanwhile.

### Every session ends

Getting ready ends each session of every chat and Job. One between turns, or waiting for an answer, ends at once. One in its turn ends as soon as that turn does. Nothing a session had running in the background, such as a build or a server, gives a result after that. Before you start, the dialog names the sessions that may have something running, as far as their runners said.

The conversations stay, and so do the Questions and Approvals that wait. An Approval a [page](../data/pages.md) asked for doesn't go into the file: the copy says how many stayed here, and the page can ask again there. A chat says in its history that its session was ended. Its next message, or your answer, goes on from there in a new session, in the copy or, if you cancel, here.

### A runner that holds the move up

The move waits until every runner has said that its sessions are gone. The dialog names a runner that hasn't:

- **It is offline**, with sessions that may still be at work, even once their Jobs were stopped. Start it again.
- **It hasn't connected since Dispand was updated**, so Dispand doesn't know what runs on it. Start it.
- **It runs sessions without containers**, so Dispand can't make sure that what they started has ended, online or not, even once it is stopped. Mark it gone to move without it.

If the machine is gone for good, or to move without a runner, select **Mark Laptop gone**, with your runner's name, then **Mark it gone**. This revokes the runner: it must be paired again to be used, and its Jobs and chats that aren't over fail. It doesn't end anything still running on that machine. Its harnesses stay: pick another runner for each [harness](../agents/harnesses.md) to use them again.

A Job that waits, for an answer, a consent or a budget, goes into the file as it waits. A Job whose agent set it waiting goes on at once in the new install, even before its deadline: it is told that its wait couldn't come with it, and decides what to do next. After a long wait, Dispand may ask for your password again.

Then the workspace is held, before anything is read, and nobody changes anything, as [while a workspace is being moved](being-moved.md). It stays so, whether a file was made or not: [release it](#release-it) if you change your mind. If a download was cut short, select **Download** again without releasing it. Everyone gets a notice for each copy.

What webhooks send meanwhile, up to 100 deliveries for each trigger, goes into the file if it came before the file was made. If you release the workspace instead, their Jobs start here.

What webhooks send after the file was made isn't in it. This install keeps those deliveries, within the same 100 for each trigger, and the top of every page shows how many arrived: "3 deliveries arrived after the copy was made. They are kept here." Past 100, a sender gets `503` and has to send again. Point your webhooks to the new address soon after a move, and send again there what the old install counts.

A held workspace can also be kept as a backup. It stays held.

A copy may hold a workflow run whose Tool step was calling its tool: a backup's, or one that Dispand stopped in. There, the step has failed, with a message that says to check the tool, and never runs again by itself.

Then every page says at its top: "Acme was exported to move on Mar 4, 2026. This copy is read-only.", with your workspace's name.

### Release it

To use the workspace here again, the owner selects **Release Acme** at the top of any page, before or after the file is made, and confirms with their password. What waited starts again. A Job you stopped for the move then says "Stopped while getting ready for a move that was cancelled: you can run it again here."

:::caution[Two copies at work]
If the copy was already loaded elsewhere, both will run the same triggers and schedules.
:::

## Load a copy

Only the organization's owner loads a copy. It goes into a workspace with nothing in it yet, or into the one it was moved from, while that one is still read-only: the copy then replaces what that one holds.

1. Open the account menu at the bottom of the sidebar, then **People**. Under **Move this workspace**, next to **Load an encrypted copy**, select **Load…**. In a workspace that already holds anything a new one doesn't, such as a table, an agent, a team, another person or an invitation, the button is off and the row says why.
2. **Choose a file**: pick the `.dispand` file, then select **Continue**.
3. **Passphrase**: enter the passphrase the copy was made with, and your password. Dispand asks for your password again five minutes later.
4. **Upload**: keep the page open. If the connection drops, the upload goes on by itself once it is back. If you reload or close the page, choose the same file again in the same browser: the upload goes on from where it stopped. What was sent is kept for a day, encrypted.
5. **Check**: Dispand reads the whole file. Nothing is loaded yet. A large copy takes minutes.
6. **Review**: read what arrives, what changes as it is loaded, which tools and apps to sign in to again, what each runner needs and who comes, including everyone who will be invited. Compare the name and address of the workspace in the copy with yours. For a backup from another address, the review first tells you to stop the workspace it comes from.
7. Select **Load**, enter your password if it is asked, then **Load** again. Everything is loaded, or nothing is. Loading a copy trusts what is in it: load only a copy that you, or someone you trust, made.

Then the page says "Acme has arrived", with your workspace's name, and lists what is left to do. It says that everything is running only once nothing is. Copy the invitation links before you leave it: they are shown only there. For a new link, invite the person again in **People**.

Everyone in the workspace gets a notice in their [Inbox](../inbox/inbox.md): who loaded the copy, when, and that it has their private conversations. The [Audit](audit.md) keeps it too.

### If a copy is refused

The page says why, and nothing is loaded:

- **That passphrase doesn't open this copy.** Enter it again: the file isn't sent again.
- **This file isn't an encrypted Dispand copy.** Choose the file the export saved.
- **Update this install**: a newer version of Dispand made the copy, or something in it, such as a permission of a page, that this version doesn't know. A copy loads only on an install at least as new as the one that made it: update this one first, then load the copy again.
- **This copy is damaged**: download or copy the file again.
- **Not enough room on this install**: free some space on its disk, then select **Try again**.
- **This copy is over a limit**: for example, its files take more than the organization may keep.

### Who comes with it

You are the owner of what you load. What happens to everyone else depends on the install:

- **It has no other workspace**: everyone comes back with a complete account, their role and their private things. An account already there, with the same e-mail address, keeps its own password and profile. Someone who signed in with a provider may have to do it again: the list of what is left to do names them. Someone who is also in another organization, or anyone but you in a copy from an install that several organizations share, has no sign-in in the copy: they are invited, as below.
- **It has other workspaces**: a copy never makes anyone a member, and never tells you who has an account there. Everyone is invited with their role, and you get a link to send each of them, good for 7 days.

Someone invited this way joins when they accept, with the e-mail address the copy has for them. If they have an account already, they sign in with it: their password and profile don't change. Until then:

- Their private conversations, pages and memory are kept apart. You see how many there are, never what they say.
- What they made for everyone is under your name. Until its owner accepts the invitation, a Custom item belongs to the person who loaded the copy. It keeps its list, and you open and manage it as its owner.
- They are in none of the workspace's teams.
- Their schedules, and their triggers that start by themselves (table changes, polls and webhooks), stay off, and say "Off until Bob accepts their invitation." To use one without waiting, open it and choose **Make it mine**: it stays yours.
- Their private agents and triggers stay theirs alone: nobody sees them, you included, and nothing runs them.
- Their chats and buttons keep working for everyone else. What someone starts with one is theirs, and runs on their own subscription or the workspace's model key, never on the subscription of the person who hasn't accepted.

When they accept, all of it is theirs again at once, their places in teams included, and each trigger or schedule that waited is on or off as it was in the copy.

If you make another copy before they accept, it has what is kept for them too: nothing is lost by moving the workspace again.

:::caution[Private things don't wait forever]
What is kept for someone who hasn't accepted is deleted after the times set for conversations and for deleted people in [retention](retention.md).
:::

### What is left to do

The list on the page has what applies to your copy:

- **Runners** reconnect by themselves when the address is the same. At a new address, run the command it gives on each machine, once the copy is loaded: `dispand-runner move --server` with the new address. The runner comes back as itself, with its harnesses, its settings and its sign-ins: there is nothing to approve. Its line says "Office machine is connected." as soon as it is, without a reload. Until then, its agents' Jobs wait, and the page of each says "Work waits for the runner Office machine."
  - If the command says that Dispand doesn't know this runner, the copy isn't loaded there yet. Nothing was changed.
  - If it says that the address doesn't answer as a Dispand that knows this runner, check the address you typed. Nothing was changed.
  - If it only lists the commands the runner has, the runner is too old to move: update it first, as **Harnesses › Runners** says on the old install.
  - If another workspace of this install already has the runner, the page gives a command that pairs it as another runner. Pick that one for your [harnesses](../agents/harnesses.md).
- **People who signed in with a provider**, Microsoft for example, are listed when that sign-in couldn't come with them: "Bob: sign in with Microsoft again".
- **Invitations** say whether Dispand e-mailed them: "Bob: invitation e-mailed." When it didn't, the line says "Bob: invitation not e-mailed. Send them the link." with **Copy link**.
- **Personal subscriptions** come with a copy, but none is used until its person enrolls it again on its runner, in **Harnesses › Runners**: "Ada: enroll the Claude Code subscription again." Until then, the Jobs that run on it wait, and say that it needs a new sign-in.
- **Access tokens** never come with a copy: each person makes theirs again in **Connected apps**, and the list names each one: "Ada: make the access token Monthly report again."
- **Commands a trigger's Done when runs** never come with a copy: only a manager of this install sets one. The trigger keeps its other checks, and its Jobs are no longer checked by a command until a manager sets it again on the trigger. A Job that was waiting for you about its check still asks: accept it without proof, or mark it failed, since nothing can run it again here.
- **Tools you signed in to** need a new sign-in at a new address.
- **Your own accounts** on a tool where each person connects their own never come with a copy: each person connects theirs again in **Tools**, and is asked again which agents may use it. A private trigger that used one uses none until its owner turns that on again.
- **Plugins whose files run in agents' sessions** come with a copy, but those files run only once this install has fetched and checked them itself. When it can't, the plugin's files stay off and the list names it: "The files of the plugin greeter that agents' sessions run wait until this install fetches and checks them: they are off meanwhile. A manager approves them in Plugins, which does that."
- **Connected apps** and **browser notifications** go on only at the same address, on an install with no other workspace. Anywhere else, connect the apps and turn notifications on again.
- **A backup loaded at a new address**: stop the workspace it comes from first, or both run the same triggers and schedules.
