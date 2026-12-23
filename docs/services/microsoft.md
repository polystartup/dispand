# Microsoft mail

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

## Sign-in

The sign-in asks for the delegated permissions `Mail.ReadWrite`, `Mail.Send`, `offline_access`
and `User.Read` (with `prompt=select_account`). None needs an administrator's consent, and all work for personal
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

## A client the install provides

An operator may set `MICROSOFT_OAUTH_CLIENT_ID` and `MICROSOFT_OAUTH_CLIENT_SECRET` (both or
neither), as with Google's client (`docs/services/gmail.md`), with the same rules: a client the
workspace enters wins; it is offered only to this entry at its address and handed only for the
issuer above; it is never stored in a tool's state; refreshes use the client that signed in, or
the tool asks to re-authorize; its secret is redacted and is never in a view, a log or an error.

To register one in Microsoft Entra (App registrations → New registration):

1. Supported account types: any organizational directory and personal Microsoft accounts
   (`AzureADandPersonalMicrosoftAccount`). In the manifest, `api.requestedAccessTokenVersion` is 2.
2. Redirect URI: platform **Web**, `<app>/oauth/callback`.
3. API permissions: Microsoft Graph, delegated: `Mail.ReadWrite`, `Mail.Send`, `offline_access`,
   `User.Read`. Granting admin consent is not needed.
4. Certificates & secrets: a client secret (24 months at most; an app of this audience holds two
   at a time, so rotate by adding the new one, switching, then deleting the old one).
5. For people outside your organization to consent without their administrator, set a verified
   publisher domain and verify the publisher (Microsoft AI Cloud Partner Program).

Put the client id and the secret value straight into the install's environment.

## What it doesn't reach

Exchange servers on premises (Graph no longer reaches them): use IMAP, once their administrator
turns it on.
