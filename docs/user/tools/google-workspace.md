---
title: Google Calendar, Drive, Docs and Sheets
description: Connect Google Calendar, Drive, Docs or Sheets so agents can read and change events and files. Changes ask first by default.
sidebar:
  order: 3
---

Each of these is a catalog entry for one of Google's hosted servers: **Google Calendar**, **Google Drive**, **Google Docs** and **Google Sheets**. Install the ones you need from the tool catalog: open the account menu, then **Plugins**, then the **Tools** tab, and click **Browse catalog**. They sign in like [Gmail](gmail.md)'s hosted server: with the Google client your install provides, if any, or with your own Google Cloud OAuth client.

## What agents can do

When you give one of these tools to an agent, its reads run without asking: listing, searching and reading events, calendars, files, documents and spreadsheets. Everything else asks first: creating, updating, deleting or answering events, and creating, updating, sharing or trashing files. See [Tool permissions](../inbox/permissions.md).

Google may ask for a confirmation during a sensitive call, such as changing an event with guests, sharing a file or trashing it. Dispand never shows you that request: it confirms only a call you approved on its Approval, and declines any call that ran without asking, which then fails. So keep **Ask before use** on for those actions. See [When the server asks for a confirmation](tools.md#when-the-server-asks-for-a-confirmation).

**Google Drive** has a poll preset: a [Poll trigger](../automate/triggers.md) on it starts a Job for each file created since the last poll. A file someone shares with you later, created before that, doesn't start one. Nor does a file that one of the trigger's own Jobs creates or copies in Drive, so a Job that writes its result to Drive doesn't start itself again. That holds while the trigger keeps the preset's **Item id at** (`id`); a poll that runs at the very moment a Job makes its file can still start one Job for it. A file another trigger's Job, a conversation or another app makes does start one: if two triggers write where each other watches, they can start each other until a limit stops them.

## Connect one

1. Set up a Google Cloud project and a **Web application** client as for Gmail's hosted server: see [Set up the Google Cloud project](gmail.md#set-up-the-google-cloud-project) and [Connect through Google's hosted server](gmail.md#connect-through-googles-hosted-server). Tick **Use this client for an AI-powered agent**: without it, Google refuses the calls with "invalid token". Skip this step if the tool says it uses the Google client this install provides.
2. In the project, enable the product's API and its MCP API, for example `gcloud services enable calendar-json.googleapis.com calendarmcp.googleapis.com --project=<project>`. Drive uses `drive.googleapis.com` and `drivemcp.googleapis.com`, Docs `docs.googleapis.com` and `docsmcp.googleapis.com`, Sheets `sheets.googleapis.com` and `sheetsmcp.googleapis.com`.
3. Under **Data Access**, add the scopes the entry asks for. The install screen lists them, and so does the table below.
4. Install the entry from the catalog, open the tool, then click **Connect**. With your own client, click **Enter a client id** first and enter its **Client id** and **Client secret**.

| Entry | Scopes |
| --- | --- |
| Google Calendar | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly`, `calendar.events` |
| Google Drive | `drive.readonly`, `drive.file` |
| Google Docs | `drive.readonly`, `drive.file`, `documents.readonly`, `documents` |
| Google Sheets | `drive.readonly`, `drive.file`, `spreadsheets.readonly`, `spreadsheets` |

`drive.readonly` is a restricted scope: an External app that Google hasn't verified shows the "unverified app" screen first, as for Gmail.
