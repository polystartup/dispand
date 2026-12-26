# Microsoft mail and calendar

The catalog's **Microsoft mail** entry (`microsoft-mail`) reaches Outlook.com and Microsoft 365
mailboxes through Microsoft Graph. Dispand runs the MCP server itself, in process
(`packages/domain/src/tools/graph-mail.ts`), reached by the same client, approvals, Audit rows and
polls as any HTTP tool. No runner, and no server of Microsoft's beyond Graph and its sign-in.

- **Address.** The tool's address is `https://graph.microsoft.com/v1.0/me`. Only a tool made
  from this catalog entry, at exactly this address, is served in process; a custom tool naming it
  is an ordinary HTTP tool and gets neither the server nor the install's client.
- **Actions.** `search_messages` (query over every folder or one, folder, since, page token; newest first, 50 a page),
  `get_message` (headers, the body as text, which Graph converts when asked, the attachment list),
  `get_attachment` (one file attachment, at most 10 MiB), which only read; `create_draft` (new,
  or a reply through `createReply`), which runs unasked; `send_message` (every address and the subject required; new through `sendMail` with a copy in
  Sent Items, or a reply through `reply`, the whole message in that one request, so no draft can be changed before it goes),
  which asks by default. Sending carries the whole message rather than a draft's id, so an approval
  shows exactly what goes out: no address Graph would pick from the original (its Reply-To), no
  quoted text, and no draft edited afterwards. It is also the shape of Google's `send_message`.
- **Errors.** Graph's own error text never reaches the agent: each refusal is a short reason of
  Dispand's (not found, refused access, busy, not a file, too large).
- **Poll preset.** `search_messages` with `since: {{lastPoll}}`, items `messages`, id `id`,
  continuation `next` → `pageToken`. One Job per new message.

## Calendar

The catalog's **Microsoft calendar** entry (`microsoft-calendar`) is a second entry at the same
address, served in process by `graph-calendar.ts` through the same shared code (`graph.ts`: the
token added by the SDK, requests and page tokens only under the address, Graph's error text
replaced by Dispand's). It has its own tool row and its own sign-in, so each asks for its own
permissions: connecting mail never asks for the calendar, nor the reverse. The install's client,
when set, serves both.

- **Actions.** `list_calendars`, `list_events` (`calendarView` between two times, which expands
  recurring events into occurrences, earliest first, 50 a page), `get_event` (attendees, the body
  as text, the recurrence, the online meeting link) and `find_free_time` (the person's own
  calendar, from at most 10 pages of `calendarView` over at most 62 days; events shown as free or
  working elsewhere and cancelled ones don't count) only read. `create_event`, `update_event`,
  `delete_event` and `respond_to_event` (`accept`, `tentativelyAccept`, `decline`) ask by default:
  each may send something to other people (invitations, updates, cancellations, answers).
- **Times.** Graph is always asked for UTC (`Prefer: outlook.timezone="UTC"`), and times are shown
  as wall times in the IANA zone the agent names (UTC by default). Writes send wall times with the
  given IANA zone, so recurring events follow that zone's daylight saving.
- **All-day events** run from midnight to midnight in their own zone (`originalStartTimeZone`), and
  are shown as those dates, the end exclusive. Graph may give the midnights moved into the zone
  asked (2026-12-26 in Auckland as `2026-12-25T11:00` UTC): an event whose times aren't midnights
  is read again with `Prefer` set to its own zone, once per zone and for 3 zones at most per call,
  where they are; only the events of that zone are taken from it. Free time uses the instants Graph
  selected the event by: its UTC reading when Graph moved the midnights, or the midnights placed in
  the event's zone when Graph didn't (in the zone the agent names when the event's zone has a
  Windows name, which isn't resolved). Which of the two Graph does is to be checked on a real
  account; both are tested. A zone past the third, or one Graph refuses in `Prefer` (400), falls back to
  the nearest day of the UTC reading, wrong more than 12 hours from UTC.
- **Free time of other people** (`getSchedule`, `findMeetingTimes`) is left out: Microsoft
  supports neither for personal accounts.
- **No poll preset.** Graph's reliable change feed (`calendarView/delta`) hands a token, not a
  time; filtering on `lastModifiedDateTime` misses changed occurrences; and an event's id changes
  when it moves between calendars.

## Sign-in

The mail sign-in asks for the delegated permissions `Mail.ReadWrite`, `Mail.Send`, `offline_access`
and `User.Read` (with `prompt=select_account`); the calendar's for `Calendars.ReadWrite` and
`offline_access`, the narrowest that lets it create, change and answer events. None needs an administrator's consent, and all work for personal
accounts, but a tenant may still require one (risk-based step-up consent asks it for a
multi-tenant app that isn't publisher verified).

Microsoft's authorization server is fixed in code, not discovered (`MICROSOFT_DISCOVERY` in
`oauth-provider.ts`): Graph publishes no protected resource metadata, and Microsoft's `common`
metadata names a per-tenant issuer (`https://login.microsoftonline.com/{tenantid}/v2.0`) that no
response could match. The SDK runs the flow as for any tool (PKCE S256, state, the code exchange,
the refresh) against the `common` endpoints, with these differences:

- Nothing is fetched before the browser goes to Microsoft.
- No resource indicator is sent: Microsoft's v2.0 endpoint refuses one.
- The client authenticates with `client_secret_post`, the method Microsoft documents.
- Tokens are stamped with the issuer `https://login.microsoftonline.com/common/v2.0`. A callback
  carrying another `iss` is refused; Microsoft sends none today.

The callback is finished by calling the SDK directly, for every tool (no transport is made for it).

As a person signs in to a private account, Dispand asks Graph once whose it is, to tell whether they
signed in again to the same account: the user's id for mail (`User.Read`), and for the calendar, whose
sign-in can't read the user, the address of its default calendar's owner (`Calendars.ReadWrite`). It is
kept sealed with the sign-in and shown nowhere; when Graph gives none, what they allowed must be allowed again.

## A client the install provides

An operator may set `MICROSOFT_OAUTH_CLIENT_ID` and `MICROSOFT_OAUTH_CLIENT_SECRET` (both or
neither), as with Google's client (`docs/services/gmail.md`), with the same rules: a client the
workspace enters wins; it is offered only to these entries at their address and handed only for the
issuer above; it is never stored in a tool's state; refreshes use the client that signed in, or
the tool asks to re-authorize; its secret is redacted and is never in a view, a log or an error.

To register one in Microsoft Entra (App registrations → New registration):

1. Supported account types: any organizational directory and personal Microsoft accounts
   (`AzureADandPersonalMicrosoftAccount`). In the manifest, `api.requestedAccessTokenVersion` is 2.
2. Redirect URI: platform **Web**, `<app>/oauth/callback`.
3. API permissions: Microsoft Graph, delegated: `Mail.ReadWrite`, `Mail.Send`, `offline_access`,
   `User.Read`, and `Calendars.ReadWrite` for the calendar. Granting admin consent is not needed.
4. Certificates & secrets: a client secret (24 months at most; an app of this audience holds two
   at a time, so rotate by adding the new one, switching, then deleting the old one).
5. For people outside your organization to consent without their administrator, set a verified
   publisher domain and verify the publisher (Microsoft AI Cloud Partner Program).

Put the client id and the secret value straight into the install's environment.

## What it doesn't reach

Exchange servers on premises (Graph no longer reaches them): use IMAP, once their administrator
turns it on.
