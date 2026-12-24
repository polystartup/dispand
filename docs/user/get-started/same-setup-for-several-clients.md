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
3. Set **Business name**. It names the file and the proposal in the other workspace.
4. Under **What goes**, untick what the next client doesn't need. If an item is needed by another, the dialog says why, for example "Intake uses this table."
5. Click **Download**. You get `<business>.dispand-setup.json`.

The export changes nothing in the workspace. See [Export a setup](../tools/plugins.md#export-a-setup) for the whole dialog.

## Check the text that goes out

The file carries your text in full: every agent's instructions and description, every trigger's instructions and every workflow step's text. Instructions often name the business, its prices or its customers. Read **Text that goes out** in the dialog, then change what shouldn't reach the next client, in the workspace, and export again.

A value that looks like a key is highlighted: "Looks like a key: anyone with this file can read it." Move it out of the text and export again, or export anyway if you are sure.

:::caution[The file is plain text]
Anyone who holds the file can read all of it. Pass it only to the people who set up that client.
:::

## Import into each client's workspace

1. Open the client's workspace and paste the file to Stem, or give it to your assistant first ([Draft a setup with your AI assistant](draft-with-your-assistant.md)).
2. Read the one proposal Stem makes.
3. Approve it, or tell Stem what to change ([Review a proposal](../workspace/review-a-proposal.md)).

Do this once for each client. Nothing changes in a workspace until its manager approves.

## Finish in each workspace

What the file brings is the shape of the work. Each client then sets up their own side:

- Each client signs in to their own accounts on the tools. A tool arrives with its address, without the secret part, and needs its key.
- Each client connects their own runner or harness ([Add a runner](../runners/add.md), [Harnesses](../agents/harnesses.md)).
- Set budgets and tool permissions for that workspace.
- Add the people and their roles ([People and roles](../workspace/people.md)).

## What never travels

- sign-ins and keys;
- the secret part of a tool's address;
- runner tools and tools that can't be carried;
- skills written in the workspace;
- pages;
- webhook triggers and their secrets;
- budgets and limits;
- memory, rows and files;
- people, roles and approvals that people decided;
- harness and runner choices.

The file is not a backup of a workspace.
