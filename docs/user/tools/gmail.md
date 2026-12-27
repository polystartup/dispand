---
title: Gmail
description: Connect Gmail so agents can search, read and draft mail, and start a Job for each new inbox thread. Sending asks first by default.
sidebar:
  order: 2
---

Dispand reaches Gmail in one of two ways, both from the tool catalog: open the account menu, then **Plugins**, then the **Tools** tab, and click **Browse catalog**. Either way it signs in with a Google Cloud OAuth client that you register in your own Google Cloud project: Dispand ships no Google client of its own. For **Gmail**, the install may provide one instead: see [A client the install provides](#a-client-the-install-provides). Both ask Google for two scopes only: `gmail.readonly` (search and read) and `gmail.compose` (drafts and sending).

:::hosted
On app.dispand.com, follow the steps below with your own Google client.
:::

| | **Gmail** (Google's hosted server) | **Gmail (on a runner)** |
| --- | --- | --- |
| Accounts | Google Workspace accounts | Any Google account, personal Gmail included |
| Runs | At Google, called by the Dispand server | On a machine with a paired [runner](../runners/index.md) |
| OAuth client type | Web application | Desktop app |
| Sign-in kept | Encrypted in Dispand, renewed by Dispand | On the runner's machine, in `~/.gmail-mcp/` |

If Google's hosted server doesn't accept your account, use the runner entry.

## What agents can do

When you give the tool to an agent, these actions run without asking: search, read and create drafts. Everything else asks first, **including sending**. With Google's hosted server (the **Gmail** entry), a send set to run without asking fails: the server asks for a confirmation, and Dispand gives one only for a call a person approved, so it declines (see [Tools](tools.md)). Keep sending on ask there. See [Tool permissions](../inbox/permissions.md).

## Set up the Google Cloud project

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project or pick one. With a Workspace account, create it inside your Workspace organization: only then can its consent screen be **Internal**.
2. Enable the **Gmail API** (APIs & Services > Library, or `gcloud services enable gmail.googleapis.com --project=<project>`). For Google's hosted server, also enable the **Gmail MCP API** (`gcloud services enable gmailmcp.googleapis.com --project=<project>`).
3. Open **Google Auth Platform** (APIs & Services > OAuth consent screen). If it says it isn't configured, click **Get Started**. Under **Branding**, give the app a name and a user support email.
4. Under **Audience**, pick the user type:
   - **Internal**, for a Google Workspace account (the better choice there). Only members of your organization can sign in, and there is no "unverified app" screen and no 7-day limit. A Workspace administrator may have to allow the app first, because Gmail's scopes are restricted (Admin console > Security > Access and data control > API controls).
   - **External**, for a personal Gmail account or a project that can't be Internal. In **Testing**, add your address under **Test users**: Google ends a test user's sign-in 7 days after consent, and the tool then needs a new sign-in. To keep the sign-in, click **Publish app**. Without Google's verification, Google shows an "unverified app" screen before the consent screen: go on through **Advanced**, then **Go to `<your app>` (unsafe)**. Google allows an unverified app up to 100 users, which covers your own use.
5. Under **Data Access**, click **Add or Remove Scopes**, and under **Manually add scopes** add `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.compose`. Then click **Update** and **Save**.

## Connect through Google's hosted server

Use this for a Google Workspace account.

1. In **Google Auth Platform** > **Clients**, click **Create Client** and choose **Web application**.
2. Under **Authorized redirect URIs**, add Dispand's callback, given below.
3. Tick **Use this client for an AI-powered agent**. Google requires it for its Gmail server: without it, Google refuses the calls with "invalid token". Create the client and copy its client ID and client secret.

:::self-hosted
The callback is `https://dispand.example.com/oauth/callback`, with your own host in place of `dispand.example.com`.
:::

:::hosted
The callback is `https://app.dispand.com/oauth/callback`.
:::

Then, in Dispand:

1. Open the account menu, then **Plugins**, then the **Tools** tab, click **Browse catalog**, pick **Mail**, then **Google**, and click **Install**. The tool is added but not connected: nothing calls it before you sign in.
2. Open the tool, click **Enter a client id**, enter the **Client id** and **Client secret**, then click **Connect**. If the tool says it uses the client this install provides, you may click **Connect** without entering one. Entering the client is for a manager; any member can click **Connect** afterwards.
3. Google asks you to pick the account and to allow reading, drafting and sending mail. Accept. Back in Dispand the tool says "Connected." and lists its actions.

Dispand asks Google for offline access, so it receives a refresh token and renews the sign-in itself. The client secret and tokens are stored encrypted and never reach the browser, a runner or an agent. Connect asks **Private or shared?**, with **Private** selected: a private account is your own, and an agent uses it only for your own work; a shared account is named, and acts as that account for every agent it is given to. See [Private and shared accounts](tools.md#private-and-shared-accounts).

## A client the install provides

The person who runs your Dispand install may set a Google OAuth client for the **Gmail** tool. The tool's page then says "Uses the client this install provides", and **Connect** signs in with it: skip the Google Cloud steps above and the client fields.

- A client you enter (**Enter a client id**) is always used instead. To go back to the provided one, clear the **Client id** field and click **Connect**.
- Google may refuse your account with the provided client: an app limited to its organization's accounts, or to a list of test users. The tool then says the vendor refused the sign-in. Enter your own client, as above, and connect again.
- If the person running Dispand changes or removes the provided client, the tool asks you to re-authorize.

The provided client is used only for the catalog's Google tools (**Gmail** and those of [Google Calendar, Drive, Docs and Sheets](google-workspace.md)), each at its own address at Google, and its secret goes only to Google. A workspace sees that a client is provided, never its secret. Its client id shows in the address of Google's sign-in page, as for every OAuth client.

:::self-hosted
To provide one, register a **Web application** client as in [Connect through Google's hosted server](#connect-through-googles-hosted-server), then set `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` in `.env`. See [Environment variables](../self-hosting/configuration.md). The client's consent screen decides who may sign in with it.
:::

## Connect through a runner

Use this for any Google account. The server runs on a machine with a paired runner, as the same user as the runner, and its sign-in stays on that machine. It calls Gmail's REST API rather than Google's MCP server: from 1 February 2027, Google requires AI agents to reach Workspace data through its MCP servers or its command-line interface, and limits agents that call its REST APIs directly to its Standard quota tier. See Google's [usage tiers](https://developers.google.com/workspace/guides/quota-usage-tiers). The steps below fit a bare install. A container runner has its own home folder and publishes no port for Google's return address, so this guide doesn't cover signing in on one.

1. In **Google Auth Platform** > **Clients**, click **Create Client**, choose **Desktop app** and create it. Click **Download JSON**.
2. On the runner's machine, as the runner's user, create a private folder and save the downloaded file in it as `~/.gmail-mcp/gcp-oauth.keys.json`:

   ```sh
   mkdir -m 700 ~/.gmail-mcp
   ```

3. Sign in once, on that machine, as that user:

   ```sh
   npx -y @artymclabin/gmail-mcp@1.2.3 auth --scopes=gmail.readonly,gmail.compose
   ```

   It opens Google's sign-in, or prints its address, and waits for Google to send you back to `http://localhost:3000/oauth2callback` **on that same machine**: the address must open there. The sign-in is saved to `~/.gmail-mcp/credentials.json`.
4. In Dispand, open the account menu, then **Plugins**, then the **Tools** tab, click **Browse catalog** and pick **Gmail (on a runner)**. Add the snippet it shows under `mcpServers` in the runner's `config.json`, restart the runner, then click **Pick the runner** and **Add tool**. See [Tools](tools.md#run-a-tool-on-a-runner).

The server's version is pinned in the snippet.

## Start a Job for each new thread

On an agent, add a **Poll** trigger and pick the Gmail tool. The preset fills in a search of the inbox for threads newer than the last poll, and starts one Job per new thread. A new reply in a thread the poll has already seen starts no Job. See [Triggers](../automate/triggers.md).

- With Google's hosted server, the poll reads 50 threads a page and follows the next pages, up to 20 a poll; the rest comes at the next poll.
- With **Gmail (on a runner)**, a poll reads at most the 50 newest threads since the last poll. If more than 50 arrive between two polls (a runner left offline overnight, say), the older ones never start a Job. They stay in the mailbox.

## Errors you may meet

- The tool says "Re-authorize: its sign-in stopped working", or the runner's calls fail after 7 days: your consent screen is **External** in **Testing**. Publish the app, or sign in again each week.
- "The authorization server of `<host>` supports neither client metadata documents nor registration: enter the client id it gave you." Enter the client ID and secret as in the steps above.
- "The vendor refused the sign-in with the client this install provides, or it was cancelled.": enter your own client, as in [A client the install provides](#a-client-the-install-provides). If Google shows its own error page instead, such as "Access blocked", go back to Dispand and do the same.
- Google blocks the sign-in with an "unverified app" screen: go on through **Advanced** (External apps only).

## Remove access

Revoke Dispand's access at [your Google account's connections](https://myaccount.google.com/connections). For the hosted server, also delete the tool in Dispand. For the runner, also delete `~/.gmail-mcp/credentials.json` on the runner's machine.
