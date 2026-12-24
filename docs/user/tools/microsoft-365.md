---
title: Microsoft 365
description: Connect Outlook mail so agents can read mail and draft replies, and start a Job for each new inbox message. There is no send action.
sidebar:
  order: 3
---

Dispand reaches Outlook mail (Microsoft 365 work or school accounts, and personal Outlook.com accounts) through an open-source Microsoft Graph server that runs on a machine with a paired [runner](../runners/index.md). The catalog entry is **Microsoft 365 mail**.

:::hosted
On app.dispand.com, use the steps below, with a runner on your own machine.
:::

## What agents can do

The server is started with its mail actions only: listing and searching messages, reading one with its text and attachments, and creating a reply draft. Connecting it grants mail permissions and never calendar, files or Teams.

**It has no action that sends mail.** A reply stays a draft in your mailbox until you send it yourself.

When you give the tool to an agent, listing, reading and reply drafts run without asking. `get-mail-attachment-content` (an attachment's content) asks first, as does any other action the server lists. See [Tool permissions](../inbox/permissions.md).

## Sign in on the runner's machine

There is nothing to register in Azure: the server signs in with its own Microsoft app, through Microsoft's device code. Sign in as the same user the runner runs as, so the server finds the sign-in again. On a bare install, run this in a shell of that user:

```sh
npx -y @softeria/ms-365-mcp-server@0.175.0 --login --enabled-tools '^(list-mail-folder-messages|list-mail-messages|get-mail-message|read-mail-text|list-mail-attachments|get-mail-attachment-content|create-reply-draft)$'
```

On a container runner, the server runs inside the container, with its own home folder on the runner's volume. Run the same command there, so the sign-in lands where the server looks for it:

```sh
sudo docker exec -it dispand-runner npx -y @softeria/ms-365-mcp-server@0.175.0 --login --enabled-tools '^(list-mail-folder-messages|list-mail-messages|get-mail-message|read-mail-text|list-mail-attachments|get-mail-attachment-content|create-reply-draft)$'
```

1. Run the command. It prints a code and Microsoft's device page, `https://microsoft.com/devicelogin`.
2. Open the page in any browser and enter the code.
3. Pick the account and accept the permissions it lists (mail only).

Microsoft calls the app "unverified" on that page. Some organizations let only an administrator consent for their users. Then an administrator approves it once, from the same page or in Microsoft Entra (Enterprise applications > Consent and permissions).

The sign-in stays on that machine. Microsoft renews it as it is used; by default it expires after 90 days without use, and your organization may shorten that. When it stops working, the tool's calls and polls fail: run the command again.

## Add the tool

1. In Dispand, open the account menu, then **Plugins**, then the **Tools** tab. Click **Browse catalog** and pick **Microsoft 365 mail**.
2. Click **Copy** and add the snippet under `mcpServers` in the runner's `config.json`. See [Runner configuration](../runners/config.md). To poll for new mail (see below), also add `"pollable": ["list-mail-folder-messages"]` to that entry, next to `command` and `args`: the server marks all its actions as reaching the open internet, so the runner refuses to poll one that its configuration doesn't list under `pollable`, with "the action list-mail-folder-messages of microsoft-365 isn't read-only or reaches the open world, and this runner's config doesn't list it as pollable".
3. Restart the runner.
4. In Dispand, click **Pick the runner**, choose it, then click **Add tool**. Its actions are listed through the runner.

The server's version is pinned in the snippet.

## Start a Job for each new message

On an agent, add a **Poll** trigger and pick the tool. The preset reads the inbox folder only, so the agent's own drafts and sent replies never start Jobs. It reads messages received after the last poll, oldest first, 25 a page, following Microsoft's next link up to 20 pages a poll; the rest comes at the next poll. Each new message starts one Job. See [Triggers](../automate/triggers.md).

## Remove access

1. Delete the tool in Dispand.
2. On the runner's machine, run the same command with `--logout` in place of `--login`.
3. To revoke the app's access on Microsoft's side, remove it from [your account's apps](https://myapps.microsoft.com/) (work or school) or [your Microsoft account's privacy page](https://account.microsoft.com/privacy) (personal).
