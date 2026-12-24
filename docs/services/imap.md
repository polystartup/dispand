# Mail by IMAP

The catalog's **Mail (IMAP)** entry (`imap`) connects any mailbox that offers IMAP and accepts
an app password: iCloud, Yahoo, Fastmail, GMX, WEB.DE, Orange, Free, La Poste, Zoho, company
servers. People connect it from the catalog's **Mail** card (`apps/web/src/components/settings/MailConnect.tsx`),
which checks the sign-in before it adds the tool.

## How it runs

The Dispand server runs the mailbox's MCP server itself (`packages/domain/src/tools/mail/imap.ts`,
on [imapflow](https://github.com/postalsys/imapflow) and
[postal-mime](https://github.com/postalsys/postal-mime), with drafts built by
[nodemailer](https://github.com/nodemailer/nodemailer)). The connector reaches it over an
in-memory pair, through the same path as any HTTP tool, so catalog actions, approvals, the Audit,
polls and the same-tool check apply as they are.

- **Address.** A tool's address is reserved: `mail+imap://<imap host>:<port>?smtp=<smtp host>:<port>`,
  built from the entered or known servers (`mail/address.ts`), and accepted only exactly as built.
  The connector serves it in process only for the `imap` catalog entry at such an address. A
  custom tool can't name it, and an entry at another address gets no server.
- **Settings.** The address, the user and the app password are the tool's headers `address`, `user` and
  `password`, sealed like any header (only the password is redacted where a tool shows) and bound to the whole address (both servers and ports): another address can't open
  them. Changing the address ends standing permissions and pending approvals, like any move; a
  new password keeps them.
- **Network.** Each call resolves the host once, checks every address against the same list as
  `guardedFetch` (`ownAddresses`), and connects to the checked IP with the host name as TLS
  `servername`. Ports: IMAP 993 (TLS) or 143 (STARTTLS required), SMTP 465 or 587; others are
  refused at save. TLS 1.2 or later, the certificate always checked against the host name; an
  operator with a private CA sets `NODE_EXTRA_CA_CERTS`.
- **Limits.** One connection per call, closed after it, within 30 seconds; a message is read whole
  only when the server states it is at most 16 MiB, and an attachment is at most 10 MiB. No pool and no IDLE, so any replica serves any
  call.
- **Errors.** A server's own text (banner, `NO` or `BAD` replies) never reaches a person, an agent or
  the Audit: Dispand says why in its own words (sign-in refused, certificate refused, no
  STARTTLS, folder or message not found, unreachable).
- **Drafts.** `create_draft` builds the message with nodemailer (From: the address; a reply gets
  `In-Reply-To` and `References` from the message it answers, and its sender and subject unless given)
  and appends it with `\Draft` to the folder the server marks `\Drafts`, else `Drafts`, made if missing.
  It never sends: the person sends the draft from their mail app.
- **Sending.** `send_message` builds the message the same way and sends it through the address's SMTP
  server with nodemailer: the checked IP, the host name as TLS `servername`, TLS from the start on
  465 and STARTTLS required on 587 (`requireTLS`), so the password never goes out in the clear.
  The catalog makes it ask by default, and its recipients and subject are always arguments (a reply
  takes only its threading headers from the original), so the question shows all of them.
  Recipients the server refuses while taking the others come back as `rejected`; a lookup that
  outlives the deadline sends nothing. A copy goes to the folder marked `\Sent` (else a top-level
  `Sent`), except for Gmail, whose SMTP server keeps one; a copy that fails is said in the result
  (`sentCopy: false`), never as a failure an agent would retry by sending again.
  `DISPAND_MAIL_SMTP=off` (`imapServer({ smtp: false })`) leaves it out of the listing, and a call
  to it is refused like any unlisted action.
  An install whose network blocks SMTP's ports can instead give `buildApp({ openSmtp })`: a function that
  opens a byte stream to the checked IP and port; TLS and the certificate check still run in Dispand.
- **Polls.** The preset calls `search_messages` with `since: {{lastPoll}}`. An item is a message,
  its id `<UIDVALIDITY>:<UID>`. IMAP's `SINCE` is a day, so the server reads the day and keeps
  messages received at or after the time; the trigger's seen ids drop repeats.

## Tests

`packages/domain/src/tools/mail/imap.test.ts` runs against GreenMail, a throwaway IMAP server in a
container started by the test, with a certificate authority made for it. It covers reading and
paging, drafts, sending (GreenMail's SMTP too), polls, and each refusal: a sign-in refused, a certificate not trusted or for another name,
no STARTTLS (the password never sent), Dispand's own addresses (a name answering any of them,
resolved once), forbidden ports and addresses only the entry may use. It needs Docker and
`openssl`.
