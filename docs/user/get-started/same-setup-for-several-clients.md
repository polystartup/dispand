---
title: The same setup for several clients
description: Export a working setup, then load it in each client's workspace.
sidebar:
  order: 6
  label: Same setup, several clients
---

Say a law firm's workspace has tables such as Clients, an Intake agent and the triggers that run it, and you want the same setup for the next client. You export it once and import it into each client's workspace. This guide takes you through it.

You need to be a manager of the workspace you export from, and a manager of each workspace you import into.

## Export from the workspace where it works

1. Open the account menu, then **Plugins**, then the **Installed** tab.
2. Click **Export setup**.
3. Set **Business name**. It names the file.
4. Under **What goes**, untick what the next client doesn't need. Everything that starts by itself arrives off. If you untick something another item needs, the dialog shows the problem under that item and **Download** stays off.
5. Read **Stays behind** and **Text that goes out**, below.
6. Click **Download**. You get `<business>.dispand-setup.json`. Dispand checks the setup again first and saves only what the dialog showed.

The export changes nothing in the workspace. See [Export a setup](../tools/plugins.md#export-a-setup) for the whole dialog.

## Check the text that goes out

Every text that goes out is shown in full under **Text that goes out**. Instructions often name the business, its prices or its customers. Change what shouldn't reach the next client in the workspace, and export again.

A value that looks like a key is highlighted: "Looks like a key: anyone with this file can read it." Move it out of the text and export again, or export anyway if you are sure. A text that holds a row's id is highlighted too: "Names a row of this workspace, which another workspace doesn't have."

:::caution[The file is plain text]
Anyone who holds the file can read all of it. Pass it only to the people who set up that client.
:::

## Import into each client's workspace

1. Open the client's workspace and send Stem the line "Propose this Dispand setup draft:" followed by the file's content, or give the file to your assistant first ([Draft a setup with your AI assistant](draft-with-your-assistant.md)).
2. Read the one proposal Stem makes.
3. Read **Notes from the setup** on the approval card: they list the tool actions that would be freer there and what stayed behind.
4. Approve it, or tell Stem what to change ([Review a proposal](../workspace/review-a-proposal.md)).

Do this once for each client. Nothing changes in a workspace until its manager approves.

## Finish in each workspace

What the file brings is the shape of the work. Each client then sets up their own side:

- Each client signs in to their own accounts on the tools. A tool from the catalog arrives with no sign-in, and needs its key. A tool you added by URL arrives with only the start of its address, such as `https://tools.example.com`: enter its full address on its page under **Tools**, then its key.
- Each client connects their own runner or harness ([Add a runner](../runners/add.md), [Harnesses](../agents/harnesses.md)).
- Set budgets and tool permissions for that workspace.
- Add the people and their roles ([People and roles](../workspace/people.md)).

## What stays behind

The dialog's **Stays behind** lists it by kind with the names, and for several kinds says what to do in the other workspace. In short: sign-ins and keys, the full addresses of tools added by URL, tools added by URL that you didn't tick or that nothing ticked uses, skills, pages, webhooks, budgets and limits, memory, rows and files, people and their roles, and harnesses and runners. A tool action that was Off or Ask here, or had a **Never when** limit, and would be freer there gets its own line, the same line is in the file's notes. See [Export a setup](../tools/plugins.md#what-stays-behind) for every kind.

The file is not a backup of a workspace.
