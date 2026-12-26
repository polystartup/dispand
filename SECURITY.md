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
- a member of a workspace, a manager and the organization's owner, each trying to go past their role;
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
- **A connector token is the only way into the workspace tools**: bound to one person, workspace and client, its
  grant and the person's role read live on every request, usable only once its code is exchanged, and ended for good
  through one path that writes its Audit row; tokens are stored hashed and never logged or traced.
  [`connector/grants.test.ts`](packages/domain/src/connector/grants.test.ts): "a removed person's token stops at once, and their grant ends as access lost, with its row",
  "a revoked grant's token stops at once; the end path runs once, and leaves the person's other grant of the client alive",
  "a grant whose refresh tokens died behind Dispand's back is refused and ended; one mid-rotation is not",
  "a pending grant, never exchanged, has no token that reaches it; a token of another grant or client never does",
  "every end of a grant goes through the one end path: its callers are listed here" and
  "tokens never reach spans, logs or metrics; the counters carry the known label and the reason only".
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
  its own Job; any other is answered as one that does not exist, and each model call reads the right again.
  Losing the table stops new copies only: a CLI run keeps reading the copy it already holds in its session's run folder.
  [`files-read.test.ts`](packages/domain/src/platform/files-read.test.ts): "a file of a table outside the agent's, of another Job, held for a chat, or no file at all: the same words",
  "without Work on data, a table's file is refused as if it weren't there",
  "the right is read at every model call: once the agent loses the table, the file is no longer sent" and
  "Stem has no files_read, so neither has a connected AI app";
  [`files-read-cli.test.ts`](packages/domain/src/platform/files-read-cli.test.ts): "a file outside the Job's reach is refused before any runner is asked" and
  "the runner's fetch as a session serves only a file that session's Job may read now",
  "Stem's session, which has no files_read, fetches no file, whatever its tables".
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
- **The setup code resets a password.** `auth.resetPassword` sets a new
  password for an account only with the setup code, counted with setup's wrong codes, ends that account's sessions and
  writes an Audit row in each workspace it can open; it answers the same whether or not the address has an account, and is
  refused where the server doesn't make its own accounts (`setup: false`).
  [`auth.test.ts`](packages/domain/src/auth.test.ts): "the setup code resets a password: the new one signs in, the old one doesn't, the sessions end, and each workspace gets an Audit row",
  "a reset gives the same answer whether or not an account uses the address, and hashes either way",
  "a wrong setup code resets nothing and counts with setup's wrong codes; with setup turned off, a reset is refused".
- **The app is reachable only through the reverse proxy.** No test enforces this: it is how the
  install is deployed (`docs/user/self-hosting/reverse-proxy.md`). That setup counts its caller by `X-Real-IP` alone is tested in
  [`rpc.test.ts`](apps/web/src/server/rpc.test.ts): "wrong setup codes are counted by X-Real-IP, whatever X-Forwarded-For says".

### [People and workspaces](docs/security/workspaces.md)

- **A private trigger, and its Jobs, are its owner's alone.** A manager knows that it exists, whose it is and what it costs, and may delete it; nobody else is told of it, and once its owner left it starts nothing.
  [`private.test.ts`](packages/domain/src/triggers/private.test.ts): "someone's private trigger is there for them alone: no one else sees, reads, runs, edits or takes it through any procedure",
  "a manager is told that a private trigger is there, whose and on which agent, and may delete it; a member neither",
  "a Job reads its person's private triggers only in their own unshared conversation, and changes one only as they approve";
  [`private-job-readers.test.ts`](packages/domain/src/triggers/private-job-readers.test.ts): "private trigger's Jobs › no list, count, search or read tells anyone else of one, and its owner finds them under the trigger, not among their chats",
  "private trigger's Jobs › they start no trigger on other agents' Jobs",
  "private trigger's Jobs › a page's versions say only that one may start, and a plugin's removal that there is one, to who manages the workspace alone",
  "private trigger's Jobs › what a deleted private trigger cost is in the rest of its agent's work, but for whose it was";
  [`private-writes.test.ts`](packages/domain/src/triggers/private-writes.test.ts): "nobody but its owner changes a private trigger, its poll's query included, by any path that writes one",
  "a plugin's Approval forgets an item about a trigger as its owner makes it private, and closes once none is left",
  "a chat that read its person's private triggers says so to them before they share it, and one that read none doesn't",
  "a Job limited to other tables that proposes a change of someone's private trigger gets the answer an unknown id gets";
  [`update-procedures.test.ts`](packages/domain/src/plugins/update-procedures.test.ts): "a private trigger stays as its owner has it when a new version drops or changes it, and the update's screen says nothing of it";
  [`private-left.test.ts`](packages/domain/src/triggers/private-left.test.ts): "a private trigger stops as its owner leaves the workspace, whatever fires it, and stays; back, it goes on".
- **A private agent, its triggers and its Jobs, are its owner's alone.** A manager knows that it exists, whose it is, what it costs and its limits, and may set those and delete it; nobody else is told of it, and once its owner left it runs nothing.
  It is private from the moment it is made: no agent of the workspace becomes private, so nobody else has work under way on it, a trigger on it or a change of it to come. It serves only its owner's own private work.
  It follows the workspace's shared skills and its harness, whose changes are neither refused nor told to anyone for it; a tool a skill's change adds reaches its owner's private accounts only once they allow it.
  Its owner alone opens it: what the workspace then reads is the agent, never what its private period left elsewhere, and no private account is granted.
  [`private.test.ts`](packages/domain/src/agents/private.test.ts): "private agent › every procedure and tool is listed: called below, or with why it neither reads nor uses an agent",
  "private agent › no procedure or tool gives a colleague, a manager or a Job of theirs anything of it, nor does any change or use it",
  "private agent › who manages the workspace is told that it is there, whose, and what it costs, and may delete it; a member neither",
  "private agent › any access but these two is open to nobody";
  [`private-agent.test.ts`](packages/domain/src/spending/private-agent.test.ts): "a private agent's budget › reached, it pauses its Jobs as any agent's, and tells its owner, never a manager",
  "a private agent's limit per Job › reached, its owner is told and may stop the Job; a manager gets no item, no Job's id and no Audit row",
  "a private agent's limits › a manager reads its cost and limits alone; its owner reads each limit, and who set it";
  [`access.test.ts`](packages/domain/src/agents/access.test.ts): "agent access › its owner alone opens a private agent, and nobody makes one of the workspace's private",
  "agent access › a private agent's triggers are private, none is opened before it, its owner has a chat of their own, and no workflow uses it",
  "agent access › opened, it alone opens: its triggers and past Jobs stay its owner's, its memory stays without what they cleared, and no account is granted",
  "agent access › its owner's own private conversation alone consults it, and is shared by nobody while it has a Job there",
  "agent access › once its owner left, a private agent runs nothing and stays, for who manages the workspace to delete; back, it goes on";
  [`private-agent.test.ts`](packages/domain/src/spending/private-agent.test.ts): "a private agent's use › a member is told of no private agent: its calls are in “Other”, with no harness; who manages the workspace reads that one made them, on no harness either, its owner of which model";
  [`private-grants.test.ts`](packages/domain/src/triggers/private-grants.test.ts): "a colleague's edit of a shared skill gives an agent Mail, private, its owner's private trigger uses it only once they allowed both";
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "a colleague's edit of a shared skill gives an agent Mail, private, its owner's chat asks them before its first call with their account".
- **A private copy of an agent gives its maker nothing they couldn't read or do: only who may open the original makes one, decided in the copy's transaction, and Stem has none.**
  Each action asks, runs or is off as on the original. It takes only the memory its maker may read then, no yes to a private account, nobody's subscription, and native plugins only from who may grant them.
  [`copy.test.ts`](packages/domain/src/agents/copy.test.ts): "private copy › refuses who can't read the original, and Stem, and makes nothing",
  "private copy › its instructions, skills, tools, rights and permissions are the original's as they are, which stays as it was; it is its maker's, private, in no plugin",
  "private copy › under strict permissions, a Run that holds on the original holds on the copy, and one that asks again asks",
  "private copy › its native plugins come along only for who may grant them",
  "private copy › it remembers only what its maker may read of the original's memory, as it is now, and nothing of what it said before",
  "private copy › a note that goes while the copy is made isn't in it",
  "private copy › the shared account serves it, of private ones its maker's own alone, once they allow the copy, whoever the original asked before",
  "private copy › it has no trigger, Job, conversation or question of the original's, which goes on with them";
  [`personal-placement.test.ts`](packages/domain/src/engine/personal-placement.test.ts): "a private copy of a colleague's agent runs on its maker's own subscription, never on the original owner's";
  [`private-grants.test.ts`](packages/domain/src/triggers/private-grants.test.ts): "every writer of what allows a person's private account is listed, with the paths that go through it".
- **Workspace access to a job is checked against the current membership.**
  [`job-access.test.ts`](packages/domain/src/workspace/job-access.test.ts): "a signed-in person's job reads follow current workspace access, including an open stream".
- **What spans workspaces reads ids, kinds, statuses, times and hashes, never content.**
  [`system-reads.test.ts`](packages/domain/src/db/system-reads.test.ts): "what runs under SYSTEM names only ids, kinds, statuses, times and hashes, and writes nothing".
  Work SYSTEM hands to a function it doesn't show (a listing, the scheduler's tick) is listed there, so a new one fails until it is;
  "what the listings, a tick, a recovery and the startup send under SYSTEM reads only ids, kinds, statuses, times and hashes" replays that SQL as a role granted only those columns, raw `sql` text included.
- **One condition decides who reads a run.** `readableRun` (`workspace/access.ts`): a run in a conversation (it points
  to the run that began it: a chat to itself, a consulted run to its asker's) is read by that conversation's person, or by
  anyone once its person shares it. A run in none (a schedule's, a poll's, an event's, a button's, a workflow's not opened by its chat,
  and what those consulted, past ones included) is the workspace's: every member and every Job read it.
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
  "conversation readers › nobody else reads a private conversation by any of them; shared, that one alone opens; no longer shared, none again",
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
  [`leaving.test.ts`](packages/domain/src/engine/leaving.test.ts): "someone archived: their chat stops in the middle of its turn, with its questions, its queue, whom it consulted and the proposal behind"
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
  [`answer.test.ts`](packages/domain/src/questions/answer.test.ts): "one answer path › an approver who stopped managing since it was asked is refused, naming who can, before anything is made",
  "one answer path › the first answer settles: a second one is a conflict and changes nothing";
  [`tools.test.ts`](packages/domain/src/platform/tools.test.ts): "every item tool marks whether its procedure is a manager's, as the procedure's own middleware says".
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
  With a signature check (GitHub, Stripe or HMAC), a delivery is stored only when its HMAC-SHA256 over the raw body matches
  the signing secret a person typed (sealed, never shown again, set or removed by a person only); otherwise the same 404.
  [`signatures.test.ts`](packages/domain/src/triggers/signatures.test.ts): each provider's published example;
  [`webhooks.test.ts`](packages/domain/src/triggers/webhooks.test.ts): "with a signature check, only a signed delivery is stored; Stripe's are keyed by their event id";
  [`webhooks.test.ts`](packages/domain/src/triggers/webhooks.test.ts): "an unknown, malformed, replaced or disabled URL is not found, and stores nothing",
  "a repeated delivery, by its id, starts no second Job, even once its first was started; without an id each one does",
  "past the waiting limit a delivery is refused; past the hour's cap they wait their turn";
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

### [Tool servers, model providers and push services](docs/security/services.md)

- **An agent's tool reached by URL is called only after the owner approved that exact call**, or took the action off the asking ones.
  [`tools-mcp.test.ts`](packages/domain/src/platform/tools-mcp.test.ts): "refuses a call nobody approved, a denied one, and one whose arguments changed".
- **A tool server's confirmation request is answered yes only for the person who approved that exact call, and only a plain yes, once**; any other is declined and the call fails with Dispand's reason.
  [`confirmations.test.ts`](packages/domain/src/tools/confirmations.test.ts): "a person approved the call: Dispand answers ALLOW_ONCE alone, echoing the server's state, and the call goes through",
  "a call that ran without asking is declined: nothing is sent, and the reason is Dispand's, never the server's words",
  "an approved call whose form asks for more (%s) is declined", "a second confirmation after the first is declined: one approval answers one, and the first stays recorded";
  [`tools-mcp.test.ts`](packages/domain/src/platform/tools-mcp.test.ts): "a server's confirmation is given for a call the owner approved, and declined for one that runs unasked, each in its Audit row".
- **A person's private account on a tool is used only for their own, private work: never another person's, and never in place of it another account.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "%s uses its person's sign-in or none, at every site" (their conversations and what those consult; shared ones, a workflow, a page's code and someone else's work use none),
  "a conversation shared while its call is under way gets nothing of what the private account's server %s",
  "a poll of a tool of private accounts reads with its trigger's owner's while the use they opened holds; else it is skipped with why, whoever is connected",
  "a consult from a conversation held in an AI app, which has no step, is in that conversation";
  [`own-work.test.ts`](packages/domain/src/runners/own-work.test.ts): "a consult is its person's own work when every Job up its chain is theirs, from their unshared conversation".
- **A trigger uses a private account only as its owner opened it, in their own name, and only while they own it; nobody else opens one, points a trigger at one or opens such a trigger to the workspace.**
  [`private-jobs.test.ts`](packages/domain/src/triggers/private-jobs.test.ts): "the Jobs of a %s trigger use its owner's private account while the use they opened holds, whoever edits its instructions",
  "a trigger's use of a private account is only what its owner opened: not a colleague's press, a page's code, nor one nobody opened",
  "a trigger's Job everyone reads, made before its owner made it private, uses no private account",
  "a button made private, never opened to its owner's account, doesn't use it as they press it; opened, it does",
  "what a trigger's Job consults is its owner's own work too; a deleted trigger's Job is nobody's, and one whose owner left has no account";
  [`private-use.test.ts`](packages/domain/src/triggers/private-use.test.ts): "a trigger that uses a private account is made private, its use opened by its owner; one that uses none, and a chat, are the workspace's",
  "nobody else points a trigger at a private account or opens one, and their edit of a workspace trigger changes neither its access nor its use",
  "changing a trigger's owner, or someone else its account, ends the use, until its owner opens it again";
  [`private-writes.test.ts`](packages/domain/src/triggers/private-writes.test.ts): "a colleague edits a trigger its owner opened to the workspace, its poll's query included, and it reads on with the owner's account; the owner alone is told so".
- **That use is for the tools and the sign-ins it was opened for: an account connected later, or any on a tool the agent is given later, the first there included, is used by no trigger until its owner allows it, and no agent they removed comes back with it.**
  [`private-polls.test.ts`](packages/domain/src/triggers/private-polls.test.ts): "a private account %s takes the use its person opened on their triggers of that tool with it, and no one else's",
  "an agent its person removed stays removed across a disconnection and a new sign-in, its polls allowed again or not";
  [`private-openings.test.ts`](packages/domain/src/triggers/private-openings.test.ts): "an account %s while the agent lacked the tool isn't the one the trigger was opened for, once the agent has it back and its owner allows it in a chat",
  "an agent that has the tool through a skill package only: the opening ends with its sign-in too",
  "a trigger allowed before its owner connects uses no account until they allow it there: not the first they connect, nor a later one",
  "someone back in the workspace, connected anew: a trigger they opened before leaving doesn't use the account",
  "someone who leaves ends what they opened there, though they never connected: back, the first account they connect isn't used until they allow it",
  "allowing a trigger covers the accounts of the tools it uses then, not those of a tool its agent is given later",
  "a tool given to the agent after its trigger was opened isn't covered before its owner connects there either: the first they connect waits for them to allow it",
  "the agents that use an account by a poll leave out one whose trigger wasn't opened for it, though it is its owner's first there",
  "what waits is refused as its owner's page allows a poll its account no more, though the account is the same, and starts no Job once allowed again",
  "%s while agents that asked about the account are deleted finishes, and so do they, whichever began first",
  "%s as its person answers what was asked about the account finishes, and so does the answer, %s first",
  "an agent that only polls is removed though its person disconnected just before, and stays so on their next account",
  "a Job of a trigger its ended opening no longer covers isn't told how its owner's account stands",
  "a Job of a trigger whose owner has no account that works says to connect one, allowed or not; the general refusal is for one that works, or work not theirs";
  [`private-named.test.ts`](packages/domain/src/triggers/private-named.test.ts): "an access saved (%s) while the agent lacks the tool ends its use: given back, it needs allowing",
  "an approval that names no account keeps none, though the item carries some already";
  [`trigger-opened-for-migration.test.ts`](packages/domain/src/db/trigger-opened-for-migration.test.ts): "0238 adds to what a trigger was opened for the private tools it uses now, polled, its agent's or a skill's, and leaves one not opened";
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "%s what a person allowed on their private account" (kept by a token refresh and by signing in again to the same confirmed account; ended by another account, one the server doesn't name, a disconnection, leaving and a new address),
  "an account the server didn't name at the last sign-in can't be told to be the same: what was allowed ends, once",
  "a trigger allowed before its owner connects uses no account they connect next, the first one or one after another ended, until they allow it there",
  "a sign-in begun and never finished, then disconnected, is no account: a trigger that names it uses none, nor the first one made";
  [`provided-client.test.ts`](packages/domain/src/tools/provided-client.test.ts): "a private Gmail account signed in to again is told apart by its mailbox's address, asked of Gmail once per sign-in, with no scope more, and kept sealed";
  [`microsoft-mail.test.ts`](packages/domain/src/tools/microsoft-mail.test.ts): "a private %s account signed in to again is told apart by what Graph says of it, once per sign-in, with no scope more".
- **Every stored use of a private account is the account its person was shown, by its sign-in: one that took its place since isn't stored, a path that showed none stores none, whatever was stored before, and none is used once the agent has its tool no more.**
  [`private-grants.test.ts`](packages/domain/src/triggers/private-grants.test.ts): "%s: a tool the agent is given meanwhile isn't used, and nothing is once the agent loses it",
  "a yes to the agent %s is for the account it named: not for one of a tool the agent is given meanwhile",
  "a tool stored with no account of it allows none, the first one connected there included",
  "every writer of what allows a person's private account is listed, with the paths that go through it",
  "the scan sees a new writer: any name of the table, a const's, an alias's or a helper's, columns named, spread or computed, or SQL",
  "every migration that writes them is listed, and none fills them since what was stored before pages named it was emptied";
  [`trigger-opened-for-migration.test.ts`](packages/domain/src/db/trigger-opened-for-migration.test.ts): "0239 ends what every trigger was opened for before its page named it, and leaves who opened it, its access and what they allowed the agent".
- **An opening covers only the accounts its page named, or a proposal's card, whatever the agent has then, had before or is given since; a trigger's Job uses one only while the trigger's agent has its tool.**
  [`private-named.test.ts`](packages/domain/src/triggers/private-named.test.ts): "a colleague gives the agent another tool of private accounts while the owner %s on a page that named Mail alone: no Job of the workspace uses it, %s first",
  "opening a trigger, or allowing it again, carries over nothing it was for before: a tool given back needs allowing",
  "an opening that names no account is for none, from a page and from a card, whatever it was for before; a save that sets no access keeps it",
  "a proposal's card names the private accounts of each trigger it opens, as the items before it leave its agent; an agent names none itself",
  "a consult from a workspace trigger whose agent lost the tool since its owner allowed it doesn't use their account; given back, it does".
- **A trigger taken over takes nothing of its last owner's account to the next.**
  [`private-named.test.ts`](packages/domain/src/triggers/private-named.test.ts): "taken over and made private in one save: what waits is refused, the walk is dropped, what is there already is a baseline, and no Job is its new owner's",
  "a trigger taken over during its Job's call with a private account: the Job doesn't get the result",
  "a poll of a shared account under way as someone takes the trigger over records nothing for them",
  "a poll that waits for another of its runner's tool calls nothing once someone took its trigger over meanwhile";
  [`private-proposal.test.ts`](packages/domain/src/triggers/private-proposal.test.ts): "a take-over whose card named nothing that waits is refused once items do: its owner, and they, stay as they were".
- **Opening a private trigger leaves nothing it took in while private: no reader finds any of it, and none starts a Job, whoever owns the trigger later and whatever its access becomes.**
  [`private-period.test.ts`](packages/domain/src/triggers/private-period.test.ts): "what a trigger took in while private is left for no procedure or tool to tell, and starts no Job, %s",
  "what a trigger already took while private is not taken for new once it is opened; what comes after is everyone's, whoever owns it next",
  "%s as the trigger is opened, %s first: dropped with the rest, or the workspace's",
  "a poll opened between two of its pages keeps its place in the trigger's history, which counts and names what came after alone: its walk %s",
  "a tick as the trigger is being opened leaves its poll to the next one, whose items start the workspace's Jobs",
  "a private trigger deleted: the Audit's rows of its polls and deliveries stay its owner's",
  "its owner is told what opening it drops, and who takes over a poll of a private account what that drops: as many as go, and nothing when none does";
  [`private-proposal.test.ts`](packages/domain/src/triggers/private-proposal.test.ts): "a proposal that opens a private trigger says to its owner what goes, never to a Job, and no longer once it is answered",
  "a private trigger's table changes that wait are told to its owner, on its form and on a proposal's card, as no loss; opened, they start Jobs of the workspace",
  "approved with two items waiting, it goes with the five that wait by then, and drops them all",
  "a change that would drop a kind its card didn't name is refused, and drops nothing: %s";
  [`trigger-opened-for-migration.test.ts`](packages/domain/src/db/trigger-opened-for-migration.test.ts): "0237 leaves nothing of what a trigger took in before it was last opened but the keys of its items, and leaves the rest".
- **A poll of a private account only reads, whoever set it; what a trigger took while private starts no Job of the workspace.**
  [`private-polls.test.ts`](packages/domain/src/triggers/private-polls.test.ts): "a poll of a private account only reads: an action not marked read-only is refused as anyone saves it, and called at no tick",
  "a poll or a webhook opened to the workspace shows nobody what it took before, and what it takes since to everyone, whoever owns it next";
  [`private-openings.test.ts`](packages/domain/src/triggers/private-openings.test.ts): "a poll that is off can't be saved with a writing action, and one whose action writes since can still be turned off",
  "a poll's item that waited behind the rate cap while the trigger was private starts no Job of the workspace",
  "a poll's item recorded by a call under way as the trigger is opened is the workspace's, and what the poll found before starts none",
  "a delivery received while the webhook was private, %s ms after its opener's clock, starts no Job of the workspace".
- **An agent in a trigger's Job uses its owner's private account only once that owner allowed that agent on it, asked once and beside the Job; nothing else of the agent is part of it.**
  [`private-asks.test.ts`](packages/domain/src/triggers/private-asks.test.ts): "a %s trigger's Job asks its owner once for the agent and the account, and goes on without the tool; the trigger fires on, and later Jobs use what they allow",
  "a session of a trigger's Job calls the tool without asking, whatever the agent's settings, so that nothing of it waits",
  "another private tool someone else gives the agent %s ends nothing, nor does a change of its words; the trigger runs without it, asking nothing, until its owner allows the trigger, then it is asked for once",
  "said no, no Job of a trigger asks again; in a chat the owner may still allow it",
  "a question asked apart ends with its account or its agent, and only its person's answer counts",
  "an agent its owner removed from the account: its polls record nothing, say why, and start from the present once they allow it again".
- **No call of a tool skips that choice**: each says whose work it is.
  [`call-sites.test.ts`](packages/domain/src/tools/call-sites.test.ts): "every call of an installed tool, and every choice of its sign-in, is listed with whose work it passes".
- **A person's sealed sign-in opens only for its tool and that person.**
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "a person's sealed sign-in doesn't open from another person's row, nor from the tool's".
- **An agent asks a person once before it uses their private account, whatever its settings say; only they answer, see which agents they allowed, or remove one, and another account starts with none.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "an agent's first call with a person's private account asks them, whatever its settings, with no always; approved, it asks no more",
  "a call someone else approved is refused, on the Job endpoint and in a cloud session", "an account connected again asks again, whatever its person allowed the last one",
  "an approval given with one sign-in covers neither the next one of that person nor another person's",
  "a person lists the agents they allowed on their private account and removes one, which then asks again; nobody else can".
- **Removing an agent from a private account ends what was asked or approved before: only an answer to a new first-use question lets it back.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "an agent removed after its call was approved is refused and asks again, at the %s",
  "a call approved without the first-use note never stands for it, at the %s",
  "a question still open as its person removes the agent allows nothing once answered, at the %s",
  "of two first-use answers, the one not used yet ends as its person removes the agent, at the %s",
  "an answer remembered for the run can't stand in for the first-use one";
  [`private-openings.test.ts`](packages/domain/src/triggers/private-openings.test.ts): "an approval of a chat used as its person removes the agent from the account, or answers what was asked apart about the two, finishes, and so do they: %s first";
  [`own-account-asks.test.ts`](apps/runner/src/own-account-asks.test.ts): "a live chat of an agent its person removed starts a new session at their next message, which asks".
- **A Job is told how a person's private account stands only in that person's own work.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "a Job reads how a person's account on a tool stands only in that person's own work; elsewhere, how the tool stands for the workspace";
  [`readiness.test.ts`](packages/domain/src/platform/readiness.test.ts): "in a shared conversation, how its person's private account stands is told to them alone: anyone else, and the Job, are told how the tool stands".
- **A call whose sign-in ends or changes meanwhile fails; it never goes on without a token.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "a call with a %s account %s meanwhile fails, and nothing is sent without a token".
- **Someone who may no longer open the workspace has no private account there from the next call on.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "someone %s has no sign-in from the next call on".
- **What a server says of an action a private account doesn't have goes no further.**
  [`own-sign-in-calls.test.ts`](packages/domain/src/tools/own-sign-in-calls.test.ts): "an action the person's own account doesn't have says so, at every site, with none of the server's words".
- **A shared account is signed in to again only by who connected it, or a manager.**
  [`own-sign-ins.test.ts`](packages/domain/src/tools/own-sign-ins.test.ts): "a shared account is signed in again by who connected it or a manager, and by no other member",
  "a disconnected shared account is connected again by who had connected it or a manager; another member is told whom to ask",
  "members connect private accounts on a tool a manager added: the first makes the server's one private tool, with its client, the next join it".
- **A poll keeps nothing it read with a sign-in that ended or changed, and starts from the present at the next one.**
  [`poll-trigger.test.ts`](packages/domain/src/engine/poll-trigger.test.ts): "a poll whose tool's sign-in is %s while its call is under way records nothing, and drops its waiting items",
  "a new sign-in on a poll's tool starts it from the present: no page token, waiting item or older item of the last account's goes on";
  [`private-polls.test.ts`](packages/domain/src/triggers/private-polls.test.ts): "a poll whose private use ended calls nothing, saying why, and starts from the present once its owner opens it again",
  "a new sign-in of its owner's ends a private account's poll until they open it again, from the present; tokens only refreshed, and anyone's save, don't",
  "a poll whose owner %s while its call is under way records nothing, and drops its waiting items".
- **A tool's headers never follow it to another origin or transport.** A change of path or query keeps them.
  [`procedures.test.ts`](packages/domain/src/tools/procedures.test.ts): "a tool's headers never follow it to another address: a new origin starts without them".
- **In production the server never calls its own addresses for a tool.**
  [`mcp.test.ts`](packages/domain/src/tools/mcp.test.ts): "the guarded fetch refuses Dispand's own addresses, by literal and by name".
- **An OAuth tool's tokens, client secret and code verifier never leave the server.**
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
  badge, how many items wait for its recipient in that workspace: a number, no words.
  [`sender.test.ts`](packages/domain/src/push/sender.test.ts): "a new approval sends one payload of exactly the sentence, the count, the item's id and the number waiting, no question text",
  "a push's badge counts every item waiting in that workspace, those pushed before too, never one answered",
  "a Job of theirs that failed sends one push naming its agent, never its error, and the Inbox item's run",
  "a note pushes only once its person turned notes on: its agent's name, never its words, and once per device".
- **A notice e-mail carries no content either**: the push's sentence for the newest item, how many items wait, a link to the Inbox and to
  Your profile to turn it off, only to the person's verified address, at most one an hour per workspace, and only where the install gives a mail sender
  (`noticeEmail`; none on a self-hosted install).
  [`sender.test.ts`](packages/domain/src/push/sender.test.ts): "e-mail is off by default, can't be turned on unverified or where the install sends none, and the mail tells no content",
  "a note is mailed once its person turned notes on, by its agent's name, never its words, and once".

### [Secrets, logs and telemetry](docs/security/secrets-and-telemetry.md)

- **Secrets entered in the app (API keys, tool headers) are sealed at rest** and never returned.
  [`secrets.test.ts`](packages/domain/src/secrets.test.ts): "open with another aad throws SecretError";
  [harness `procedures.test.ts`](packages/domain/src/harnesses/procedures.test.ts): "no procedure returns the key";
  [tool `procedures.test.ts`](packages/domain/src/tools/procedures.test.ts): "header values never in outputs".
- **Telemetry carries no secret and no content.**
  [`redact.test.ts`](packages/domain/src/telemetry/redact.test.ts): "a value equal to a secret the process opened is dropped, whatever its key";
  [`zzz-telemetry.spec.ts`](apps/web/e2e/zzz-telemetry.spec.ts) (end to end): "telemetry exported during the whole suite holds no secret and no content".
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
- **Skill files reach a session readable, never editable, and only that session's.** In the container image:
  [`skills.test.ts`](apps/runner/test/sandbox/skills.test.ts): "the packages are read-only in the worker and gone after the session",
  "a conversation can't see another conversation's packages", "a package's hook or settings file doesn't load in a %s session".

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
- **A runner tool with its own image (`sandbox.image`) runs only in a worker of its own under gVisor, on the public internet only.**
  It holds an empty scratch folder in memory and nothing of the runner's, reaches port 443 only, gets no model route and no polls, and is refused under runc and on the bare install.
  [`browser.test.ts`](apps/runner/test/sandbox/browser.test.ts): "holds no runner file or login, no Docker socket and no capability; a screenshot's path can't reach the runner's config",
  "reaches no local network, by address or by a name resolving to one, nor plain http; the public internet only", "a page can't use the supervisor's model forwarder",
  "sees no other session, and each worker is gone once its session ends", "a runner tool with its own image is refused under runc";
  [`egress.test.ts`](apps/runner/src/sandbox/egress.test.ts): "a public-only list refuses every private and special-purpose range, in every form, and still lets public addresses through",
  "a CONNECT to a name resolving to a private address is refused on a public-only route, not on another";
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "a runner tool with its own image ends the start on a runner without gVisor, before the CLI starts or any folder is made".
- **A cloud model call that is stopped or cut is counted at least as what it streamed back, and never below its provider's counts.**
  [`runner.test.ts`](packages/domain/src/cloud/runner.test.ts): "a call cut mid-answer counts what it streamed when the provider's counts say less, and never less than they say";
  [`clients.test.ts`](packages/domain/src/cloud/clients.test.ts): "the %s client sizes every streamed delta, its tool arguments too, for a call cut before its counts".
- **A personal subscription is spent only on its subscriber's own work, and never enters a worker.** Their own work: a Job
  or chat they start by hand (or run again themselves when it failed), a workflow run they start themselves (not a page's code or a Job), a consult whose
  every Job up its chain is theirs, the first one started by hand, and the Jobs and runs of a schedule they own unless it
  is kept on the workspace's model key. Others may edit the schedule, its agent or its workflow without telling them, and
  it stays theirs; only the person themselves takes a schedule over or takes it off the workspace key (an agent only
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
  "a consult under a chat that continued goes, one under a Job that didn't waits; one under a schedule never was on the subscription".
- **A call is attributed to whoever paid for it when it is recorded, never later.** A personal call keeps the subscriber
  and enrollment its step was placed on; an older one, or a deleted person's, stays unknown; nothing is read from today's logins.
  [`cli.test.ts`](packages/domain/src/spending/cli.test.ts): "an enrollment replaced halfway keeps its calls: a report that comes late still names the one that served it";
  [`spending-attribution-migration.test.ts`](packages/domain/src/db/spending-attribution-migration.test.ts): "an older call keeps what was recorded: its amount as its value, a personal one's person unknown, its provider from its harness while it exists".
- **A session's tool calls reach Dispand without the tokens Dispand gave the session.** A call's arguments are
  conversation content; the runner masks its session's tokens (its Job's, its grant's relay's) and its own in them
  before the event leaves the machine, and refuses a call whose approval would show one, asking nobody.
  [`sessions.test.ts`](apps/runner/src/sessions.test.ts): "the Job token Dispand gave a session never leaves the runner: masked in a call's row, its approval refused unasked",
  "a session's tokens are masked in a call's arguments, a permission question showing one is refused, and nothing else changes".

## Supported versions

Only `main`.
