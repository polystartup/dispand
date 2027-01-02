---
title: Other mail providers (IMAP)
description: Connect a mailbox by IMAP with an app password, so agents can search, read, draft and send mail, and start a Job for each new message.
sidebar:
  order: 3
  label: Mail by IMAP
---

For a mailbox at iCloud, Yahoo, Fastmail, GMX, WEB.DE, Orange, Free, La Poste, Zoho, your company's own mail server and most other providers, Dispand connects by IMAP. It signs in with an **app password**: a password your provider makes for one app, which you can revoke without changing your usual password. Dispand connects to the mailbox itself: nothing to install, and no runner.

For Gmail, use [Gmail](gmail.md). Outlook.com, Hotmail and Live addresses don't accept passwords from other apps: Dispand says so as you type one, with a **Sign in with Microsoft** button that opens [Microsoft mail](microsoft-mail.md).

**Agents can read the mailbox you connect and save drafts in it.** A shared mailbox serves the whole workspace: connect one only if every agent of the workspace may read it. A private one serves only your own work: see [Private or shared](#private-or-shared).

## What agents can do

| Action | Does | Asks first |
| --- | --- | --- |
| Search messages (`search_messages`) | Finds messages in a folder (the inbox by default) by words and by date, newest first, 50 a page (fewer when their headers pass 4 MiB; the page then says how to get the rest) | No |
| Read a message (`get_message`) | Gives its headers, its text, and the list of its attachments | No |
| Read an attachment (`get_attachment`) | Gives one attachment as a file, up to 10 MiB | No |
| Create a draft (`create_draft`) | Saves a new message, or a reply in its thread, in your Drafts folder: you review and send it from your mail app | No |
| Send a message (`send_message`) | Sends a new message, or a reply in its thread (its recipients and subject always given, so the question shows them), through your provider's outgoing mail server, and keeps a copy in your Sent folder (Gmail keeps its own) | Yes |

The question before a message goes out shows the whole message: its recipients, subject and text, as the agent will send it. A draft or a message given something it can't use (a blind copy, an attachment, an address that isn't one) is refused, and the agent is told which: nothing is sent without it.

:::self-hosted
An install whose network blocks the outgoing mail ports turns sending off (`DISPAND_MAIL_SMTP=off`, see [Configuration](../self-hosting/configuration.md)): mail tools then don't offer **Send a message**, and you send drafts from your mail app.
:::

Each action is one connection to your mail server, closed right after it, for at most 30 seconds. It reads at most 16 MiB of one message, and 48 MiB from the server in all: past that it stops reading and the agent is told to narrow its search. Dispand keeps no copy of your mail: what an agent reads stays in its Job, like any tool result. See [Tool permissions](../inbox/permissions.md).

## Make an app password

Most providers make you turn on two-step verification first.

- **iCloud**: at [account.apple.com](https://account.apple.com), **Sign-In and Security**, then **App-Specific Passwords**.
- **Yahoo**: in **Account security**, **Generate app password**.
- **Fastmail**: in **Settings**, **Privacy & Security**, then **Manage app passwords and access** (not on the Basic plan).
- **Another provider**: search its help for "app password" or "IMAP". Some providers, and many company servers, take your usual password for IMAP.

## Connect the mailbox

1. Open the account menu, then **Plugins**, then the **Tools** tab, click **Browse catalog**, pick **Mail**, then **Other provider**.
2. Enter the **Email address** and the **App password**. For a provider Dispand knows, it shows the servers it will use: click **Change** to enter others.
   Changing the address to another domain clears the app password and the servers: enter those for the new mailbox.
3. Under **Private or shared?**, keep **Private: only for your own work**, or pick **Shared with the workspace**. See [Private or shared](#private-or-shared).
4. Click **Connect**. Dispand signs in once to check them, and adds the tool only if the sign-in works. A shared mailbox's tool is named after the address; the private one is named **Mail (IMAP)**.

Dispand knows the servers of the providers listed above. For another domain, it asks for the servers and the user name (the address by default): your provider or IT team gives them. It accepts these ports only:

| | Encrypted from the start | Upgraded with STARTTLS |
| --- | --- | --- |
| Incoming mail (IMAP) | 993 | 143 |
| Outgoing mail (SMTP) | 465 | 587 |

The connection is always encrypted, and the server's certificate is always checked against its name. Dispand never sends the password before the connection is encrypted: a server on port 143 that doesn't offer STARTTLS is refused.

:::self-hosted
A company server whose certificate comes from your own certificate authority: give the app container that authority's certificate. In a `compose.override.yaml` beside `compose.yaml`, mount the certificate file into the `app` service and set its `NODE_EXTRA_CA_CERTS` environment variable to the file's path in the container, then run `docker compose up -d`.
:::

To change the app password, open the tool and enter its settings again. Another server or port is another mailbox: connect it again.

## Private or shared

- **Private**: the workspace's one **Mail (IMAP)** tool holds each person's own mailbox, as a [private account](tools.md#private-and-shared-accounts). Agents use it only in your own chats, and in each of your triggers once you allow it there. Someone with **Set up tools** adds the tool, with their own mailbox. Then any member opens it and, under **Your account**, enters their own address and app password and clicks **Connect**. Dispand signs in once to check them first. **Connect another mailbox** replaces yours; the same address, user name and servers (ports included) keep what you allowed agents to do with it, and any other starts again. **Disconnect my account** removes yours. When a conversation's setup needs your mailbox, the bar above the message box and your Inbox say **Connect your mailbox to Mail (IMAP)**, and the conversation's setup card shows the same **Your account** form: connect it there and the conversation carries on. Nobody sees or uses another person's mailbox, and a private mailbox can't be shared: add it as a shared mailbox instead.
- **Shared**: one mailbox, its own tool, for everyone in the workspace. Agents you give it to use it for anyone's work.

:::self-hosted
A private mailbox on your install's private network can be connected only by someone with **Set up tools**; any other member's must be at a public address.
:::

A person removed from the workspace loses their private mailbox. Moving the workspace to another install carries the **Mail (IMAP)** tool without anyone's mailbox: each person connects theirs again.

## Start a Job for each new message

On an agent, add a **Poll** trigger and pick the mailbox. The preset searches the inbox for messages received since the last poll and starts one Job per new message, a reply included. It reads 50 messages a page and follows the next pages. See [Triggers](../automate/triggers.md).

## Errors you may meet

- "`<server>` refused the sign-in. Check the user name and the app password, then try again.": the app password is wrong or was revoked. Make a new one.
- "The server's certificate isn't valid for `<server>`.": the server name is wrong, or the server's certificate is. Ask your IT team.
- "`<server>` doesn't offer an encrypted connection on this port, so Dispand didn't send the password.": use port 993, or ask your IT team to turn on STARTTLS.
- "`<server>` is one of Dispand's own addresses.": the server name leads to the Dispand server or its network. Dispand never connects there.
- "Not an email address: `<address>`. Nothing was sent or saved.": one of the recipients isn't an address. The agent corrects it and tries again.
- "The message it replies to has no Message-ID, so a reply can't join its conversation. Nothing was sent or saved: write a new message instead, without `replyToMessageId`.": the original lacks the identifier mail apps use to group a conversation. The agent can send a new message instead.
- "Couldn't reach `<server>`.": the server name or the port is wrong, or the server is down.

## Remove access

Revoke the app password at your provider, then delete the tool in Dispand. For a private mailbox, click **Disconnect my account** on the **Mail (IMAP)** tool instead: the tool stays for the others.
