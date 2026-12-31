# Security policy

## Reporting a vulnerability

Report it privately through GitHub's private vulnerability reporting (the repository's
Security tab, "Report a vulnerability"). Please don't open a public issue or post about it
before we answer. We acknowledge reports within a few days.

## Scope

This repository: Dispand's web app, API, runner and the reference deployment in `deploy/`.

## Security model

What Dispand must never do, and what keeps it so. The invariants below are the short list;
the whole model is in [`docs/security/`](docs/security/README.md), one file per trust boundary.
Keep both true: a change to the security model updates `SECURITY.md` or `docs/security/`.

**Who it defends against**, and how far each reaches today, is in
[`docs/security/attackers.md`](docs/security/attackers.md):

- anyone who can reach the app without signing in, and a signed-in person outside the workspace or organization;
- a Read-only person, a member of a workspace, a manager and the organization's owner, each trying to go past their role;
- the authors of what agents read: mail, tool results, table rows, plugin and skill files, memory;
- the services Dispand calls, and a paired runner trying to reach more than its token and sessions give it.

**Not defended against:** an operator with access to the host, its database or the server's
environment, and what a runner does with the sessions it is given: their content and the work done
on its machine. Keep the list true as the product grows: a reviewer judges a
finding by whether its attacker is in it.

**The cryptography it uses**, and what it leaves to the operator's reverse proxy, is in
[`docs/security/cryptography.md`](docs/security/cryptography.md).

A change that weakens an invariant here or in `docs/security/` is a vulnerability.

Each invariant names the test that enforces it, or says that none does. A test covers what its
title says, which may be less than the whole paragraph in `docs/security/`. CI runs these tests;
those under `apps/runner/test/sandbox/` run in the Runner sandbox workflow, on real gVisor.

### [The browser and the network](docs/security/browser.md)

- **Every API procedure checks authorization**, through a gate, but the few meant to be public.
  [`scopes.test.ts`](packages/domain/src/rpc/scopes.test.ts): "every procedure admits its caller through a gate, but the few meant to be public".
  The test lists the public ones, so a new one fails it until it is listed.
- **Every input is validated**, and what PostgreSQL can't store is refused before any query reads it.
  [`storable.test.ts`](packages/domain/src/rpc/storable.test.ts): "an input PostgreSQL can't store is refused before any query reads it, its field named".
  No test checks that every procedure has a Zod schema.
- **`/mcp` answers a request without a valid connector token only with the 401 and the OAuth metadata needed to sign in**:
  no tool, prompt, resource or listing, and no lookup for a bearer not shaped as a connector token. The answer names the
  install's own URL, never the request's host; past its caller's bucket (an address, or a vendor's published range) it is a 429.
  [`connector/mcp.test.ts`](packages/domain/src/connector/mcp.test.ts): "without a valid connector token, every method, tool name and bearer gets the 401 pointing to the metadata, and nothing else",
  "a connector-shaped token nobody issued gets the same 401" and
  "past its bucket, a caller without a token gets a 429 with Retry-After; an address's limit stays apart from a vendor's range".
- **A connector token is the only way into the workspace tools** (an access token, below, reads only through the read API): bound to one person, workspace and client, its
  grant and the person's role read live on every request, usable only once its code is exchanged, and ended for good
  through one path that writes its Audit row; tokens are stored hashed and never logged or traced.
  [`connector/grants.test.ts`](packages/domain/src/connector/grants.test.ts): "a removed person's token stops at once, and their grant ends as access lost, with its row",
  "a revoked grant's token stops at once; the end path runs once, and leaves the person's other grant of the client alive",
  "a grant whose refresh tokens died behind Dispand's back is refused and ended; one mid-rotation is not",
  "a pending grant, never exchanged, has no token that reaches it; a token of another grant or client never does",
  "every end of a grant goes through the one end path: its callers are listed here" and
  "tokens never reach spans, logs or metrics; the counters carry the known label and the reason only".
- **An access token gives what its person has in one workspace now, never more, and ends with their access**: made only
  by a member or a manager for themselves, shown once and stored as its digest, with an end date and the read groups they
  chose (`audit` and `usage` only by a manager, and given only while they manage). Each use reads its end and its person's role, and a reader has none. A
  person sees and revokes their own, a Read-only one included, a manager those of their workspace, no Job any. Every early end goes through one
  path with its Audit row, and losing the workspace ends them in the same transaction. It is no session: `/api/rpc` ignores it.
  [`tokens.test.ts`](packages/domain/src/tokens/tokens.test.ts): "the token and its digest reach no span, log, metric or Audit row, and the token no table",
  "a token is refused past its end, for a reader and for someone archived, and gives the role its person has now",
  "a manager's token reads no manager-only group while its person is a member, and all of its groups once they manage again",
  "a member lists and revokes only their own; a manager also those of their workspace, by person; a revoked token stops at once",
  "no Job makes, lists or revokes a token, and no built page's code calls these",
  "a removal and the end of the person's tokens commit together, or not at all" and
  "every end of a token goes through the one end path, and every end of a membership ends its tokens: both are listed here";
  [`rpc.test.ts`](apps/web/src/server/rpc.test.ts): "an access token is no session: with one alone, a member's procedure answers as with nothing".
- **An access token reads only through `/api/v1`, only what its person may read there now in its groups, and never a conversation**:
  a router of its own whose one gate takes a bearer and no session or cookie, apart from the app's gates, which take no
  token. Its calls only read, `audit` and `usage` for a person who manages the workspace now. A chat's run, or one a chat
  consulted, is not found, the person's own and shared ones included. A refusal never says which check it was, and a token has 600 calls an hour.
  [`scopes.test.ts`](packages/domain/src/rpc/scopes.test.ts): "every call of the read API admits a token through its one gate, for the group listed here, and no procedure of the app does";
  [`api.test.ts`](packages/domain/src/api/api.test.ts): "a run of a conversation is not found, whoever's it is, shared or not, and so is one it consulted, a workflow's and another workspace's",
  "without a token that answers now, every call gets the same 401: none, malformed, unknown, a session's cookie, ended, a reader's, a removed person's",
  "past its hour's calls a token gets a 429 with Retry-After, refused calls counted, and another token goes on",
  "nothing else answers: no other path, method or procedure of the app" and
  "each call is a span and a count by group and outcome; no token, value, key or Audit detail reaches telemetry".
- **The authorization server answers over HTTP only at its token and revocation endpoints, for a stored client, and
  says only what it does**: every other path of the OAuth provider plugin is refused before Better Auth sees it (a path
  a plugin upgrade adds, and every spelling of one, included), a JSON body, a repeated field or a token with a scheme is refused, and a `client_id` no signed-in person has opened a Connect
  for is refused before the plugin looks it up, so no anonymous request fetches a client's document. Its metadata lists public clients
  (`none`), `authorization_code` and `refresh_token`, `offline_access` and S256 only: no introspection, UserInfo, ID
  token, `openid` or `private_key_jwt`. A client's document is fetched only for a signed-in person or a stored
  client, through a transport that refuses private addresses and redirects, and never from the install's own host.
  A reused refresh token ends every grant of that client and person, each with its row; one the client revokes ends
  its grant.
  [`connector/oauth.test.ts`](packages/domain/src/connector/oauth.test.ts): "of the plugin's paths, only the token and revocation endpoints answer over HTTP",
  "a JSON body, a repeated field or a token with a scheme is refused before the plugin reads it",
  "the plugin resumes a signed authorization at consent only, never from a sign-in",
  "two refreshes of one token at once leave the grant open with a working token, or ended as a reuse",
  "the authorization server's metadata lists exactly what hosts may use",
  "a client document is fetched only for a signed-in person, and never from the install's own host",
  "a rotated-out refresh token within the minute gets the same pair; a reuse after it ends every grant of that person and client" and
  "the client revoking its refresh token ends its grant, and only that one".
- **A code is issued only at a Connect press, bound to the grant it makes, for the browser that opened the request**:
  authorize keeps a well-shaped request (a code with S256 for this install's `/mcp`, at most `offline_access`, each field
  once and bounded) sealed in a cookie of its own scoped to `/connect`, and refuses any other on Dispand's page,
  sending nothing back. The press is a same-origin POST with the person's session; the plugin verifies the client's
  document and redirect again, the workspace is one the person may open now, with a model, and the grant, named by the
  request's handle, is made once with its `connector.granted` row before the plugin issues the code bound to it. No
  consent is kept that would let a later authorize skip the page, and a client's document can't ask to skip it.
  [`connector/connect.test.ts`](packages/domain/src/connector/connect.test.ts): "a Connect: the page shows the request, the press grants once, binds the code to the grant and leaves no consent behind",
  "a press from another site, without a session, or for a request this browser doesn't hold grants nothing",
  "a request whose shape is wrong is refused before anything is kept or fetched",
  "a redirect its document doesn't list goes nowhere: the page says the request can't be used",
  "a client Dispand doesn't know shows its host and its own name only quoted; one that asks to skip consent isn't taken" and
  "only workspaces the person may open are offered, each saying whether it has a model and who manages it".
- **A connection is seen and ended only by its person, or by a manager of its workspace, and ends at once**: Connected
  apps lists a person's own connections in the workspaces they open, and a manager's view adds the workspace's other
  ones; a pending connection is never listed. Disconnect goes through the one end path with its row, and the
  connection's next call is refused.
  [`connector/apps.test.ts`](packages/domain/src/connector/apps.test.ts): "a member sees and ends only their own; a manager sees the workspace's others by person and ends one, whose token stops at once",
  "a person sees their connections in every workspace they open, with when they connected and last used them; a pending or ended one isn't listed" and
  "a person ends their own connection, in another workspace too; a made-up or ended one is refused or does nothing".
- **A connector's conversation is one of its person's Stem conversations, and nothing more**: a Job of the workspace's
  Stem, from Stem's chat, made for the grant's person with no step, so no session or model of Dispand's ever runs for
  it. Its handle is checked against the grant and its person at every call (another grant's is a missing one), it is
  steered at its start when Stem carries community content, and every end (its person's stop, its grant's end, its
  person leaving, 30 days unused with nothing waiting) expires the Approvals in it and withdraws their proposals.
  Every tool answers it as Stem's cloud chat, and a result from outside steers it at that call. The connection lists
  exactly the tools its conversation's Job holds, plus `stem_start`, and calls each as that Job (`callPlatformTool`),
  within its connection's and its person's call rates.
  [`connector/grants.test.ts`](packages/domain/src/connector/grants.test.ts): "a valid token passes the gate for its grant: Stem's tools and stem_start are listed, and stem_start names the person and the workspace";
  [`connector/tools.test.ts`](packages/domain/src/connector/tools.test.ts): "steered by what it read from outside, a direct write asks instead, as in Stem's chat" and
  "a connection past its rate answers a tool error, counted as limited, and runs nothing";
  [`platform/stepless.test.ts`](packages/domain/src/platform/stepless.test.ts): "every tool Stem has answers a connector conversation as it answers Stem's cloud chat" and
  "in a connector conversation, a result from outside steers it, as in Stem's cloud chat";
  [`connector/conversations.test.ts`](packages/domain/src/connector/conversations.test.ts): "another grant's handle, an ended conversation's or a made-up one is treated as missing",
  "recovery and the engine's passes leave a conversation alone: no step, no session, still going" and
  "every end expires the Approvals waiting in it and withdraws their proposals: its person's stop, its grant's end, 30 days unused";
  [`workspace/run-starts.test.ts`](packages/domain/src/workspace/run-starts.test.ts): "whatever starts a run, it is read by whom its way of starting says, through every procedure and tool: the workspace's by every member and Job, a conversation's by its person".
- **Dispand's views in an AI host open no channel to the model**: they declare no capability and register no app
  tool, never write the model's context or send it a message, render only the tool's result as text (never the input
  the host forwards), take host messages only from their parent, and load, connect to and frame no outside domain.
  [`connector-view.spec.ts`](apps/web/e2e/connector-view.spec.ts) (end to end): "a view renders only the host's result, as text, follows the theme and sends nothing but its link";
  [`connector/view.test.ts`](packages/domain/src/connector/view.test.ts): "a view's resource lists no connect, resource, frame or base domain, and the origin Claude gives the install's /mcp".
- **A page loads from, and connects to, the app's own origin only.**
  [`page-security.test.ts`](apps/web/src/server/page-security.test.ts): "a page keeps what it loads and where it sends to its own origin".
- **An agent's text is shown formatted, and loads nothing.**
  [`AgentText.test.tsx`](apps/web/src/components/chat/AgentText.test.tsx): "it loads nothing from elsewhere: only the app's own files as images, and no raw HTML".
- **An artifact runs only for a reader who clicked Run on it, alone in an opaque frame**, at that visit and the next ones, until they click Stop.
  [`assistant.spec.ts`](apps/web/e2e/assistant.spec.ts) (end to end): "a generated artifact shows as a card, runs only after Run, in a frame that reaches nothing" and
  "a running artifact's WebRTC reaches no server in Chromium, the only browser that applies the page's connection list".
  [`show.test.ts`](packages/domain/src/artifacts/show.test.ts): "each person lets an artifact run for themselves, for that version alone, and takes it back".
- **A Job reads only the files it may, checked at every use**: a file of a table it works on with Work on data, or one of
  its own Job, or that a message of it carries; any other is answered as one that does not exist, and each model call reads the right again.
  Losing the table stops new copies only: a CLI run keeps reading the copy it already holds in its session's run folder.
  [`files-read.test.ts`](packages/domain/src/platform/files-read.test.ts): "a file of a table outside the agent's, of another Job, held for a chat, or no file at all: the same words",
  "without Work on data, a table's file is refused as if it weren't there",
  "a Job reads a file a message of its own carries, even once a table outside its agent's took it",
  "the right is read at every model call: once the agent loses the table, the file is no longer sent" and
  "Stem has no files_read, so neither has a connected AI app";
  [`files-read-cli.test.ts`](packages/domain/src/platform/files-read-cli.test.ts): "a file outside the Job's reach is refused before any runner is asked" and
  "the runner's fetch as a session serves only a file that session's Job may read now",
  "Stem's session, which has no files_read, fetches no file, whatever its tables".
- **A Job finds only documents it could read with `files_read`, checked at every search**: those a row of a table it works on
  with Work on data holds now; the text searched leaves with its file (below).
  [`files-search.test.ts`](packages/domain/src/platform/files-search.test.ts): "a table outside the agent's, or none, is Not found, and its files never appear in a search of every table",
  "an agent on every table searches them all, or one, and never another workspace's",
  "a file no row holds any more, or never held, isn't found",
  "a chat's attachment, a Job's own file and a file held for a chat are never found, even with a text",
  "names and passages come in a data block, with its rule",
  "its Audit row holds the table and how many files were found, and telemetry the counts: never a word, a name or a passage" and
  "an agent holds it with Work on data alone, and Stem doesn't".
- **A Word or Excel file is opened only in a child process, bounded in time, memory and output, at most two at once, and nothing in it runs**: no
  macro, no formula, no link followed, no network.
  [`office.test.ts`](packages/domain/src/data/office.test.ts): "a %s zip bomb (its declared size a lie: %s) ends as %s within the time limit, this process untouched",
  "at most two files are read at once: a third waits for one of the first two",
  "a workbook with macros is read as its values, its VBA part left alone" and
  "a link to another workbook is never fetched: the value saved here is read".
- **A PDF's text is read only in such a child process**, stopped at 20 seconds or once its memory passes 512 MB, and files are read for search one at a time.
  [`file-text.test.ts`](packages/domain/src/data/file-text.test.ts): "a hostile PDF that inflates past the child's memory ends unreadable, this process untouched",
  "a hostile PDF that never ends is stopped at 20 seconds, the server free meanwhile",
  "a pass reads at most 4 files, oldest first and one at a time: files already stored are caught up with by later passes" and
  "the scheduler's tick starts a pass beside it: never two at once, and a stop leaves the file under way for the next start".
- **The text kept of a document never outlives its file, and only a table's files have one**: a chat's attachment or a Job's own file has none until a table keeps it.
  [`file-text.test.ts`](packages/domain/src/data/file-text.test.ts): "the text goes with its file: deleting the attachment, or the sweep, removes it" and
  "a chat attachment and a Job's own file aren't read until a table keeps them".
- **A Job hands over only a file of its own, downloaded by the run's readers alone**: a file of a table it didn't
  make or of another Job is refused as one that does not exist, and a private conversation's file stays its person's until shared.
  [`files-save.test.ts`](packages/domain/src/platform/files-save.test.ts): "a file of the Job's own is handed as it is, a table's taking it since; any other file, or none: the same words",
  "whoever may read the run downloads the file; one made in a person's private chat stays theirs until shared" and
  "Stem has no files_save, so neither has a connected AI app".
- **A runner hands back only a regular file inside the session's run folder, and only to the request it was sent**: no
  link, `..`, hard link or swap between check and read, at most 10 MiB; the server takes the upload only from that runner,
  for a request of that Job's session still waiting, once.
  [`send-file.test.ts`](apps/runner/src/send-file.test.ts): "a regular file inside the run folder is read; nothing outside it, through a link, or not a plain file",
  "a folder swapped for a link before the read is refused, never followed";
  [`hub.test.ts`](packages/domain/src/runners/hub.test.ts): "handBackFile takes the file only its own runner uploads while the request waits, once, and is traced";
  [`files-send-cli.test.ts`](packages/domain/src/platform/files-send-cli.test.ts): "a path outside the working folder, or given with another file, is refused before any runner is asked".
- **File downloads never run in the app's origin**: only a sniffed raster image is shown inline.
  [`files.test.ts`](apps/web/src/server/files.test.ts): "an SVG or HTML named .png is served as a download, never inline".
- **First-run setup creates the initial owner** only with the setup code, and only once.
  [`auth.test.ts`](packages/domain/src/auth.test.ts): "a wrong setup code is refused before anything happens: no user, no hash", "setup is refused once an owner exists".
- **With two-factor on, a password alone makes no session**, no device is trusted, and only the person, the organization's
  owner (never for themself or for a person of another organization too; never a manager or a Job) and the setup code's reset turn it off.
  [`two-factor.test.ts`](packages/domain/src/two-factor.test.ts): "with two-factor on, a correct password makes no session: a code or an unused backup code does",
  "no device is ever trusted: a request that asks for it gets no two-factor cookie that lasts, and the next sign-in asks for a code",
  "the secret and the codes reach no log, telemetry or Audit row, and the backup codes leave the server only when made";
  [`organization.test.ts`](packages/domain/src/workspace/organization.test.ts): "the owner turns a member's two-factor off, with an Audit row in each workspace the member can open; no manager, Job or other person does, nor the owner for themself",
  "the owner doesn't turn off the two-factor of a person who belongs to another organization too".
- **The Audit says who signed in and out, never from where**, and no agent reads what a person did to their account, or has the Audit's person filter or its download.
  [`sign-ins.test.ts`](packages/domain/src/audit/sign-ins.test.ts): "signing in, changing the password and signing out each write one row in every workspace the person can open, with ids only";
  [`calls.test.ts`](packages/domain/src/audit/calls.test.ts): "audit_list leaves out what a person did to their account, whatever it filters by; a manager still sees it";
  [`download.test.ts`](packages/domain/src/audit/download.test.ts): "the agents' audit_list takes no person: its schema has none, and one given is dropped",
  "audit.download is a manager's: refused to a member, a Job and anyone signed out, with no row; another person's private memory stays out".
- **A provider identity reaches only the account that linked it**, with its password or as it was made: the same address links nothing.
  A provider makes an account only for a pending invitation that may make one, to the address the provider says is verified, and never
  without a password; ownership of an organization goes to no account without one. A provider sign-in never stands for Dispand's
  two-factor code.
  [`providers.test.ts`](packages/domain/src/providers.test.ts): "a provider identity nobody linked makes no session and no row: neither an unknown person nor an account's own address",
  "a link holds for the provider it was made at: the same subject at another one signs in as nobody",
  "an ID token sent by the browser signs nobody in: a sign-in goes through the provider",
  "a wrong password, no session or a Job starts no link, and no other path links without the password",
  "an uninvited address makes no account through any provider route",
  "a provider's return with another invitation's step confirms nothing: that address gets no account from someone else's identity",
  "the invitation's token is in no address of the round trip, and not in clear in the database or the cookie" and
  "a provider sign-in never skips two-factor";
  [`organization.test.ts`](packages/domain/src/workspace/organization.test.ts): "an account without a password can't be handed the organization".
- **The setup code resets a password.** `auth.resetPassword` sets a new
  password for an account only with the setup code, counted with setup's wrong codes, ends that account's sessions, turns its two-factor off, unlinks its identity providers and
  writes an Audit row in each workspace it can open; it answers the same whether or not the address has an account, and is
  refused where the server doesn't make its own accounts (`setup: false`).
  [`auth.test.ts`](packages/domain/src/auth.test.ts): "the setup code resets a password: the new one signs in, the old one doesn't, the sessions end, and each workspace gets an Audit row",
  "a reset gives the same answer whether or not an account uses the address, and hashes either way",
  "a wrong setup code resets nothing and counts with setup's wrong codes; with setup turned off, a reset is refused";
  [`two-factor.test.ts`](packages/domain/src/two-factor.test.ts): "the setup code's reset turns two-factor off with the old password: the new one signs in alone";
  [`providers.test.ts`](packages/domain/src/providers.test.ts): "the setup code's reset unlinks every provider: the old link makes no session, and each workspace gets an Audit row per provider".
- **A page uses manager rights only for a manager who has it open, on their click, their role read again in the change's own transaction, and applies only what it was shown: a target changed since the page read it is refused.**
  It updates a plugin only to the version Dispand offers and only when update by itself would move it, never moving the approved native revision without plugin scans; it installs only the entries its card named, as read then (with plugin scans, only on a finished clean scan); it uninstalls one only with keep or delete stated for each element.
  Its invitations go only to the addresses it names and never count as the owner's handoff: their link enrolls no new account, even if the owner opened the page, and it stays so through a workspace move.
  [`people-acts.test.ts`](packages/domain/src/pages/people-acts.test.ts) (PostgreSQL only): "an act reads its opener's manager role again in its write: no longer a manager by then, nothing is written";
  [`shown.test.ts`](packages/domain/src/pages/shown.test.ts): "every act a page makes says how it applies only what its page was shown";
  [`plugin-acts.test.ts`](packages/domain/src/pages/plugin-acts.test.ts): "a page updates a plugin only to the version offered with nothing to decide, and uninstalls it only with every element stated",
  "a page installs only the skills of the entries its card named, each as read then, on a manager's click",
  "with plugin scans a page installs only on a finished clean scan: anything else is the person's to decide in Plugins";
  [`invite-acts.test.ts`](packages/domain/src/pages/invite-acts.test.ts): "a page's invitation is never the owner's handoff: it enrolls no new account, even opened by the owner, until reissued from People";
  [`held.test.ts`](packages/domain/src/exports/held.test.ts): "someone held whose invitation a page made has a page's invitation on the next install too: its link enrolls no new account".
- **The app is reachable only through the reverse proxy.** No test enforces this: it is how the
  install is deployed (`docs/user/self-hosting/reverse-proxy.md`). That setup counts its caller by `X-Real-IP` alone is tested in
  [`rpc.test.ts`](apps/web/src/server/rpc.test.ts): "wrong setup codes are counted by X-Real-IP, whatever X-Forwarded-For says".

### [People and workspaces](docs/security/workspaces.md)

- **A private trigger, and its Jobs, are its owner's alone.** A manager knows that it exists, whose it is and what it costs, and may delete it; nobody else is told of it, and once its owner left it starts nothing.
  [`private.test.ts`](packages/domain/src/triggers/private.test.ts): "someone's private trigger is there for them alone: no one else sees, reads, runs, edits or takes it through any procedure",
  "a manager is told that a private trigger is there, whose and on which agent, and may delete it; a member neither";
  [`private-job-readers.test.ts`](packages/domain/src/triggers/private-job-readers.test.ts): "private trigger's Jobs › no list, count, search or read tells anyone else of one, and its owner finds them under the trigger, not among their chats";
  [`private-left.test.ts`](packages/domain/src/triggers/private-left.test.ts): "a private trigger stops as its owner leaves the workspace, whatever fires it, and stays; back, it goes on".
- **A private agent, its triggers and its Jobs, are its owner's alone.** A manager knows that it exists, whose it is, what it costs and its limits, and may set those and delete it; nobody else is told of it, and once its owner left it runs nothing.
  It is private from the moment it is made: no agent of the workspace becomes private, so nobody else has work under way on it, a trigger on it or a change of it to come. It serves only its owner's own private work.
  It follows the workspace's shared skills and its harness, whose changes are neither refused nor told to anyone for it: a skill, or a shared account its maker never finished connecting, that a colleague deletes is lost to it, and they aren't told that it had it. A tool a skill's change adds reaches its owner's private accounts only once they allow it.
  Its owner alone opens it, and no private account is granted. Its triggers and its past Jobs stay private, with two exceptions the opening dialog states:
  once it is open, who manages the workspace reads in the Audit the rows it and its Jobs wrote while it was private (when each Job started and ended, its harness and runner, its tool actions, the consults it made or answered, with their outcome and the consulted Job's id: names, ids and kinds only);
  and a chat its owner shares shows the consults that chat made to it while it was private, with their transcripts.
  Who manages the workspace reads the model it runs on, under its harness, only while that model has no list price, so that they can price it (`spending.prices`).
  Accepted: in the workspace's usage, managers read for a "Private agent" its provider, the kind of credential, and its calls, tokens and cost per day, never its harness, its model or any content.
  Accepted: members read an "Other" row there, which counts its use with no name.
  [`private.test.ts`](packages/domain/src/agents/private.test.ts): "private agent › every procedure and tool is listed: called below, or with why it neither reads nor uses an agent";
  [`access.test.ts`](packages/domain/src/agents/access.test.ts): "agent access › opened, it alone opens: its triggers and past Jobs stay its owner's, its memory stays without what they cleared, and no account is granted";
  [`private-agent.test.ts`](packages/domain/src/spending/private-agent.test.ts): "a private agent's use › a member is told of no private agent: its calls are in “Other”, with no harness; who manages the workspace reads that one made them, on no harness either, its owner of which model";
  [`private-told.test.ts`](packages/domain/src/agents/private-told.test.ts): "private agent told › who prices models reads a private agent's only when it has no list price, its owner always, and nobody else".
- **A Private skill is its owner's alone.** Nobody else lists, finds, reads, changes, gives it to an agent or invokes it; an agent that carries it shows it to them as a restricted item, and their Jobs of that agent don't start.
  It goes only on what its owner alone opens, a Job that uses it is limited by it (who may read the Job must be able to open it), and its owner invokes it only in a conversation nobody else reads, which then can't be shared.
  Who oversees private items knows it exists and whose it is, and may delete it, never reading its name. A skill Stem carries is never Private, and changing it, or Stem's skills, takes Change workspace settings.
  [`access.test.ts`](packages/domain/src/skills/access.test.ts): "skills access › made Private, a skill leaves everyone else's list, page, search and commands; its owner keeps it",
  "skills access › a Private skill goes only on what its owner alone opens; a colleague's agent masks it and doesn't start",
  "skills access › its owner invokes a Private skill only in a conversation only they read, which then can't be shared",
  "skills access › a skill Stem carries can't be made Private, and its access, like Stem's skills, takes Change workspace settings".
- **A private copy of an agent gives its maker nothing they couldn't read or do: only who may open the original makes one, decided in the copy's transaction, and Stem has none.**
  Each action asks, runs or is off as on the original. It takes none of the original's memory, no yes to a private account, nobody's subscription, and native plugins only from who may grant them, those the original still has once it is held.
  [`copy.test.ts`](packages/domain/src/agents/copy.test.ts): "private copy › refuses who can't read the original, and Stem, and makes nothing",
  "private copy › its native plugins come along only for who may grant them",
  "private copy › it remembers nothing of the original's, whose memory stays as it was";
  [`personal-placement.test.ts`](packages/domain/src/engine/personal-placement.test.ts): "a private copy of a colleague's agent runs on its maker's own subscription, never on the original owner's".
- **Workspace access to a job is checked against the current membership.**
  [`job-access.test.ts`](packages/domain/src/workspace/job-access.test.ts): "a signed-in person's job reads follow current workspace access, including an open stream".
- **A held workspace doesn't change, and nothing outside is under way in it.** Only its organization's owner holds it, once no session, tool call, token refresh, model call or delivery is under way there (each a row written before it goes and closed after; a runner away or without containers blocks it until marked gone, which revokes it); the database then refuses every write into it but a token's revocation. Webhooks that come meanwhile are kept apart and handed over at the release, and a connected app's token refresh is told to try again later.
  [`hold-write.test.ts`](packages/domain/src/workspace/hold-write.test.ts): "every table that belongs to a workspace refuses a held one's writes, or is listed here with whose it is";
  [`at-work.test.ts`](packages/domain/src/workspace/at-work.test.ts): "each kind of outside call keeps a hold away while its row is open, and one a dead process left stops counting after longer than it can last",
  "webhooks that come while a workspace is held are kept apart from it, within the trigger's own count, and handed to it once released";
  [`open-sessions.test.ts`](packages/domain/src/workspace/open-sessions.test.ts): "a runner away for days blocks a hold until it is marked gone, which revokes it: nothing it says then counts",
  "placing a hold ends no session: it is refused with those that are live, at work or not";
  [`oauth.test.ts`](packages/domain/src/connector/oauth.test.ts): "a held workspace's app is told to try its refresh again later, never that its sign-in is over, and the same token refreshes once released".
- **A Read-only person has no role, but where the code asks for a reader by name**: they read tables, the files in their cells and
  the pages agents built, list and revoke the access tokens they made before, and otherwise change, start and are asked nothing.
  [`scopes.test.ts`](packages/domain/src/rpc/scopes.test.ts): "the procedures a reader may call are those of READER_PROCEDURES, no more and no fewer" and
  "every use of a reader variant and every direct read of workspace_members is one of these", so a new one fails until it is classed;
  [`reader.test.ts`](packages/domain/src/workspace/reader.test.ts): "a reader is refused what members and managers do, and reads no run, agent, person or setting",
  "a reader opens no file attached in a chat", "a reader is no one an agent may ask" and
  "a reader opens the built pages, told nothing of the agent; a page reads for them and changes nothing";
  [`routing.test.ts`](packages/domain/src/engine/routing.test.ts): "a reader is asked at no hop: neither the pick the Job was given, nor the agent's creator";
  [`sender.test.ts`](packages/domain/src/push/sender.test.ts): "a member who becomes a reader gets no push for what still waits for them";
  [`connect.test.ts`](packages/domain/src/connector/connect.test.ts): "a workspace the person only reads is not offered, and a press into it grants nothing";
  [`tokens.test.ts`](packages/domain/src/tokens/tokens.test.ts): "a reader lists and revokes only their own tokens, made before they only read, and makes none".
- **An invitation's e-mail goes only to the invited address**, and only where the install sends invitations by e-mail (none by default),
  once the invitation is committed; a failed e-mail leaves it as made, and its Audit row says nothing of the e-mail.
  [`invitations.test.ts`](packages/domain/src/workspace/invitations.test.ts): "an install that sends mail is given the invitation once made, at each issue, and its Audit row says nothing of the e-mail",
  "an invitation stays as made when its e-mail throws, fails or is over the limit; an install that sends none says off" and
  "no e-mail goes for an invitation whose transaction fails".
- **A table only managers open is as if it weren't there to anyone else**: a member and a Read-only person find, open and receive
  nothing that holds its name, fields, rows or files, and get for its ids what they get for an id of nothing. The role is read at each
  call. Naming such a table, and changing or deleting what does, are a manager's acts. A scope of "all" tables leaves it out.
  [`managers-only-readers.test.ts`](packages/domain/src/rpc/managers-only-readers.test.ts): "managers only › every procedure is listed: called on such a table below, or with why it reads none"
  and "managers only › no procedure tells a member or a Read-only person of it, and each that could tells a manager";
  [`table-readers.test.ts`](packages/domain/src/data/table-readers.test.ts): "table readers › every file that reads tables, rows, fields or their files itself is listed: checked, or with why it needs no check",
  "table readers › nothing but table-access.ts reads the mark of the tables' own row" and
  "table readers › whatever is told a table's schema, or why a step on it can't run, asks whether it may be", so a new one fails until it is classed;
  [`managers-only.test.ts`](packages/domain/src/data/managers-only.test.ts): "managers only › a member and a Read-only person get for its table, rows and fields what an id of nothing gets",
  "managers only › the role is read live: a new manager reads it at once, a former one is refused at the next call" and
  "managers only › its files open for managers alone; a chat's file is unchanged";
  [`managers-only-uses.test.ts`](packages/domain/src/data/managers-only-uses.test.ts): "managers only › only a manager gives it: an agent, a trigger, a workflow step, a widget, a page's version" and
  "managers only › what reaches it is a manager's to change and delete, whoever made it, and a member's again once it opens".
- **An agent's Job opens a table only managers open when a manager gave it to the agent by name and the person the Job works for
  (`runs.owner_id`) manages the workspace**, both read at each call; for any other Job, Stem's and a connected app's always, it isn't there.
  [`managers-only-readers.test.ts`](packages/domain/src/rpc/managers-only-readers.test.ts): "managers only › every tool of an agent is listed: called on such a table below, or with why it reads none"
  and "managers only › no tool tells a Job of it that wasn't given it by name or works for a member, and each works for one given it, for a manager", so a new tool fails until it is classed;
  [`managers-only-agents.test.ts`](packages/domain/src/data/managers-only-agents.test.ts): "managers only › a Job's right is read at each call: its person's role, and the table's name on its agent",
  "managers only › Stem's save refuses it, even a manager's, and Stem never opens one it named before";
  [`tools.test.ts`](packages/domain/src/connector/tools.test.ts): "managers only › a connected app, Stem for its person, opens no such table, whoever they are";
  [`data-step.test.ts`](packages/domain/src/engine/data-step.test.ts): "managers only › a step on such a table runs for a person who manages the workspace, and marks its run; for anyone else the table is gone".
- **A run that used such a table is a managers' record** (`runs.managers_only`, marked before the run is told anything of the table, never cleared):
  only who manages the workspace reads it, and its person their own conversation; its Questions and Approvals reach a manager alone; it writes
  no memory a member reads. A deleted table counts as managers only: what still names it is told to who manages the workspace alone.
  [`managers-only-agents.test.ts`](packages/domain/src/data/managers-only-agents.test.ts): "managers only › the mark comes first: a use that then fails leaves the run marked",
  "managers only › a marked Job writes no memory a member reads: its person's private one and that table's stay open";
  [`managers-only-runs.test.ts`](packages/domain/src/rpc/managers-only-runs.test.ts): "managers only › no reader of runs tells a member or a Job of a managers' record; a manager reads it, and its person their own conversation";
  [`pass.test.ts`](packages/domain/src/questions/pass.test.ts): "a managers' record's item is passed to and taken over by a manager alone";
  [`consults.test.ts`](packages/domain/src/engine/consults.test.ts): "managers only › a managers' record's consult is one from its creation: a member reads neither, and what it asks goes to a manager";
  [`managers-only-uses.test.ts`](packages/domain/src/data/managers-only-uses.test.ts): "managers only › once it is deleted, what still names it tells a member no more than before, and a manager all of it".
- **What spans workspaces reads ids, kinds, statuses, times and hashes, never content.**
  [`system-reads.test.ts`](packages/domain/src/db/system-reads.test.ts): "what runs under SYSTEM names only ids, kinds, statuses, times and hashes, and writes nothing".
  Work SYSTEM hands to a function it doesn't show (a listing, the scheduler's tick) is listed there, so a new one fails until it is;
  "what the listings, a tick, a recovery and the startup send under SYSTEM reads only ids, kinds, statuses, times and hashes" replays that SQL as a role granted only those columns, raw `sql` text included.
- **One condition decides who reads a run.** `readableRun` (`workspace/access.ts`): a run in a conversation (it points
  to the run that began it: a chat to itself, a consulted run to its asker's) is read by that conversation's person, or by
  anyone once its person shares it. A run in none (a schedule's, a poll's, an event's, a button's, a workflow's not opened by its chat,
  and what those consulted, past ones included) is the workspace's: every member and every Job read it, but a managers' record (above).
  Of its person's conversations, a Job reads those with its own agent, when it is one itself and not shared: a consulted Job reads none.
  A missing pointer would publish a chat, so the database refuses a chat Job without one. A run named by its id goes through one entrance
  (`inReadableRun`), which checks again after the read (`stillReadable`), and a run's id is given only to who can open it, but in the Audit and a limit per Job's item, for managers, and in a Job that a trigger on Jobs started.
  [`run-content.test.ts`](packages/domain/src/db/run-content.test.ts) (it doesn't see names inside raw `sql` text): "every file that names what a run holds is listed with what keeps another person's private conversation out of it";
  [`readable-run.test.ts`](packages/domain/src/workspace/readable-run.test.ts): "an agent a colleague edited reads nothing its person told another agent: not from her chat with it, nor consulted, nor through its inbox",
  "every person and Job reads the runs the rule gives them and no other: the workspace's, whoever started them; and of the conversations, no Job more than its person's";
  [`run-starts.test.ts`](packages/domain/src/workspace/run-starts.test.ts): "run starts › whatever starts a run, it is read by whom its way of starting says, through every procedure and tool: the workspace's by every member and Job, a conversation's by its person";
  [`run-controls.test.ts`](packages/domain/src/rpc/run-controls.test.ts): "a person's chat with an agent, and the Job it consulted, are read by that person and their Jobs of that agent alone",
  "only its person sends in a chat, changes its model or its queue, interrupts, stops, answers or sets it up: never a colleague, a manager, the owner or a Job",
  "each kind of run the engine makes points to its conversation: a chat and a workflow chat to themselves, a consult to its asker's, any other to none",
  "a private conversation's ids reach nobody who can't open it: not in what it caused, the memory it wrote, the Inbox or a list";
  [`private-conversations-migration.test.ts`](packages/domain/src/db/private-conversations-migration.test.ts): "0177 places every past run in its conversation, erases a deleted person's, gives questions back and refuses a chat without one".
- **Only a conversation's person shares it, and stops; sharing opens that one alone.** Never their other conversations, their private memory, or
  what those consulted. A request that arrives after a later one changes nothing. Once shared, its agent and what it consults read only what the
  workspace reads, and itself. A session that began before may still hold private things, so it writes to no shared memory, nor does what it consults,
  until the person's next message starts a new one, given none of them. What people already read or copied, and what agents already used, stays.
  [`conversation-readers.test.ts`](packages/domain/src/rpc/conversation-readers.test.ts): "conversation readers › every procedure and tool is listed: called below, or with why it shows nothing of a conversation",
  "conversation readers › nobody else reads a private conversation by any of them",
  "conversation readers › a colleague's read under way when its person stops sharing gives nothing written after, wherever it was";
  [`sharing.test.ts`](packages/domain/src/workflows/sharing.test.ts) (who may, a late request, the open pages that close);
  [`shared-chat.test.ts`](packages/domain/src/engine/shared-chat.test.ts) (its sessions and their memory).
- **A notice about spending, open or closed, is the workspace's: whoever manages it now reads it, and no one else.** It is addressed to nobody; the role is
  asked at each read, answer and push (`isFor`, `spending/items.ts`), so whoever lost it reads none any more. A workflow run's limit per Job is its starter's too, who alone stops the run while they may open the workspace.
  [`items.test.ts`](packages/domain/src/spending/items.test.ts): "a notice is the workspace's: each of those who manage it reads, counts and may answer it, no member does, and the first answer settles it for all",
  "a notice of any kind, closed or open, is read by whoever manages the workspace: not once they lost the role, and again once it is back";
  [`budget-item.test.ts`](packages/domain/src/spending/budget-item.test.ts): "an item opened again for a manager's own private chat says so to them, and to the others only that a private conversation paused, as each may read it now";
  [`job-items.test.ts`](packages/domain/src/spending/job-items.test.ts): "job limit item › its push goes once to each device of those who manage the workspace now, in their language, and to a workflow run's starter";
  [`job-items.test.ts`](packages/domain/src/spending/job-items.test.ts): "job limit item › a colleague's scheduled Job of Stem tells its manager only what every member reads on the Job",
  "job limit item › a Job a private conversation consulted says to a manager only that one paused: they let it spend more, and only its person stops it, shared or not".
- **Reading a run gives no control of it.** What answers, stops, continues or acknowledges a run says itself who may, whoever reads it: a colleague's
  workflow run is stopped, and its failure seen to, by its starter alone (once they may no longer open the workspace, a person who manages it stops the run), and a Job answers in its inbox only what its own person's Jobs ask, outside conversations.
  [`run-controls.test.ts`](packages/domain/src/rpc/run-controls.test.ts): "everyone in the workspace reads a colleague's workflow run, and no one but them changes it: not a member, a manager or the owner";
  [`waits.test.ts`](packages/domain/src/spending/waits.test.ts): "waits › a member can't stop another person's Job through a group, and no one stops another person's chat or workflow run";
  [`procedures.test.ts`](packages/domain/src/jobs/procedures.test.ts): "runs.stop: a manager stops the workflow run of someone who left the workspace or was deleted, never one of their conversations";
  [`failures.test.ts`](packages/domain/src/jobs/failures.test.ts): "a workflow run's failure is its person's alone to see to: a manager and the owner, who read the run, neither acknowledge it nor are told who did";
  [`inbox.test.ts`](packages/domain/src/questions/inbox.test.ts): "a colleague's Job of the same agent reads the workspace's Jobs, but neither finds nor answers in its inbox what another person's ask".
- **A conversation's questions go to its person alone, then end unanswered.** The agent's creator and the organization's owner are never asked,
  whatever "May ask people" says.
  [`routing.test.ts`](packages/domain/src/engine/routing.test.ts): "a consulted Job asks the conversation's person, the only hop, with May ask people on and off";
  [`steering.test.ts`](packages/domain/src/engine/steering.test.ts): "consults › from a private chat with any agent that has configure, what it consults is its person's alone: nobody else reads or answers it, and it reads only itself and saves nothing".
- **Nobody who left keeps an agent working in their conversations**, shared or not, however they left: the scheduler's next tick stops them, with
  what they consulted, their questions and their queues. A shared one can still be read.
  [`leaving.test.ts`](packages/domain/src/engine/leaving.test.ts): "someone %s: their chat stops in the middle of its turn, with its questions, its queue, whom it consulted and the proposal behind"
  (and the same for someone removed from the workspace, and out of the organization), "a conversation someone shared stops too when they leave, and stays readable",
  "a checkpoint whose Approval was erased with its person is asked of whoever the Job's questions go to now, once".
- **Deleting a person erases their conversations that aren't shared**, with what they consulted.
  [`private-conversations-migration.test.ts`](packages/domain/src/db/private-conversations-migration.test.ts): "after 0177, deleting a person deletes their conversations that aren't shared and what those consulted; their shared ones and workspace Jobs stay".
- **A manager never stops another person's conversation, or a Job it consulted**, shared or not: not from What waits, nor at a limit per Job. Private,
  the item of a budget or of a limit per Job tells them only that a private conversation paused, and since when; they may still let it spend more,
  which names the Job by its id, on no page.
  [`job-items.test.ts`](packages/domain/src/spending/job-items.test.ts): "job limit item › a Job a private conversation consulted says to a manager only that one paused: they let it spend more, and only its person stops it, shared or not";
  [`run-controls.test.ts`](packages/domain/src/rpc/run-controls.test.ts): "a manager, not a member, sees to a failure and stops a Job at a budget only in runs they read: never a colleague's conversation";
  [`budget-item.test.ts`](packages/domain/src/spending/budget-item.test.ts): "a person's own chat or button Job paused after the item closed opens it again, once per person and period, naming no one".
- **A run reads its workspace's catalog, never its starter's.**
  [`no-person-lookup.test.ts`](packages/domain/src/engine/no-person-lookup.test.ts): "no code finds a run's rows by the run's person, but the listed sites".
- **An organization's refusal tells an outsider nothing.**
  [`gate.test.ts`](packages/domain/src/workspace/gate.test.ts): "a person who isn't a member of the refused organization still gets NOT_FOUND there".
- **A workspace has one Stem, and what each person did with their own before stays theirs.**
  [`one-stem-migration.test.ts`](packages/domain/src/db/one-stem-migration.test.ts): "on upgrade one Stem stays, the organization owner's, and every person reads exactly what they read before",
  "after the upgrade no reader, whoever or whatever Job asks, shows one person's past to another",
  "an upgrade that stops halfway changes nothing, and works when it is run again";
  [`levels.test.ts`](packages/domain/src/rpc/levels.test.ts): "levels › Stem is the workspace's: a member opens the one there is and changes it as any agent, and nobody renames or deletes it",
  "levels › a shared agent's Job, started by a person, finds Stem as any agent, and their chats with it or its Questions through no Job tool";
  [`levels-consults.test.ts`](packages/domain/src/rpc/levels-consults.test.ts): "levels › a Job of an agent with `configure` consults Stem as any other, and no longer once its agent may not";
  [`built-in-reads.test.ts`](packages/domain/src/agents/built-in-reads.test.ts): "every read of the built-in agent's marker is listed with why it is no rule of Stem's alone",
  "no statement pairs the marker with a person: Stem is nobody's".
- **An export carries the workspace's private things, encrypted under the owner's passphrase: whoever holds the file and the passphrase can read them.** Only the organization's owner starts one, confirmed again within five minutes; every member is told in their Inbox first, an Audit row holds its kinds and counts, and no plain copy reaches the disk. On an install several organizations share, it carries only the owner's own sign-in, everyone else is invited where it is loaded, and the install only exports: it starts no move. It never carries the tokens a provider gave a person's sign-in, nor a script's access token.
  [`export.test.ts`](packages/domain/src/exports/export.test.ts): "only the organization's owner exports a workspace or releases it: not a manager, a member or a Job",
  "an export and a release each need the owner confirmed in the last five minutes, in the session that asks",
  "a copy from an install several organizations share carries only its owner's own sign-ins; one whose install holds its organization alone, everyone's",
  "an install several organizations share only exports: a move is refused before anything is held, readied, stopped or told, and a backup goes".
- **A file to import is untrusted, and only its organization's owner loads it, confirmed again, into an empty workspace of theirs or one moved away.** It waits encrypted, a day at most, chooses no organization, workspace, person, id or path, and is loaded whole or not at all. Where the install holds another workspace it makes and changes no account: everyone it names is invited, a sign-in link in it gives no sign-in, and what is theirs stays held until they accept with the file's address. It activates nobody's personal subscription, and a runner comes back only by its token, of which the file holds the hash.
  [`import.test.ts`](packages/domain/src/imports/import.test.ts): "only the organization's owner uploads or reviews a file, confirmed again: not a manager, a member or a Job, nor for another's workspace";
  [`ids.test.ts`](packages/domain/src/imports/ids.test.ts): "every id the fixture's records hold is a new one of this install, wherever it is, and none of the archive's is left";
  [`run.test.ts`](packages/domain/src/imports/run.test.ts): "the same file where another workspace is makes no account: its people are invited with their roles, what is private to one is held, and what they made is the owner's",
  "a write that fails halfway leaves the workspace, the accounts and the file store as they were, and the file to load again",
  "a file activates no subscription, whoever's runner and sign-in it names and whatever that runner reports: each waits for its person to enroll it again";
  [`later.test.ts`](packages/domain/src/imports/later.test.ts): "nor where another workspace is, which takes no way to sign in from a file, whoever accepts";
  [`join.test.ts`](packages/domain/src/imports/join.test.ts): "a file that names one address with an account here and one without is answered the same for both, and makes neither a member".

### [Agents](docs/security/agents.md)

- **An agent's Job reaches the workspace's data only through declared tools, within what its agent was given.**
  [`tools.test.ts`](packages/domain/src/platform/tools.test.ts): "every procedure of the router is a tool or declared not a tool, never both";
  [`call.test.ts`](packages/domain/src/platform/call.test.ts): "a table outside the Job's tables is refused like a missing one".
- **A Job has a manager's rights only when that manager started it themselves, read at each call.** What a schedule, a poll, an event or a
  consult fires acts for no one, whoever made the trigger or the agent, Stem included.
  [`levels-settings.test.ts`](packages/domain/src/rpc/levels-settings.test.ts): "levels › a Job of %s has a manager's rights only when that manager started it themselves, whoever made the agent",
  "levels › a member's schedule on a manager's Stem never acts as the manager".
- **An agent changes what agents may do only as a person approved it, write by write.**
  [`proposals.test.ts`](packages/domain/src/platform/proposals.test.ts): "every tool marked as a grant is refused without a proposal".
- **A workflow an agent saves shows what it does with nobody asked before anyone approves it.** Every trigger field type, step type and data
  action is classified.
  [`workflow-items.test.ts`](packages/domain/src/platform/workflow-items.test.ts): "every trigger field type, step type and data action is classified, and an unknown one shows unclassified",
  "a steered Job's direct save asks; reading a workflow stays free".
- **A person answers an Approval through one path, every check read at use.** The Inbox's answer goes through `answerItem`
  (`questions/answer.ts`), which checks, in the transaction that records the answer, that the answerer is its addressee, that it
  still waits (the first answer settles it), and that an Approval of a proposal holding an item only a manager may make (each item
  tool marks it, as its procedure's `manager` middleware says) is approved only by someone who manages the workspace then;
  anyone else is refused, told who does, and nothing is recorded or made. A decline makes nothing, so its addressee gives it.
  Several answered at once are several answers through that path (`answerTogether`): at most 10, of one agent for one action, by a
  person and never a Job, never remembered; one refused leaves the others as they are.
  [`answer.test.ts`](packages/domain/src/questions/answer.test.ts): "one answer path › an approver who stopped managing since it was asked is refused, naming who can, before anything is made",
  "one answer path › the first answer settles: a second one is a conflict and changes nothing";
  [`together.test.ts`](packages/domain/src/questions/together.test.ts): "answered together › several Approvals are several answers, each through the one path with its own Audit row and one batch id",
  "answered together › two actions or two agents are refused whole",
  "answered together › one not addressed to the caller is refused by itself, and says nothing of what it is";
  [`tools.test.ts`](packages/domain/src/platform/tools.test.ts): "every item tool marks whether its procedure is a manager's, as the procedure's own middleware says".
- **An item changes hands by a person's act only to someone who may already read what it is about, and still only its addressee answers it.**
  Whoever it waits on passes it to a colleague, or a manager takes over one that has waited a day, never an agent. The receiver is a member who may
  read the run, and manages the workspace when only a manager may approve it (`mayReceive`, `questions/receive.ts`), asked when it moves and at every
  use after. What a conversation asks, a checkpoint, a personal subscription's items, a turn limit's and a proposal to put a schedule on its owner's own never move so.
  [`pass.test.ts`](packages/domain/src/questions/pass.test.ts): "passing an item › nobody but its addressee passes an item, and an unknown one reads the same",
  "passing an item › a reader, an archived person, an agent and anyone outside the workspace can't receive",
  "passing an item › a proposal with an item only a manager may make, and a plugin update, go only to one",
  "passing an item › an answer read while the receiver still could is refused once they can't",
  "taking over an item › nobody but a manager takes over, and not one who has it already" and
  "what never moves › a conversation's items, a checkpoint, a manager's setup step, notices, consults, a personal subscription's and a turn limit's are neither passed nor taken over".
- **A member's setup leaves what only a manager may approve to a manager.** A conversation's proposal asked of a member
  holds no manager-only item: those go to a manager's step, made only once a manager approves its Approval.
  [`manager-steps.test.ts`](packages/domain/src/platform/manager-steps.test.ts): "manager steps › a member's setup with Gmail and a budget is proposed without them, its Gmail agent a draft, and a step holding both",
  "manager steps › the step sent to a manager reaches their Inbox, and approving it makes the items, completes the step and wakes the conversation".
- **An agent changes the checkpoint only as a person who manages the workspace approved it.**
  [`checkpoint.test.ts`](packages/domain/src/platform/checkpoint.test.ts): "checkpoint › without an item a manager approved, no agent changes it",
  "checkpoint › an approval by someone who no longer manages applies nothing", "checkpoint › an approved item whose before has moved applies nothing".
- **An agent never raises its own limit, nor any other, unless a person who manages the workspace approved it.** Their role is read in
  the transaction that writes, and whoever the agent's Job acts for gives it nothing.
  [`spending-gate.test.ts`](packages/domain/src/platform/spending-gate.test.ts): every test, one per route (a direct call, a member's
  approval, a role lost before or during the apply, a schedule, a consult, a steered conversation, an Approval that moved to a member);
  [`procedures.test.ts`](packages/domain/src/spending/procedures.test.ts): "a Job, even one whose person manages the workspace, changes none of them";
  [`spending-proposals.test.ts`](packages/domain/src/platform/spending-proposals.test.ts): "spending proposals › a stale before is refused",
  "spending proposals › a removed override shows the limit its Jobs inherit, what it pauses, and applies only while it holds".
- **Someone else's text goes into a prompt as data, in a block it can't close.** It binds no model: the rights above hold.
  [`prompt-data.test.ts`](packages/domain/src/engine/prompt-data.test.ts): "every Job prompt shows the values of its firing that the platform doesn't make in a block only";
  [`prompt-sites.test.ts`](packages/domain/src/engine/prompt-sites.test.ts): "every place a model session is given text is classified".
- **A Job's token is the only way into the Job endpoint (`/mcp/job`), and it dies with the Job.**
  [`token.test.ts`](packages/domain/src/platform/token.test.ts): "a token names its Job while the Job goes on, and nothing after".
- **A live runner session never runs an action its member's current settings forbid, and its grants only narrow.** It may get back an action
  a member has just re-enabled (a disable undone before its narrowing read the session: `docs/security/agents.md`). The server narrows every
  update against what the session last had, and checks a start's grants when it is numbered, its step locked.
  [`runner-permissions.test.ts`](packages/domain/src/engine/runner-permissions.test.ts): "an action disabled, then enabled again, while the runner is away stays denied to the live session",
  "an action disabled, then enabled again, while the session's turn is held goes out disabled, and the enable's own narrowing gives nothing back",
  "an update read before a drop goes on no other connection: the next one's catch-up narrows from its own read",
  "a start built before a drop isn't written on the next connection: it goes again under its number, built anew",
  "a start retried under its number carries no more than when it is numbered",
  "a revocation committed while a new session's start was built comes off that start before it goes, and what an old session was denied stays off it",
  "an action disabled again while a resume's start is built stays off it, though what the lost session was denied doesn't change",
  "an action the owner allowed and remembered stays unasked in the session that asked, across a reconnect",
  "enabling another action of the tool revokes an allow remembered for the run, without strict permissions";
  [`strict-permissions.test.ts`](packages/domain/src/agents/strict-permissions.test.ts): "with strict permissions, enabling an action again makes the tool's Always ask, and narrows the sessions already running".
- **A poll is never a way around action approvals or an agent's tools.**
  [`pollable.test.ts`](packages/domain/src/tools/pollable.test.ts): "an action an agent must ask before using is never polled, whatever the owner allowed".
- **A webhook URL starts only its own trigger's Job, as text, and is shown once.** `/hooks/<secret>` is public by design: its
  secret (32 random bytes) is kept as its SHA-256, compared in constant time, never logged, traced or shown again; a person
  makes or replaces it, never a Job. The body is outside text in a data block, as a polled item is, and picks no agent, tool or
  setting. An unknown, wrong or disabled URL gets the same 404; the body is capped at 256 KiB before it is read, an address
  at 120 requests a minute, a trigger at 100 deliveries waiting; Jobs follow the trigger's hourly cap and budgets.
  With a signature check (GitHub, Stripe, Standard Webhooks or HMAC), a delivery is stored only when its HMAC-SHA256 over the raw body matches
  the signing secret a person typed (sealed, never shown again, set or removed by a person only); otherwise the same 404.
  A trigger's list of events chooses which deliveries start Jobs; it is not what keeps anyone out. An event's name reaches
  the Job inside the data block and the trigger's settings, never the Audit, telemetry or a log.
  [`signatures.test.ts`](packages/domain/src/triggers/signatures.test.ts): each provider's published example;
  [`webhooks.test.ts`](packages/domain/src/triggers/webhooks.test.ts): "with a signature check, only a signed delivery is stored; Stripe's are keyed by their event id",
  "a Standard Webhooks delivery sent again with its webhook-id starts no second Job, whatever its Idempotency-Key";
  [`webhooks.test.ts`](packages/domain/src/triggers/webhooks.test.ts): "an unknown, malformed, replaced or disabled URL is not found, and stores nothing",
  "a repeated delivery, by its id, starts no second Job, even once its first was started; without an id each one does",
  "past the waiting limit a delivery is refused; past the hour's cap they wait their turn",
  "webhook events › an event not on the list, or with no name, is filtered: nothing stored, counted by name",
  "webhook events › a filtered delivery is in the Audit and telemetry, never its event's name";
  [`apps/web/src/server/webhooks.test.ts`](apps/web/src/server/webhooks.test.ts): "an unknown URL, a body past 256 KiB and one that isn't text are refused, without a word that tells them apart".
- **Memory steers the agents that work on data, never one that configures until a person accepts it.**
  [`read.test.ts`](packages/domain/src/memory/read.test.ts): "a Job that configures never gets, in its prompt, an entry an agent without configure wrote, until a person accepts it".
- **A person's private memory with an agent is read by their conversations with it that aren't shared, and by them alone.** Such a conversation
  writes there, and to a shared memory only as a proposal its person approved; an agent it consults writes to none. Never in a runner's
  memory files; a session's transcript, on its runner's disk, holds what that session was given of it, as it holds the conversation. With the image, a
  session sees its own conversation's transcript alone; on the bare install, a command that someone allows in their own Claude Code session, or any under bypass permissions, can read it ([Sessions](docs/security/sessions.md)).
  [`private.test.ts`](packages/domain/src/memory/private.test.ts): "private memory › no other Job reads it, by any path: not in its prompt, its files, a tool, or the Audit",
  "private memory › its person alone lists, finds, changes and is shown the Audit of it; for anyone else each of these says it isn't there",
  "private memory › nothing of it goes in a runner's memory files, for the conversation that reads it either",
  "private memory › a private conversation writes no shared memory but as a proposal its person approved; what it consults writes none";
  [`two-conversations.test.ts`](apps/runner/test/sandbox/two-conversations.test.ts), on gVisor, for each CLI: "each sees only its own workspace and transcript, and a shell write waits for its answer";
  [`memory-readers.test.ts`](packages/domain/src/db/memory-readers.test.ts) lists every file that may read memory, with what keeps a private entry its person's;
  [`private-memory-migration.test.ts`](packages/domain/src/db/private-memory-migration.test.ts): "0181 makes each Stem's own memory its person's private memory with it, whatever state its rows are in, and moves nothing else".
- **A steered Job asks before every change, and consults nobody; on a runner, steering text reaches only a session started steered, the runner's strictest.**
  [`steering.test.ts`](packages/domain/src/engine/steering.test.ts): "steered › Stem consults an agent without configure, and its conversation asks before every change from the answer on",
  "steered › any agent with configure consults both sides at once, with nobody asked first, and only the other side's answer steers it",
  "steered › an agent without configure consults its own side only, and the answer steers nothing",
  "steered › a Stem on an older runner keeps the same-side reach: refused at the ask, at delivery and in its ask list; on one that takes steered starts it reaches both sides",
  "steered › a Job whose agent carries a community skill is steered from its start, on a cloud harness too",
  "steered › an agent carrying a community skill starts steered on a runner that takes steered starts, and never on an older one",
  "steered › a Job that can't propose asks its person for each write, the exact call, and makes it once approved";
  [`trial.test.ts`](packages/domain/src/engine/trial.test.ts): "trying a schedule that is off starts one Job now, a trial, steered from its start, and leaves the trigger off and unfired",
  "a runner too old for a steered start refuses a trial, and the trigger says why before anyone presses",
  "a Table change is tried on a recorded change it watches and whose row meets its conditions now; one they refuse isn't offered or tried";
  [`community.test.ts`](packages/domain/src/plugins/community.test.ts): "community skills › an install from a repository the directory gave is marked, and its card shows what the token binds";
  [`steered.test.ts`](packages/domain/src/platform/steered.test.ts): "steered › every tool is free for a steered Job, or a change it proposes, or refused";
  "steered › the tools whose results come from outside are exactly these, and each steers the Job that reads them";
  [`skills-search.test.ts`](packages/domain/src/platform/skills-search.test.ts): "skills search › runs as an ordinary call with keywords only, and its results steer the Job, which searches on",
  "skills search › its row in the conversation shows every word it sent",
  "skills search › a CLI Job is refused the search and the marketplace reads, before anything is fetched or steered",
  "skills search › with the directory turned off, it is refused before the Job is steered";
  [`skills-directory.test.ts`](packages/domain/src/plugins/skills-directory.test.ts): "search › sends only the given words, keeps audited GitHub skills, and leaves out what a scanner flags, few installs and unread audits";
  [`tooling.test.ts`](packages/domain/src/engine/tooling.test.ts): "steered › a steered Job's tools ask before every action, whatever was saved or remembered, and offer no always";
  [`steered-sessions.test.ts`](packages/domain/src/engine/steered-sessions.test.ts): "a steered Job's answer never reaches its session started unsteered: it ends, and the conversation resumes steered, the answer in its prompt",
  "a steered chat's message waits for the steered start too: the session started unsteered never gets it",
  "a steered Job whose runner doesn't take steered starts never gets the text: its session ends, and the step fails, told why";
  [`chat-follows-harness.test.ts`](packages/domain/src/engine/chat-follows-harness.test.ts): "a steered Stem chat never starts a session on a runner that can't start it steered: an older one fails it, told why";
  [`native-permissions.test.ts`](apps/runner/src/native-permissions.test.ts): "a steered start runs the strictest way, whatever it holds: default mode, denials only, nothing unasked, no native plugin";
  [`claude.test.ts`](apps/runner/src/claude.test.ts): "a steered session offers no allow-always and grants nothing for the session: Allow always is answered as Allow";
  [`session.test.ts`](apps/runner/src/codex/session.test.ts): "a steered session offers no allow-always: Allow always is taken as Allow, never acceptForSession, and nothing is offered to remember";
  [`session-parts.test.ts`](apps/runner/src/codex/session-parts.test.ts): "a steered start doesn't start on a Codex whose home holds its own command rules: an allow rule there skips every question".
- **A case keeps a copy of a Job's input for no longer than the Job's content, and a case run changes nothing outside itself**: it stops
  at its first change, an outside tool's action or a memory it would write, and a question it asks is routed to nobody.
  [`cases.test.ts`](packages/domain/src/jobs/cases.test.ts): "a poll item's Job is kept as a case: its input copied, its first line as title, until its Job's content would go";
  [`case-runs.test.ts`](packages/domain/src/jobs/case-runs.test.ts): "a run stops at its first change, kept as it was called: no row, nobody asked",
  "a run stops at an outside tool's action, which is never called, and at a memory it would write",
  "a run that asks a question stops, its text kept, routed to nobody".
- **Only a Job with a session of Dispand's waits, and only while its agent may.** A connected AI app's Stem is never offered `jobs_wait`; an agent
  whose "Can wait" switch is off isn't offered it and a call is refused, and only a manager sets the switch; an approved setup keeps it off.
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "a Job of Stem with a session of Dispand's may wait; a connected AI app, which has none, is never offered jobs_wait";
  [`waits-people.test.ts`](packages/domain/src/engine/waits-people.test.ts): "an agent whose switch a manager turned off isn't offered jobs_wait, and a call is refused; only a manager sets it";
  [`setup-propose.test.ts`](packages/domain/src/platform/setup-propose.test.ts): "an exported agent that can't wait is drafted, approved and made unable to wait".
- **Who ends a wait or moves its deadline is who may stop the Job, narrowed to its subscriber on a personal subscription (`mayContinueWait`).**
  Anyone else is told the Job isn't there. Stopping is unchanged, and ends the wait in the stop's transaction.
  [`waits-people.test.ts`](packages/domain/src/engine/waits-people.test.ts): "Go on now: whoever may stop the Job ends its wait at once; the agent is told a person had it go on, and the Audit names them",
  "someone's Job on their subscription: only they end its wait or move its deadline; a manager and another member are told it isn't there",
  "an automation's Job on the workspace key: its trigger's owner and a manager continue its wait, another member can't",
  "a private conversation's wait is its person's alone";
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "stopping a waiting Job ends its wait in the stop's transaction; nothing resumes".
- **What a wait watches is read again when it is checked, with the Job's access then.** A Job or a source it can no longer read leaves the wait
  unmet; a linked Job it may not read is counted, without its id; a table only managers open marks the run before its values are told; and a read
  of the person's other private conversations or private triggers is recorded in the same transaction, for the warning before sharing.
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "jobs_wait refuses alike a Job it may not read and one that doesn't exist, the cap, and a deadline out of range",
  "a linked Job its waiting Job may no longer read can't meet the wait: it settles unmet, told only as one not shown, without its id",
  "a wake that names a Job of another private conversation of its person records that read, in its transaction";
  [`source-waits.test.ts`](packages/domain/src/engine/source-waits.test.ts): "a table or row it may not read, or that isn't there, is refused alike; filters must fit; a table must record its changes",
  "access lost by the check leaves event and row waits unmet, told as a source gone is",
  "a manager's Job that waits on a table only managers open is marked before it is told its values; a member still can't read it",
  "a chat that waits on its person's private trigger keeps that it read it, for the warning before it is shared".
- **A wait on a trigger is for its own agent's Jobs, on items the scheduler would hand on.** Another agent's Job is refused as if the trigger
  were missing; only the Job the trigger started is told an item's content, any other Job or chat a notice without a word of it or its id; an
  item the scheduler wouldn't hand on meets nothing, and one that arrives while its trigger is held counts only once it is released.
  [`source-waits.test.ts`](packages/domain/src/engine/source-waits.test.ts): "an event wait on a trigger is only for its own agent's Jobs: another agent's is refused as one missing",
  "an event wait on a webhook trigger is met by an item the scheduler would hand on, stored after it; the trigger's own Job is told its content",
  "another Job or a chat of the trigger's agent may wait on it, woken with a notice only: never a word of the item, nor its id",
  "an item above the floor that the scheduler wouldn't hand on doesn't make the wait due",
  "an item that arrives while a person holds its trigger counts for no wait until they release it".
- **A wait filters a trigger's items only on the fields someone who may edit the trigger listed on it, none by default.** An agent's change of that list is a proposal whose card names the fields; the list is read at each check, only `is` and `is not` on a string, a number or a boolean match, and Audit rows hold only the count of fields, never a field or a value.
  [`source-waits.test.ts`](packages/domain/src/engine/source-waits.test.ts): "a wait on a trigger filters its items on the fields the trigger lists: one pull request's item meets it, another's doesn't; the notice and the Audit hold no value",
  "a listed field holding an object or an array meets no filter: guessing its JSON can't read the fields under it",
  "a field taken off the trigger's list ends a wait filtering on it as unmet, naming the field; an item whose content was removed never meets it",
  "an agent's change of the fields agents may filter on is a proposal: nothing changes until a person approves it".
- **A wake states Dispand's words apart from what people write.** Agents' names, trigger names, labels and values a person can edit are only
  inside a data block, never in Dispand's sentence.
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "a linked wait past its deadline times out: the agent is told the Jobs as they are";
  [`source-waits.test.ts`](packages/domain/src/engine/source-waits.test.ts): "every source wait's wake states its wait id and keeps every label and value a person can edit inside its data block".
- **A wake never reopens a transcript from before its conversation was shared.** A chat shared after its wake was handed, before its runner
  acknowledged the old session's end, starts a fresh session.
  [`waits-people.test.ts`](packages/domain/src/engine/waits-people.test.ts): "a chat shared after its wake was handed but before its runner acknowledged the old session's end starts fresh, never reopening the old transcript".
- **A wait's Audit rows hold ids and kinds**, with the person who acted as their actor: never what was waited for or told.
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "a time wait holds nothing until the tick meets it; then the step resumes its transcript, told why",
  "a replaced wait never settles, and a second settle of one changes nothing";
  [`waits-people.test.ts`](packages/domain/src/engine/waits-people.test.ts): "Change deadline: within now and 90 days of the wait's start; the tick honours the new time; the Audit holds ids only",
  "Go on now: whoever may stop the Job ends its wait at once; the agent is told a person had it go on, and the Audit names them".
- **An open wait doesn't travel, and a held workspace's waits don't settle.** A moved Job that waited arrives with its wait ended, its agent told
  it can't be met there; a held workspace makes no wait and settles none until it is released.
  [`moved.test.ts`](packages/domain/src/imports/moved.test.ts): "a Job that waited arrives with its wait ended: its agent is told it can't be met here, and goes on in a new session if its transcript stayed behind";
  [`waits.test.ts`](packages/domain/src/engine/waits.test.ts): "a held workspace makes no wait and settles none: its due wait settles once it is released".
- **Take again is for whoever may change the trigger, on a row whose Job they can open, and is recorded in the Audit.** A failed row is retried once (Take again and Run again exclude each other), a rerun of a managers-only Job stays managers-only, and a Job paused at a checkpoint before its step starts holds no place.
  [`take-again.test.ts`](packages/domain/src/triggers/take-again.test.ts): "Take again puts a failed row back on the list, waiting from now, recorded in Audit; a row not ended is refused",
  "a row whose Job is managers-only is taken again by a manager, and refused to a member as a row not ended is";
  [`take-next.test.ts`](packages/domain/src/engine/take-next.test.ts): "a failed Job's row is retried once: Take again refuses a Job run again, and Run again a row taken again",
  "a managers-only Job a list took, failed and run again by a manager, makes a managers' record again",
  "a Job paused at a checkpoint before it starts holds no place: the next row is taken meanwhile".
- **Proof counts only from Dispand's own checks; an agent's word never does.** What an agent reports is kept as its claim and never counted. A Job whose Done when names a command never succeeds without that check, unless its person or a manager accepts it without proof, which is shown with who did it, in the Audit, and never counted as checked.
  [`done-when.test.ts`](packages/domain/src/engine/done-when.test.ts): "an agent's reports are kept on its Job as claims, after none of its checks, never counted, at most MAX_CLAIMS, and never once it ended",
  "a Job whose trigger asks for a check is checked by its runner on the branch's pushed commit, then ends as the check says",
  "at the end of its tries, its person gives more, accepts without proof (never proof), or marks it failed".
- **A check command is a manager's: a member, a Job, an agent's proposal and a plugin never set one, an imported workspace never restores one, and a trial of a trigger runs none.**
  [`done-when.test.ts`](packages/domain/src/engine/done-when.test.ts): "a check command is a manager's, for an agent on a runner: never one a member or a Job sets",
  "a trial of a trigger runs no check: nobody started a Job to run the branch's code, and it fails as not run";
  [`proof.test.ts`](packages/domain/src/imports/proof.test.ts): "a trigger's check command is never restored: no manager here set it; a check that was only one is none".
- **A check runs apart from its Job, on a public commit, in a worker of its own.** The runner clones the branch's commit alone, anonymously, with git's hooks, credential helpers and configuration off, in a gVisor worker with no run folder, workspace secret or model key, the public internet only, and a bounded folder with no log kept. A plain install, a runner on runc and a stopping runner refuse checks; the time limit, the runner's stop and a revocation end the worker.
  [`check.test.ts`](apps/runner/src/check.test.ts): "a check runs on the branch's pushed commit, cloned alone, and says the commit, its exit code and the end of its output",
  "a check past its time limit is stopped, with what it wrote so far",
  "a runner takes a check only with a sandbox, at most a few at once; never rejects; a revocation stops it";
  [`tool-worker.test.ts`](apps/runner/src/sandbox/tool-worker.test.ts): "a check's worker keeps nothing on the host's disk: its folder a bounded tmpfs, no transcripts, no log".
- **Only the Job's person or a manager settles its check, the role read as they answer.** Past the Job's person, the Question goes to the agent's creator only if they manage the workspace, otherwise to the organization's owner.
  [`done-when.test.ts`](packages/domain/src/engine/done-when.test.ts): "only the Job's person or a manager decides its check: past its person, an agent's creator who doesn't manage gets no Question",
  "the check's Question follows a Job's other Questions: a person removed, it goes to whom they go now; a trigger deleted changes nothing".
- **A check its runner may still run keeps a workspace hold away, and a Job's runners run at most 10 checks, its agent's own included.** A check caught running by an export is imported as ended.
  [`done-when.test.ts`](packages/domain/src/engine/done-when.test.ts): "a Job whose runner may still run its check is at work for a hold, stopped or not; one its runner answered isn't",
  "a Job's runners run at most MAX_CHECK_RUNS checks: past them, no check_now, no correction, and its person accepts or fails it";
  [`proof.test.ts`](packages/domain/src/imports/proof.test.ts): "a check its export caught running is imported ended, as interrupted, with no result: no runner answers it here".

### [Tool servers, model providers and push services](docs/security/services.md)

- **An agent's tool reached by URL is called only after the owner approved that exact call**, or took the action off the asking ones,
  or a limit a person set on that action holds for those exact arguments (cloud sessions), and never when a "never when" limit holds.
  Only a person sets a limit, and one that can't be judged on a call asks.
  [`tools-mcp.test.ts`](packages/domain/src/platform/tools-mcp.test.ts): "refuses a call nobody approved, a denied one, and one whose arguments changed";
  [`limits.test.ts`](packages/domain/src/agents/limits.test.ts): "limits › the check is on the arguments that are sent, at the call: ones that passed before let no others through",
  "limits › 'never when' refuses a cloud call with no Question, on Ask, on Run and with an allow remembered for the run",
  "limits › a cloud call that doesn't fit a rule asks: missing, extra and wrongly typed arguments, and 'never when' with none to judge on Run",
  "limits › a value a rule keeps out is the same in capitals, spaced or wide: %j",
  "limits › on a CLI session, 'never when' refuses at the runner's prompt, asking nobody, and again at the server's call",
  "limits › on a CLI session, 'run when' isn't applied: its calls ask, and one nobody approved doesn't run" and
  "limits › only a person sets them: no tool, no Job and no proposal item carries one".
- **A tool server's confirmation request is answered yes only for the person who approved that exact call, and only a plain yes, once**; any other is declined and the call fails with Dispand's reason.
  [`confirmations.test.ts`](packages/domain/src/tools/confirmations.test.ts): "a person approved the call: Dispand answers ALLOW_ONCE alone, echoing the server's state, and the call goes through",
  "a call that ran without asking is declined: nothing is sent, and the reason is Dispand's, never the server's words",
  "an approved call whose form asks for more (%s) is declined", "a second confirmation after the first is declined: one approval answers one, and the first stays recorded";
  [`tools-mcp.test.ts`](packages/domain/src/platform/tools-mcp.test.ts): "a server's confirmation is given for a call the owner approved, and declined for one that runs unasked, each in its Audit row".
- **A person's private account on a tool is used only for their own, private work: never another person's, and never in place of it another account.** No call of a tool skips that choice: each says whose work it is.
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "%s uses its person's sign-in or none, at every site" (their conversations and what those consult; shared ones, a workflow, a page's code and someone else's work use none);
  [`own-work.test.ts`](packages/domain/src/runners/own-work.test.ts): "a consult is its person's own work when every Job up its chain is theirs, from their unshared conversation";
  [`call-sites.test.ts`](packages/domain/src/tools/call-sites.test.ts): "every call of an installed tool, and every choice of its sign-in, is listed with whose work it passes".
- **A trigger uses a private account only as its owner opened it, in their own name, and only while they own it; nobody else opens one, points a trigger at one or opens such a trigger to the workspace.**
  [`private-jobs.test.ts`](packages/domain/src/triggers/private-jobs.test.ts): "a trigger's use of a private account is only what its owner opened: not a colleague's press, a page's code, nor one nobody opened";
  [`private-use.test.ts`](packages/domain/src/triggers/private-use.test.ts): "nobody else points a trigger at a private account or opens one, and their edit of a workspace trigger changes neither its access nor its use",
  "changing a trigger's owner, or someone else its account, ends the use, until its owner opens it again".
- **That use is for the tools and the sign-ins it was opened for: an account connected later, or any on a tool the agent is given later, the first there included, is used by no trigger until its owner allows it, and no agent they removed comes back with it.**
  [`private-openings.test.ts`](packages/domain/src/triggers/private-openings.test.ts): "allowing a trigger covers the accounts of the tools it uses then, not those of a tool its agent is given later";
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "%s what a person allowed on their private account" (kept by a token refresh and by signing in again to the same confirmed account; ended by another account, one the server doesn't name, a disconnection, leaving and a new address);
  [`private-polls.test.ts`](packages/domain/src/triggers/private-polls.test.ts): "an agent its person removed stays removed across a disconnection and a new sign-in, its polls allowed again or not".
- **Every stored use of a private account is the account its person was shown, by its sign-in: one that took its place since isn't stored, a path that showed none stores none, whatever was stored before, and none is used once the agent has its tool no more.**
  [`private-grants.test.ts`](packages/domain/src/triggers/private-grants.test.ts): "every writer of what allows a person's private account is listed, with the paths that go through it",
  "the scan sees a new writer: any name of the table, a const's, an alias's or a helper's, columns named, spread or computed, or SQL".
- **An opening covers only the accounts its page named, or a proposal's card, whatever the agent has then, had before or is given since; a trigger's Job uses one only while the trigger's agent has its tool.**
  [`private-named.test.ts`](packages/domain/src/triggers/private-named.test.ts): "an opening that names no account is for none, from a page and from a card, whatever it was for before; a save that sets no access keeps it",
  "a consult from a workspace trigger whose agent lost the tool since its owner allowed it doesn't use their account; given back, it does".
- **A trigger taken over takes nothing of its last owner's account to the next.**
  [`private-named.test.ts`](packages/domain/src/triggers/private-named.test.ts): "taken over and made private in one save: what waits is refused, the walk is dropped, what is there already is a baseline, and no Job is its new owner's",
  "a trigger taken over during its Job's call with a private account: the Job doesn't get the result".
- **Opening a private trigger leaves nothing it took in while private: no reader finds any of it, and none starts a Job, whoever owns the trigger later and whatever its access becomes.**
  [`private-period.test.ts`](packages/domain/src/triggers/private-period.test.ts): "what a trigger took in while private is left for no procedure or tool to tell, and starts no Job, %s",
  "what a trigger already took while private is not taken for new once it is opened; what comes after is everyone's, whoever owns it next".
- **A poll of a private account only reads, whoever set it.**
  [`private-polls.test.ts`](packages/domain/src/triggers/private-polls.test.ts): "a poll of a private account only reads: an action not marked read-only is refused as anyone saves it, and called at no tick".
- **An agent in a trigger's Job uses its owner's private account only once that owner allowed that agent on it, asked once and beside the Job; nothing else of the agent is part of it.**
  [`private-asks.test.ts`](packages/domain/src/triggers/private-asks.test.ts): "a %s trigger's Job asks its owner once for the agent and the account, and goes on without the tool; the trigger fires on, and later Jobs use what they allow",
  "said no, no Job of a trigger asks again; in a chat the owner may still allow it".
- **A person's sealed sign-in opens only for its tool and that person.**
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "a person's sealed sign-in doesn't open from another person's row, nor from the tool's".
- **An agent asks a person once before it uses their private account, whatever its settings say; only they answer, see which agents they allowed, or remove one, and another account starts with none.** Removing an agent ends what was asked or approved before: only an answer to a new first-use question lets it back.
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "an agent's first call with a person's private account asks them, whatever its settings, with no always; approved, it asks no more",
  "a call someone else approved is refused, on the Job endpoint and in a cloud session",
  "a person lists the agents they allowed on their private account and removes one, which then asks again; nobody else can",
  "an agent removed after its call was approved is refused and asks again, at the %s";
  [`own-account-asks.test.ts`](apps/runner/src/own-account-asks.test.ts): "a live chat of an agent its person removed starts a new session at their next message, which asks".
- **A Job is told how a person's private account stands only in that person's own work.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "a Job reads how a person's account on a tool stands only in that person's own work; elsewhere, how the tool stands for the workspace".
- **A call whose sign-in ends or changes meanwhile fails; it never goes on without a token. Someone who may no longer open the workspace has no private account there from the next call on. What a server says of an action a private account doesn't have goes no further.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "a call with a %s account %s meanwhile fails, and nothing is sent without a token",
  "someone %s has no sign-in from the next call on",
  "an action the person's own account doesn't have says so, at every site, with none of the server's words".
- **A shared account is signed in to again only by who connected it, or a manager.**
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "a shared account is signed in again by who connected it or a manager, and by no other member".
- **A poll keeps nothing it read with a sign-in that ended or changed, and starts from the present at the next one.**
  [`poll-trigger.test.ts`](packages/domain/src/engine/poll-trigger.test.ts): "a poll whose tool's sign-in is %s while its call is under way records nothing, and drops its waiting items",
  "a new sign-in on a poll's tool starts it from the present: no page token, waiting item or older item of the last account's goes on".
- **A tool's headers never follow it to another origin or transport.** A change of path or query keeps them.
  [`procedures.test.ts`](packages/domain/src/tools/procedures.test.ts): "a tool's headers never follow it to another address: a new origin starts without them".
- **In production the server never calls its own addresses for a tool.**
  [`mcp.test.ts`](packages/domain/src/tools/mcp.test.ts): "the guarded fetch refuses Dispand's own addresses, by literal and by name".
- **An OAuth tool's tokens, client secret and code verifier never leave the server**, but the tokens and the secret in [a workspace export](#secrets-logs-and-telemetry), encrypted.
  [`oauth.test.ts`](packages/domain/src/tools/oauth.test.ts): "a redirect to another origin during the token exchange is refused: no code, verifier or secret reaches it",
  "what the server sends back is redacted of the tool's client secret and tokens".
- **Each OAuth client the install provides goes only to its vendor, for that vendor's catalog tools, and refreshes use the client that signed in.**
  [`provided-client.test.ts`](packages/domain/src/tools/provided-client.test.ts): "every vendor's client is offered to that vendor's entries alone, and each goes to an https issuer",
  "a Gmail server naming another authorization server never gets the install's client",
  "the binding: each Google entry at its own address, exactly, and nothing else",
  "a look-alike address, or a custom tool at Google's address, signs in without the install's client",
  "the install's client %s between sign-in and refresh: the tool asks to re-authorize, and no secret is sent".
- **The install's Microsoft client goes only to Microsoft's sign-in, for the catalog's Microsoft mail and calendar tools, and their tokens only to Graph.**
  [`microsoft-mail.test.ts`](packages/domain/src/tools/microsoft-mail.test.ts): "connecting with the install's client: Microsoft's fixed endpoints, its secret to the token endpoint alone, its tokens to Graph alone",
  "a look-alike address, or a custom tool at Graph's address, gets neither the install's client nor the in-process server",
  "Graph's own words never reach the agent, and a page token elsewhere gets no token",
  "drafts wait in the mailbox and run unasked; sending carries the whole message, keeps a copy in Sent, and asks by default".
  [`microsoft-calendar.test.ts`](packages/domain/src/tools/microsoft-calendar.test.ts): "the calendar is its own entry: its own sign-in asks for the calendar alone, and the mail's never asks for it",
  "a malformed event is refused before Graph is asked, and Graph's refusals in fixed words",
  "a look-alike address gets neither the install's client nor the in-process server".
- **A mail tool's password goes only to the servers its address names, over verified TLS.**
  [`imap.test.ts`](packages/domain/src/tools/mail/imap.test.ts): "refusals › Dispand's own addresses are refused, when any address of the name is one; the name is resolved once and the socket goes to the checked IP",
  "refusals › port 143 without STARTTLS is refused before the password is sent",
  "refusals › a certificate no trusted authority signed, or one for another name, is refused",
  "refusals › a refused sign-in says so, without the server's words",
  "refusals › a server announcing more than a message's budget in one answer is cut off before it is read",
  "refusals › a custom tool naming the reserved address, or another entry, gets no server",
  "sending › SMTP is refused like IMAP: no STARTTLS on 587 (the password never sent), a certificate for another name, Dispand's own addresses",
  "sending › an install's own way to the SMTP server carries bytes only: the checked IP and the real port go to it, and TLS, the certificate and STARTTLS stay Dispand's",
  "as a catalog tool › installed with an address and an app password; agents can't add one, and a custom address of its scheme is refused";
  [`address.test.ts`](packages/domain/src/tools/mail/address.test.ts): "%o is refused" (ports other than 993, 143, 465 and 587, and anything but a host name),
  "its settings are sealed to the whole address, both servers: any other mailbox address can't open them";
  [`mcp.test.ts`](packages/domain/src/tools/mcp.test.ts): "in-process servers › %s reaches no server",
  "in-process servers › a short reason of its own reaches the caller as is, and anything else only as unreachable".
- **A Web Push carries no content**: a sentence saying the item's kind (a question, a decision, a reached budget or limit per Job, a failed Job, never why it failed, a note, never its words) and,
  when there is one, the agent or workflow it is for, how many items it announces, the newest one's id, and, for the app icon's
  badge, how many items wait for its recipient in that workspace: a number, no words. A morning summary's says only
  "Your morning summary is ready.", with the opaque id of the workspace it opens: no figure, no age, no name.
  [`sender.test.ts`](packages/domain/src/push/sender.test.ts): "a new approval sends one payload of exactly the sentence, the count, the item's id and the number waiting, no question text",
  "a push's badge counts every item waiting in that workspace, those pushed before too, never one answered",
  "a Job of theirs that failed sends one push naming its agent, never its error, and the Inbox item's run",
  "a note pushes only once its person turned notes on: its agent's name, never its words, and once per device";
  [`summary.test.ts`](packages/domain/src/notifications/summary.test.ts): "the push is exactly the kind, the sentence and the workspace's opaque id, in the person's language",
  "a person removed from the workspace, a reader there, or who turned it off, gets nothing".
- **A notice e-mail carries no content either**: the push's sentence for the newest item, how many items wait, a link to the Inbox and to
  Your profile to turn it off, only to the person's verified address, at most one an hour per workspace, and only where the install gives a mail sender
  (`noticeEmail`; none on a self-hosted install). A morning summary's is its push's sentence with a link to its page and to Your profile,
  once a day in each workspace, beside those hourly ones.
  [`sender.test.ts`](packages/domain/src/push/sender.test.ts): "e-mail is off by default, can't be turned on unverified or where the install sends none, and the mail tells no content",
  "a note is mailed once its person turned notes on, by its agent's name, never its words, and once";
  [`summary.test.ts`](packages/domain/src/notifications/summary.test.ts): "by e-mail only where the install sends it, the person turned it on and their address is verified; it leaves the hourly limit alone".

- **A Job's git never holds the GitHub token, and fetches only the repositories it opened, as its access is now.** Its worker's supervisor adds only the Job's own token, on git's smart HTTP to Dispand's gateway alone; the gateway adds the tool's token toward GitHub, checks the Job's access again at every request, and never uses a person's private account.
  [`gateway.test.ts`](packages/domain/src/git/gateway.test.ts): "a Job clones a repository it opened through the gateway, with the tool's token, and nothing it didn't open",
  "a person's private account is never the gateway's: where a call would use one, the Job's fetch is refused and the host isn't asked";
  [`git-route.test.ts`](apps/runner/src/sandbox/git-route.test.ts): "only git's smart HTTP goes through, never a redirect, and nothing without a Job's token".
- **Nothing a Job pushes reaches the host without an approved `publish_branch`, and exactly what its card showed lands or nothing does.** A push is staged on the server; the card is read from the staged push, its flags from every new commit; publishing sends that pack with a lease on the tip it was staged from, never to the default branch, never a delete, and nothing once the token changed since staging. A staging's Audit row holds ids and counts, and the gateway's fetches make no span.
  [`gateway.test.ts`](packages/domain/src/git/gateway.test.ts): "a push is staged on the server, not sent to the host: one branch from its real tip, its summary kept for publish_branch";
  [`stage.test.ts`](packages/domain/src/git/stage.test.ts): "the flags read every new commit: a file added then removed, and a workflow renamed away, are on the card";
  [`telemetry-requests.test.ts`](apps/web/src/server/telemetry-requests.test.ts): "the Git gateway's fetches from a host make no span: their path names the repository".
- **A Job that opens a repository that isn't public is narrowed before a byte is served, for the rest of the Job.** Every worker of its session then connects only to ten fixed package registry names on port 443 and to Dispand, its browser only to the session's own app, and a runner that can't enforce it gets neither the repository nor the start. The narrowing limits where a session connects; it is no guarantee that nothing leaves, and it doesn't cover Jobs it consults, the workspace's connected tools or the model provider's own searches.
  [`gateway.test.ts`](packages/domain/src/git/gateway.test.ts): "a repository that isn't public narrows its Job before a byte is served, stays so for the Job, and isn't served if the runner can't",
  "a repository private since it was opened isn't served again until its Job is narrowed, which outlives the tool";
  [`egress.test.ts`](apps/runner/src/sandbox/egress.test.ts): "a narrowing allows any host until it narrows, then a listed name on 443 alone, never an address, and never widens",
  "a session's route looks a host up before its narrowing, and refuses it on the name after; its browser's route reaches its app alone".

### [Secrets, logs and telemetry](docs/security/secrets-and-telemetry.md)

- **Secrets entered in the app (API keys, tool headers) are sealed at rest** and never returned, but in a workspace export (next), encrypted.
  [`secrets.test.ts`](packages/domain/src/secrets.test.ts): "open with another aad throws SecretError";
  [harness `procedures.test.ts`](packages/domain/src/harnesses/procedures.test.ts): "no procedure returns the key";
  [tool `procedures.test.ts`](packages/domain/src/tools/procedures.test.ts): "header values never in outputs".
- **Secrets leave the server only in a workspace export that the organization's owner starts and confirms.** They go encrypted under the passphrase
  the owner chooses for the file. They never reach a browser in the clear, a runner, an agent, a log or telemetry. Everywhere else, tokens, client
  secrets and keys never leave the server.
  [`export.test.ts`](packages/domain/src/exports/export.test.ts): "an exported workspace opens with its passphrase alone, and holds its secrets nowhere in clear",
  "while an export is made, nothing plain reaches the disk, and nothing stays there once it ends, fails or is left".
- **Telemetry carries no secret and no content.**
  [`redact.test.ts`](packages/domain/src/telemetry/redact.test.ts): "a value equal to a secret the process opened is dropped, whatever its key";
  [`zzz-telemetry.spec.ts`](apps/web/e2e/zzz-telemetry.spec.ts) (end to end): "telemetry exported during the whole suite holds no secret and no content";
  [`file-text.test.ts`](packages/domain/src/data/file-text.test.ts): "a read is traced and counted by kind, state and size: no name, no text there, in the logs or in the Audit".
- **No error is printed with its words**: a failed query's message, cause and stack hold its parameters (session
  tokens, e-mail addresses, password hashes). Better Auth, a server function or a route that throws is logged through
  `logError`, which keeps only the error's class names, Postgres code and constraint name, each
  only when it has their shape.
  [`auth-logs.test.ts`](packages/domain/src/auth-logs.test.ts): "a failed session or sign-in query prints no token, e-mail or password hash";
  [`entry-errors.test.ts`](apps/web/src/server/entry-errors.test.ts): "an error a route throws is answered 500 and logged without its message, cause or stack";
  [`safe.test.ts`](apps/web/src/server/safe.test.ts): "unexpected errors are logged without their words and replaced by a generic one".
- **The server's secrets come from its environment**, never from git, logs or client bundles.
  No test enforces this.

### [The server and a runner](docs/security/runner.md)

- **Runners authenticate with a revocable token**, never a session; a revoked runner ends its sessions.
  [`pairing.test.ts`](packages/domain/src/runners/pairing.test.ts): "a machine's request waits for a manager, then its secret alone collects the token, once";
  [`pairing.test.ts`](packages/domain/src/runners/pairing.test.ts): "approval needs a manager of the workspace, checked again as it writes";
  [`hub.test.ts`](packages/domain/src/runners/hub.test.ts): "revoked runner token is refused at upgrade";
  [`connection.test.ts`](apps/runner/src/connection.test.ts): "a runner revoked in Dispand is told so when its connection closes, and at each reconnect refused after it";
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "a revoked runner ends every live session and stops its CLI instead of keeping it for a reconnect; a lost connection keeps it".
- **The runner does not trust the server blindly**: its own config decides where sessions run, and on the bare install whether they may bypass permissions.
  The container runner allows bypass mode without that opt-in: each session runs in a worker container, which is the sandbox,
  so bypass widens nothing past it; a manager still decides which harness runs in bypass mode.
  [`workdir.test.ts`](apps/runner/src/workdir.test.ts): "a per-run dir under a runs symlink out of the root is refused before anything is created";
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "bypass refused on a bare runner without allowBypass, allowed in the container without it";
  [`levels.test.ts`](packages/domain/src/rpc/levels.test.ts): "levels › a member reads the workspace's harnesses, whoever made them, and can't create, change or delete one or set its limit".
- **Commands the runner starts for a session's tools come only from its own config.**
  [`mcp.test.ts`](apps/runner/src/mcp.test.ts): "an unknown runner tool is refused". For a plugin's server, see Plugins and skills below.
- **A runner removes only its own unused run folders, and only once its machine's config turns it on** (`keepRunsDays`, never set by
  the server or a pairing): a folder goes when no session uses it and its last use, known for sure, is past the period; a link goes,
  never what it points to; anything in `runs/` that isn't a run's folder stays.
  [`cleanup.test.ts`](apps/runner/src/cleanup.test.ts): "no folder goes while live, within the period of a use, or after a refused start, whatever the order of events",
  "a link in runs/ is removed once unused, never what it points to; a link inside a run folder likewise" and
  "a file in runs/, a name that is no run key, and a record naming a path are left alone".
- **A runner's disk report is numbers only** (`runner.disk`): free and total bytes, its run folders' sum and its cleanup setting,
  never a path, a folder's name or a run key; it decides nothing on the server.
  [`disk.test.ts`](packages/runner-protocol/src/disk.test.ts): "only whole numbers from 0, and no more free than there is, pass; anything else named never comes through".

- **A stopping runner starts no new session or turn, and lets its turns end first.** At its deadline a turn is held only once its calls in flight have finished; one still calling past the grace is aborted, its calls' outcome unknown.
  [`drain.test.ts`](apps/runner/src/drain.test.ts): "a drain with nothing running refuses starts and ends at once, saying none is left",
  "at its deadline a turn is held only once its calls in flight have finished, and ends once cut",
  "a turn still calling past the hold's grace is held and aborted, its calls' outcome unknown".

### [Plugins and skills](docs/security/plugins.md)

- **A runner runs a plugin's stdio server only when its own record matches.**
  [`plugin-servers.test.ts`](apps/runner/src/plugin-servers.test.ts): "a plugin reference the record doesn't hold is refused before anything is fetched; files under another name are refused".
  On the bare install, Dispand installs a native plugin only where the runner's own config opted in. In the container runner, it runs instead on its agent's grant:
  [`native-plugins.test.ts`](packages/domain/src/agents/native-plugins.test.ts): "a member, a Job, another workspace's or a generated plugin can't be granted; nothing is saved".
- **With plugin scans, every write checks the scan of the content it stores; without them, nothing changes.**
  [`scans.test.ts`](packages/domain/src/plugins/scans.test.ts): "an install stores the digest of its own read, and needs that read's scan as shown",
  "updates check the scan of the read they store, a silent one included; a native approval needs a finished scan",
  "a Job's write never carries unscanned, and passes only with a finished scan that isn't malware",
  "without plugin scans, previews show no scan and every write goes on as before".
- **A plugin is read only at the commit its listing says, or at the latest scanned version offered now; an update never goes back.**
  [`scanned-version.test.ts`](packages/domain/src/plugins/scanned-version.test.ts): "without plugin scans, no version is offered and no commit can be asked for",
  "install at a scanned commit stores that commit and checks its digest",
  "a commit that reads as another digest under today's listing is unscanned",
  "an update offers only a later descendant of the installed commit, and checks it again when it applies".
- **An update by itself acts as the manager who turned it on, and moves only what needs no decision: under a scan no worse than the installed one's, or, without plugin scans, never code that runs on runners.**
  [`auto-update.test.ts`](packages/domain/src/plugins/auto-update.test.ts): "without plugin scans it follows the listed commit: skill text moves, runner code, rights and instructions wait",
  "quietUpdate waits when an agent's or a trigger's instructions change, on a new definition, and on a worse scan",
  "a newer scan is worse with more findings of a kind and severity, a file not read, or a file not scanned whose bytes are new",
  "quietUpdate turns auto-update off when its manager left; setAutoUpdate needs a person, a finished scan and versions".
- **With plugin scans, a native revision pinned from a read found malicious reaches no new session, read at each start; without them, every revision is delivered.**
  [`native-withheld.test.ts`](packages/domain/src/plugins/native-withheld.test.ts): "a native revision whose read is malicious isn't delivered to a new session; its skills still are; a cleared scan delivers it again",
  "without plugin scans every native revision is delivered".
  Out of scope: a pin made before the read's digest was kept that isn't at the installed commit carries none and isn't
  withheld until its next pin (every pin since carries it); a pin that moves between a start's read and its check fails that
  start at the runner's fetch, which serves only the current revision.
- **Text from a plugin, a marketplace, a skill, a tool server or a provider holds the event loop a bounded time.**
  Frontmatters are parsed within a size per file and per read; placeholders, changelog headings, event streams and
  provider errors are read in linear time.
  [`parse-time.test.ts`](packages/domain/src/parse-time.test.ts): "%s holds the event loop a bounded time";
  [`native-plugins.test.ts`](apps/runner/src/sandbox/native-plugins.test.ts): "frontmatters are read in a bounded time: each past 8 KiB, and all past 128 KiB, are dropped unread".
- **Skill files never name a path outside their skill.**
  [`package.test.ts`](packages/domain/src/skills/package.test.ts): "refuses unsafe paths";
  [`skills.test.ts`](apps/runner/src/skills.test.ts): "an unsafe path is refused before anything is written".
- **An agent made from a plugin's template is locked, not overridden: only the plugin's own update writes its instructions and the skills the plugin brings.** Its owner writes additional instructions, read after them; unlinking joins the two into the agent's own and ends the link for good.
  [`procedures.test.ts`](packages/domain/src/plugins/procedures.test.ts): "an agent made from a template keeps its plugin's instructions; everything else is its owner's",
  "unlinked, an agent's instructions are one text of its owner's, and its plugin's update no longer reaches it".
- **A plugin's tool gets a Job file only as a read-only copy in an inbox of its own, and gives one back only from an outbox of its own.** Only a whole file reference among its arguments becomes a file, and the copy goes once the call is answered; only a regular file directly in the outbox is read.
  [`file-args.test.ts`](apps/runner/src/file-args.test.ts): "a plugin's call gets a read-only copy of the Job file in a folder of its own, removed once it is answered";
  [`out-files.test.ts`](apps/runner/src/out-files.test.ts): "only a regular file directly in the outbox is read, claimed first: not a link, not one in a folder, not one elsewhere";
  [`plugins.test.ts`](apps/runner/src/sandbox/plugins.test.ts): "a plugin's worker mounts its files and an inbox of its own, read-only, writes to an outbox of its own, and its removal takes both".
- **Skill files reach a session readable, never editable, and only that session's.** In the container image:
  [`skills.test.ts`](apps/runner/test/sandbox/skills.test.ts): "the packages are read-only in the worker and gone after the session",
  "a conversation can't see another conversation's packages", "a package's hook or settings file doesn't load in a %s session".
- **An exported setup is a draft and holds nothing private**: only a manager exports (`plugins.exportSetup`), and only a download
  writes an Audit row, of counts. The file carries no credential, key, row, memory, person, id, budget or webhook secret; what it
  can't carry is listed by name as staying behind, and a row named by its id never goes out (its trigger arrives off). Of a tool
  added by URL it holds only the address's origin. Text that looks like a key is flagged in the preview, which shows every text that goes out.
  [`setup-export.test.ts`](packages/domain/src/plugins/setup-export.test.ts): "nothing private goes out: what a draft doesn't carry is left behind by name",
  "every field of what is exported goes into the draft or is listed as left behind: a new one is decided here",
  "a tool by URL goes out with its address's origin only, whatever the rest holds; an unticked one stays behind",
  "a row named by its id never goes out: its condition stays behind and its trigger arrives off, and a workflow stays whole" and
  "only a manager exports, which writes one Audit row of counts and changes nothing else".

### [Sessions on the runner's machine](docs/security/sessions.md)

- **File tools read and write only inside the session folder** (reads also in the CLI's plugin code and skills).
  [`boundary.test.ts`](apps/runner/src/boundary.test.ts): "file tools read only inside the session folder, and the CLI's plugin code and skills/", "edits outside the working directory are denied".
  A Codex session reads more widely (see the model).
- **A shell command asks first**, unless something lets it through: bypass permissions (which the runner's own config
  must allow), a saved allow rule, or, on Codex, an earlier "always allow" in the same session or a `cat` of the
  session's own skill files (Codex keeps no list of read-only commands).
  [`claude.test.ts`](apps/runner/src/claude.test.ts): "in %s mode, every shell command asks the owner, even one the CLI would auto-approve",
  "saved native rules pass the boundary first and never become SDK wildcard settings";
  [`session.test.ts`](apps/runner/src/codex/session.test.ts): "command approval asks and maps allow-always to acceptForSession; an execpolicy amendment is never sent",
  "a cat of the session's own skill files is accepted; any other command, shell, path or session asks".
- **Dispand's own connector stays out of every session**: its plugin by name, a server named `dispand-connector`, a
  configured server at the runner's own Dispand's `/mcp` or `/mcp/chatgpt`, a Codex plugin's server at its origin.
  [`claude-parts.test.ts`](apps/runner/src/claude-parts.test.ts): "Dispand's connector is denied by name, by its own addresses and as the user's plugins bring it, and its plugin is off by name";
  [`claude.test.ts`](apps/runner/src/claude.test.ts): "Dispand's connector loaded anyway (%s) stops the session at init; other servers run";
  [`session.test.ts`](apps/runner/src/codex/session.test.ts): "the thread turns them off, and the other servers and plugins still load",
  "one still loaded (%s) stops the session before any turn, named";
  [`mcp.test.ts`](apps/runner/src/mcp.test.ts): "isConnectorUrl: its own /mcp and /mcp/chatgpt, whatever the host's case, an explicit default port, a trailing slash or a query".
- **The runner's container image runs each session's CLI in a worker of its own.**
  [`contract.test.ts`](apps/runner/test/sandbox/contract.test.ts): "non-root, read-only image, no capability, no network, only its own storage and its own variables";
  [`limits.test.ts`](apps/runner/src/sandbox/limits.test.ts): "every worker has memory, CPU, process and tmpfs limits, the defaults unless the runner's config sets them";
  [`launch-sites.test.ts`](apps/runner/src/sandbox/launch-sites.test.ts): "every process the runner starts is classified, and each worker site passes a worker's launch";
  [`claude-code.test.ts`](apps/runner/src/claude-code.test.ts): "a package that doesn't match the lockfile's integrity hash is never installed".
- **A worker's only route is its supervisor.**
  [`egress.test.ts`](apps/runner/test/sandbox/egress.test.ts): "reaches no metadata, host, supervisor or other worker address, by any form or name; a public host, and the model forwarder".
- **Every charged call a worker sends on the runner's model key is counted, and none goes out once a limit holds its session.**
  [`egress.test.ts`](apps/runner/src/sandbox/egress.test.ts): "each charged call through the forwarder is reported by its provider's counts, and none goes out once held".
- **A runner tool with its own image (`sandbox.image`) runs only in a worker of its own under gVisor, on the public internet only, plus, in a session, its own session's worker at `localhost`.**
  It holds an empty scratch folder in memory and nothing of the runner's, reaches port 443 only, gets no model route and no polls, and is refused under runc and on the bare install. In a session, `http://localhost:<port>` and `http://127.0.0.1:<port>` reach that port of the session's own worker and nothing else, only for the agent's own navigation and the app's own requests (Chromium's fetch metadata, a WebSocket's Origin); a listing's worker has no such route.
  [`browser.test.ts`](apps/runner/test/sandbox/browser.test.ts): "holds no runner file or login, no Docker socket and no capability; a screenshot's path can't reach the runner's config",
  "reaches no local network, by address or by a name resolving to one, nor plain http; the public internet only", "a page can't use the supervisor's model forwarder",
  "sees no other session, and each worker is gone once its session ends", "a runner tool with its own image is refused under runc",
  "opens its own session's app at localhost, from the agent's navigation and the app itself, never from a public page nor another session's";
  [`own-app.test.ts`](apps/runner/src/sandbox/own-app.test.ts): "a request from another site, or saying nothing of where it comes from, never reaches the app", "a WebSocket reaches the app only from the app's own origin";
  [`egress.test.ts`](apps/runner/src/sandbox/egress.test.ts): "a public-only list refuses every private and special-purpose range, in every form, and still lets public addresses through",
  "a CONNECT to a name resolving to a private address, or to a port but https's, is refused on a public-only route, not on another",
  "a session's tool route opens `localhost` to its session's worker alone, and hands Playwright the proxy; another route refuses it";
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "a runner tool with its own image ends the start on a runner without gVisor, before the CLI starts or any folder is made".
- **Watching an agent's Browser live follows the right to open its run, not the agent's permission on Browser; a Job's own credentials can't watch.** That is its starter, a manager, or a colleague it is shared with, for sessions begun after the sharing; frames and their origin are never stored, logged or sent to telemetry.
  [`browser.test.ts`](packages/domain/src/workflows/browser.test.ts): "only someone who may open the run watches it, never a Job; one who loses access sees no frame past the next check",
  "a colleague watches a shared conversation's browser only once its session began after the sharing";
  [`browser-watch.test.ts`](apps/runner/src/browser-watch.test.ts): "a page's origin is shown, never its path, and nothing for a page with none";
  [`browser-no-trace.test.ts`](packages/domain/src/workflows/browser-no-trace.test.ts): "a watched Browser's frames are stored nowhere, logged nowhere and in no telemetry".
- **A cloud model call that is stopped or cut is counted at least as what it streamed back, and never below its provider's counts.**
  [`runner.test.ts`](packages/domain/src/cloud/runner.test.ts): "a call cut mid-answer counts what it streamed when the provider's counts say less, and never less than they say";
  [`clients.test.ts`](packages/domain/src/cloud/clients.test.ts): "the %s client sizes every streamed delta, its tool arguments too, for a call cut before its counts".
- **A personal subscription is spent only on its subscriber's own work, and never enters a worker.** Their own work: a Job
  or chat they start by hand or from a page they have open, a workflow run they start themselves or from a page, the Jobs and runs of a trigger they own
  (a schedule, a table change, a poll item or a webhook, whoever or whatever sets it off) unless it is kept on the workspace's model key, a workflow run
  one of these Jobs starts, and a consult whose every Job up its chain is theirs; read again at each use. Others may edit the trigger, its agent or its
  workflow without telling them, and it stays theirs; only the person themselves takes a trigger over or takes it off the workspace key (an agent only
  proposes it, applied when that person approves it), and anyone who may edit it may put it on the key.
  [`personal-placement.test.ts`](packages/domain/src/engine/personal-placement.test.ts): "a schedule's run from no schedule of hers, a run with a missing actor and a run whose actor lost access never get a grant";
  "each origin is placed by whose work it is and who started it";
  "a consult's grant is denied at the next request once its chain is no longer all hers";
  "whoever edits her schedule, its agent or its workflow's steps, it stays hers and on her subscription";
  "anyone who edits it may keep her schedule on the workspace key; only she takes it off, or someone takes it over";
  "a Job sets whose a schedule is, or its key, only as the person themselves approved it; a revoked enrollment still ends it";
  [`proposals.test.ts`](packages/domain/src/platform/proposals.test.ts): "Runs on in a proposal: its owner approves their own subscription; someone else's approval can't set it, nor an agent alone";
  [`rerun.test.ts`](packages/domain/src/jobs/rerun.test.ts): "a manager runs a member's failed Job again as theirs, on the workspace's credential; another member may not";
  [`supervisor.test.ts`](apps/runner/src/subscriptions/supervisor.test.ts): "the subscription logins are never among a worker's mounts".
- **A session on a person's own subscription runs its CLI in a worker that reaches only its model's relay.** With the runner's `personalInternet` (off unless set), the CLI's commands, hooks and stdio MCP servers run in a second worker of the same image, with the workspace sessions' route and refusals, on a network of its own; it holds none of the first worker's sign-in, grant, relay route or paths, and ends with the session. A plugin's language servers and monitors don't run in such a session.
  [`command-worker.test.ts`](apps/runner/src/sandbox/command-worker.test.ts): "with personalInternet, a personal worker gets a command worker, removed with it; one whose docker run fails fails the worker's start",
  "a command worker's only storage is the run folder and the read-only folders it is given: no transcripts, no Claude Code, no model route";
  [`native-plugins.test.ts`](apps/runner/src/sandbox/native-plugins.test.ts): "a plugin's view holds only what the review screen shows, and the screen shows each launch the view keeps".
- **A personal step whose enrollment ended moves only to its own subscriber's new enrollment of the same CLI on the same runner**,
  never to another person's, another runner's or the workspace's credential: by itself after a new sign-in, and only on that
  person's Continue after they stopped using it.
  [`personal-placement.test.ts`](packages/domain/src/engine/personal-placement.test.ts): "a paused personal chat never moves to another person's enrollment, another runner's, nor the workspace's credential",
  "after she stops using her subscription, enrolling again moves nothing until she continues it herself".
- **An agent's model tags only filter the workspace's own harnesses, and a step's choice is made once.** A "Match tags"
  rule picks among the workspace's harnesses that pass what a Fixed choice passes; a subscription is used only for its
  requester's own work (as above), a subscription-only rule never runs on a key, a metered choice never moves onto a
  subscription, and the choice pinned on the step holds for the Job whatever the rule becomes.
  [`resolve.test.ts`](packages/domain/src/models/resolve.test.ts): "a subscription-only rule waits for its busy subscription, never takes the key, and matches nothing for someone not enrolled";
  "a step keeps its choice once made: a Job holds the rule it started with, and a new rule fails only new Jobs".
- **A personal subscription's plan limits are kept only for its active enrollment, and never mix with the machine's.**
  [`hub.test.ts`](packages/domain/src/runners/hub.test.ts): "a personal subscription's plan limits are kept for its active enrollment alone, apart from the runner's, and go with it";
  [`sessions-grants.test.ts`](apps/runner/src/sessions-grants.test.ts): "a personal session's plan limits go out under its enrollment, sparse per enrollment, never with the machine's login's".
- **A person's own plan limits and calls are read by them alone; others' subscription use is named only to a manager.**
  [`usage.test.ts`](packages/domain/src/spending/usage.test.ts): "my usage: my enrollments with their windows, a replaced one by its calls, and nobody else's, a manager's included";
  "subscription shares: a manager reads everyone by name, a member only themselves with the rest unnamed";
  "workspace usage: by day, harness, model and credential, its parts adding up, and no person in it";
  "every read is refused to someone outside the workspace".
- **A person's limit on their own subscription is written and read by them alone, one per CLI, and never applies to anyone else.**
  It holds on every enrollment of theirs for that CLI, whichever the runner, the sign-in or the account.
  Anyone else, a manager included, gets the error of an enrollment that doesn't exist; an agent only proposes one, set as the Job's
  own person once they approved it, in a conversation private to them, their enrollment and its privacy read in the write (a manager's approval sets nothing); and its Audit rows are its person's alone.
  [`plan-holds.test.ts`](packages/domain/src/spending/plan-holds.test.ts): "a limit is refused with one same error to anyone but the live enrollment's subscriber, and changes nothing";
  "a limit's Audit row is its person's alone to read: no other manager, and no Job of theirs";
  "two accounts of one person share the limit, never their windows, and another person's limit never applies";
  "a limit set before a new sign-in still holds after it, for that CLI alone";
  [`usage.test.ts`](packages/domain/src/spending/usage.test.ts): "my usage: an account's windows are the latest of its runners' reports, with my limits on them, and mine alone";
  [`plan-limit.test.ts`](packages/domain/src/platform/plan-limit.test.ts): "plan limit › anyone else's approval sets nothing, a manager with a subscription of their own included";
  "plan limit › the subscriber's enrollment is read as it is applied: ended or without access since, it sets nothing";
  "plan limit › proposed anywhere but in a chat private to the subscriber, or what it consults, it is refused and names no window";
  "plan limit › shared between its approval and its apply, the chat's proposal sets nothing and names no window";
  "plan limit › a window none of the person's accounts reported is refused with the names of those they did; removing one goes through";
  "plan limit › nothing the agent gets holds a figure of the person's windows".
- **That limit only makes a new turn wait: it never cuts one, never fails or drops work, and never moves it to another credential.**
  It is asked before each turn Dispand starts on the subscription, never at a model request of one under way. A Match tags rule
  that allows the workspace's keys chooses one before its step has a credential, and waits on it while it is only busy or held
  by a budget; a subscription-only rule waits.
  Whoever may open the Job reads which window it waits for and until when, never how much is used nor the share. A Job or chat paused at its person's own plan limit (`job.paused`, reason planLimit) is in that person's own Audit alone; one held at a runner's login is the workspace's.
  [`plan-limit.test.ts`](packages/domain/src/engine/plan-limit.test.ts): "a turn under way is never cut when a report crosses the line: its requests, its questions and its end go; the next message waits";
  "a schedule's Job waits at its start while a window is past its owner's share, says so, and goes on at the reset";
  "a session lost mid-turn resumes in a new turn: it waits, whatever is left of its grant";
  "work on the workspace's credentials never waits for a person's plan limit";
  "a chat waits, its person continues past the limit, its next turns go until the reset it waited for, then it holds again";
  [`runner-plan-limit.test.ts`](packages/domain/src/engine/runner-plan-limit.test.ts): "a schedule's Job on the runner's login waits at its start while a window is past the manager's share, and goes on at the reset";
  [`resolve.test.ts`](packages/domain/src/models/resolve.test.ts): "a subscription at its person's own limit is passed over for the key, and a subscription-only rule waits for it, never on a key";
  "a rule that allows keys queues on a busy key rather than wait for a subscription at its person's own limit";
  "a step held on its subscription's limit and on the key's budget takes the key as soon as the budget is raised".
- **A limit on a runner's own login is written only by a manager, or as an agent's item a person who manages the workspace approved,
  and holds only work nobody waits for.** Their role is read in the transaction that writes; every member reads it. It never holds a
  chat, a Job started by hand or what they consult, a turn under way, or a step on a model key.
  [`runner-plan-limit.test.ts`](packages/domain/src/engine/runner-plan-limit.test.ts): "only a manager sets a runner's limit, on a runner of their workspace, never a Job; every member reads it, and its Audit rows are the workspace's";
  "a chat, a Job started by hand and what they consult are never held; a scheduled Job's consult is";
  "a turn under way on the runner's login is never cut: only its lost session's resume, a new turn, waits";
  "a runner's model key serves its CLI, so its login's limit holds nothing there";
  [`spending-proposals.test.ts`](packages/domain/src/platform/spending-proposals.test.ts): "spending proposals › a runner's plan limit applies as its approver's change, and a member's approval sets nothing".
- **Only a run's person continues it past their plan limit, and only a run they started by hand.** Never a manager, another member or a
  Job; it lasts until the latest reset waited for there, and covers that run and what it consults. A consult held under a run that
  isn't held itself is continued on that run, never on the consult.
  [`plan-limit.test.ts`](packages/domain/src/engine/plan-limit.test.ts): "only the run's person continues past the limit, on a run they started by hand, while it is held for it";
  "a chat waits, its person continues past the limit, its next turns go until the reset it waited for, then it holds again";
  "a consult held under a chat mid-turn shows on the chat, and goes on once its person continues there, whoever else asks";
  "a consult under a chat that continued goes, one under a Job that didn't waits, and one under her schedule's Job waits too".
- **A call is attributed to whoever paid for it when it is recorded, never later.** A personal call keeps the subscriber
  and enrollment its step was placed on; an older one, or a deleted person's, stays unknown; nothing is read from today's logins.
  [`cli.test.ts`](packages/domain/src/spending/cli.test.ts): "an enrollment replaced halfway keeps its calls: a report that comes late still names the one that served it";
  [`spending-attribution-migration.test.ts`](packages/domain/src/db/spending-attribution-migration.test.ts): "an older call keeps what was recorded: its amount as its value, a personal one's person unknown, its provider from its step's harness while it exists".
- **A session's tool calls reach Dispand without the tokens Dispand gave the session.** A call's arguments are
  conversation content; the runner masks its session's tokens (its Job's, its grant's relay's) and its own in them
  before the event leaves the machine, and refuses a call whose approval would show one, asking nobody.
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "the Job token Dispand gave a session never leaves the runner: masked in a call's row, its approval refused unasked",
  "a session's tokens are masked in a call's arguments, a permission question showing one is refused, and nothing else changes".

## Supported versions

Only `main`.
