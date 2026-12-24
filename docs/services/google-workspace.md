# Google Calendar, Drive, Docs and Sheets

Four catalog entries reach Google's hosted Workspace MCP servers, as **Gmail** does
(`docs/services/gmail.md`): same Google Cloud project, same kind of client, same provided client.

| Entry | Address | Scopes |
| --- | --- | --- |
| Google Calendar | `https://calendarmcp.googleapis.com/mcp/v1` | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly`, `calendar.events` |
| Google Drive | `https://drivemcp.googleapis.com/mcp/v1` | `drive.readonly`, `drive.file` |
| Google Docs | `https://docsmcp.googleapis.com/mcp/v1` | `drive.readonly`, `drive.file`, `documents.readonly`, `documents` |
| Google Sheets | `https://sheetsmcp.googleapis.com/mcp/v1` | `drive.readonly`, `drive.file`, `spreadsheets.readonly`, `spreadsheets` |

The scopes are the ones each server's setup page gives
([Calendar](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server),
[Drive](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server),
[Docs](https://developers.google.com/workspace/docs/api/guides/configure-mcp-server),
[Sheets](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server)),
asked with `access_type=offline` and `prompt=consent`, so Google gives a refresh token.

- **Actions.** Each server lists its actions without a sign-in; the entries declare that listing.
  The ones the server marks read-only run without asking when a person gives the tool to an
  agent; every other one asks: creating, updating, deleting or answering events, and creating,
  updating, sharing or trashing files.
- **Confirmations.** Google's `/mcp/v1` servers ask for a confirmation during some sensitive
  calls (form elicitation), such as changing shared events, sharing or trashing files. Dispand
  shows the person none: it accepts one only for a call a person approved, and declines it for
  a call that ran without asking, which then fails (docs/user/tools/tools.md, "When the server
  asks for a confirmation").
- **The poll preset** of Google Drive starts a Job for each file created since the last poll
  (`createdTime > '{{lastPoll}}'`); a file shared with you later, created before, is not an item.
  A file a Job of that trigger makes with `create_file` or `copy_file` is recorded, from the id the
  call returns, as the trigger's own item (`own`), so it starts no Job: the preset's `creates`.
  Only while the trigger keeps the preset's item key (`id`): keyed by a name, a person's file of
  the same name would be skipped. A poll that runs between Google making the file and its
  recording finds it first and starts one Job for it.
  A file made any other way (another trigger's Job, a conversation, a consult, another app) is an
  ordinary item.
  Calendar has no preset: its listing reads events by their time, never by when they were made.
- **The project.** Enable each server's API and its MCP API in the project
  (`calendar-json.googleapis.com` and `calendarmcp.googleapis.com`, `drive.googleapis.com` and
  `drivemcp.googleapis.com`, `docs.googleapis.com` and `docsmcp.googleapis.com`,
  `sheets.googleapis.com` and `sheetsmcp.googleapis.com`), and add the scopes above under
  **Data Access**. `drive.readonly` is a restricted scope: an External app without Google's
  verification shows the "unverified app" screen, as `gmail.md` explains.
- **The client.** A Web application client with Dispand's callback, and **Use this client for an
  AI-powered agent** ticked: without it, Google refuses calls with `invalid token`.
- **The provided client.** `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` serve these
  entries as they serve Gmail, bound the same way, to each entry at exactly its address. The
  provided client's project must have the APIs above enabled and the scopes added.
