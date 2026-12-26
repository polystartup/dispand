---
title: Microsoft mail
description: Connect Outlook.com or Microsoft 365 mail so agents can search, read and draft mail, and start a Job for each new inbox message. Sending asks first.
sidebar:
  order: 3
---

The **Microsoft mail** tool reaches a mailbox through Microsoft Graph, called by the Dispand server itself: there is no server to install and no runner. It works with personal Microsoft accounts (Outlook.com, Hotmail, Live) and with work or school accounts (Microsoft 365). It doesn't reach Exchange servers run on premises.

Connect asks **Private or shared?**, with **Private** selected. A private account is your own mailbox, which an agent reads only for your own work. Anyone in the workspace whose agents are given a shared account can read the mailbox it is connected to. See [Private and shared accounts](tools.md#private-and-shared-accounts).

## What agents can do

| Action | Does | Asks first by default |
| --- | --- | --- |
| `search_messages` | Searches every folder, or the one you name, for words; without words, lists a folder (the inbox by default). Newest first, 50 a page. `since` keeps messages received at or after a time. | No |
| `get_message` | Reads one message: its headers, its body as text, and its attachments' names, types and sizes. | No |
| `get_attachment` | Gets one attachment as a file, at most 10 MiB. Attached messages and links aren't files. | No |
| `create_draft` | Saves a draft in your Drafts folder, new or as a reply (`replyToMessageId`), for you to review and send from your mail app. | No |
| `send_message` | Sends a message now, new or as a reply, to the addresses given, with the subject given, and keeps a copy in Sent Items. | **Yes** |

A reply joins the original's conversation. A draft reply keeps the original's subject and quotes it under your text. A draft reply given a `subject` is refused, as Microsoft wouldn't use it. `to` and `cc` given replace the people it would go to. A reply sent goes only to the addresses given, with the subject given, and doesn't quote the original.

When an agent asks to send, the question shows the whole message: the addresses, the subject and the text. What you approve is exactly what goes out: a draft or a message given something it can't use (a blind copy, an attachment, another subject for a draft reply) is refused, and the agent is told which. A draft you edit in your mail app afterwards is never sent by Dispand.

If Microsoft's answer to a send or a draft is lost, or doesn't come within 45 seconds, the agent is told that it may have gone through, and to check Sent Items or Drafts before trying again.

See [Tool permissions](../inbox/permissions.md) to change what asks first.

## Add and connect the tool

1. Open the account menu, then **Plugins**, then the **Tools** tab. Click **Browse catalog**, pick **Mail**, then **Microsoft**.
2. On the tool's page, click **Connect**. Microsoft's sign-in opens.
3. Pick the account, and accept the permissions Microsoft lists: read and write your mail, send mail as you, keep access, and read your profile.
4. You come back to the tool's page, which says "Connected" and lists the three actions.

Dispand keeps the sign-in encrypted and renews it by itself.

### Your organization's approval

With a work or school account, your organization may let only an administrator approve apps. Microsoft then says the app needs an administrator's approval, and may offer to ask for it. When an administrator has approved Dispand for the organization, connect again.

A personal Outlook.com account needs no approval.

If Microsoft sends you back without connecting, the tool says Microsoft refused the sign-in or it was cancelled.

## A client the install provides

The person who runs your Dispand install may set a Microsoft app (a client) for this tool. The tool's page then says "Uses the Microsoft client this install provides", and **Connect** signs in with it.

- A client you enter (**Enter a client id**) is always used instead. To go back to the provided one, clear the **Client id** field and click **Connect**.
- If the person running Dispand changes or removes the provided client, the tool asks you to re-authorize.

The provided client is used only for the catalog's **Microsoft mail** and [Microsoft calendar](microsoft-calendar.md) tools, and its secret goes only to Microsoft's sign-in. A workspace sees that a client is provided, never its secret.

:::self-hosted
To provide one, register an app in Microsoft Entra as in [Use your own Microsoft app](#use-your-own-microsoft-app), then set `MICROSOFT_OAUTH_CLIENT_ID` and `MICROSOFT_OAUTH_CLIENT_SECRET` in `.env`. See [Environment variables](../self-hosting/configuration.md).
:::

## Use your own Microsoft app

Without a provided client, register an app of your own in the [Microsoft Entra admin center](https://entra.microsoft.com):

1. Open **Entra ID**, then **App registrations**, then **New registration**.
2. Name it, and for **Supported account types** choose accounts in any organizational directory and personal Microsoft accounts. Dispand signs in at Microsoft's endpoint for all accounts, which refuses an app limited to one organization's directory.
3. Under **Redirect URI**, choose **Web** and enter your Dispand address followed by `/oauth/callback`, such as `https://dispand.example.com/oauth/callback`.
4. Click **Register**, and copy the **Application (client) ID**.
5. Open **API permissions**, click **Add a permission**, then **Microsoft Graph**, then **Delegated permissions**. Add `Mail.ReadWrite`, `Mail.Send`, `offline_access` and `User.Read`. For the [Microsoft calendar](microsoft-calendar.md) tool too, add `Calendars.ReadWrite`.
6. Open **Certificates & secrets**, click **New client secret**, and copy its **Value**. It is shown only once.
7. In Dispand, on the tool's page, click **Enter a client id**, enter the client id and the secret, then click **Connect**.

A client secret expires after at most 24 months. Before it does, create another one in the same place and enter it on the tool's page.

## Start a Job for each new message

On an agent, add a **Poll** trigger and pick the tool. The preset reads the inbox for messages received since the last poll, newest first, following the next page up to 20 pages a poll. Each new message starts one Job, a reply in a known conversation included. See [Triggers](../automate/triggers.md).

## Remove access

1. Delete the tool in Dispand.
2. To revoke Dispand's access on Microsoft's side, remove it from [your account's apps](https://myapps.microsoft.com/) (work or school) or [your Microsoft account's privacy page](https://account.microsoft.com/privacy) (personal). The tool then asks you to re-authorize.
