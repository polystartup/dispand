# The server, to tool servers, model providers and push services

- **An agent's tool reached by URL is called on the server only, and only after the
  owner approved that exact call, unless the agent lets that action run unasked.** A Job's CLI session gets these tools from a second
  endpoint, `/mcp/job/tools` (same Job token, address built by the runner like the Job
  endpoint's, under the reserved name `job_tools`); it sees each action's name, description and
  schema, never the tool's headers or full address (a failed call may name the tool's host). The CLI asks the owner before each call of an action that asks, like
  for any MCP tool, and that question and its answer are recorded on the server. For such an action the endpoint
  runs a call only when it finds, in its own records, an approval of that Job for that tool and
  those arguments (key order aside), answered with an allowance and not used yet, given while the tool had
  the address, the headers and the OAuth sign-in it has now (a refresh of its tokens aside), and uses it
  up: it never takes the runner's word that the owner said yes, an approval allows one call,
  and a remembered answer (run-only or future-run, [agents.md](agents.md)) is no approval of later calls either: it
  changes what asks, and a remembered Allow uses up the approval it was given on. A standing permission (an
  action the agent may run without asking, set on its page or by a remembered Allow) ends when the tool is pointed at another
  address, and stays when only its key or its account changes there. The name a tool is asked and called under
  is derived from the tool's id and the action's name alone, so an approval can't move to
  another tool or action; a tool's schema is passed on as data and never compiled. That name
  is words cut short and a mark, so the question the owner answers also carries, from the
  server, the tool's name and the action's name and description in full. Managed actions ask in
  `bypassPermissions` mode too, unless the agent already has permission to run them without asking. Every call a Job makes of such a tool, in a
  cloud session or through `/mcp/job/tools` (a call refused for want of an approval included),
  and every poll leave one Audit row (`tool.call`, `poll.run`) written after the call: the tool,
  the action and how it ended, and for a poll its status and how many new items it recorded;
  never the arguments, the result, an item or its id, and a failure to write the row never
  changes what the call returns.
- **A Git credential never leaves the server, and the Git gateway serves a Job only the repositories it opened.**
  `checkout_repository`, an action Dispand serves itself on the GitHub tool (`git/actions.ts`), checked as any of its
  actions (Run, Ask, Off, limits) and never sent to its server, opens one `owner/name` for its Job, ten at most
  (`git/open.ts`, `job_repositories`). The gateway (`/git/job/<host>/<owner>/<name>.git/…`, `git/gateway.ts`) takes the
  Job's token, which a Job's worker adds through its supervisor (`docs/security/sessions.md`), the same 401 as `/mcp/job/*` without one, and answers only git's smart fetch (`info/refs` and
  `git-upload-pack`) for a repository that Job opened, while it runs: pushes are refused. It adds the credential of
  the tool that opened it, as that tool's call of this Job would have it now (`signInFor`; a private account isn't
  used), checked again at each request: the tool no longer the agent's, the action turned off or a Never when rule now
  refusing the repository refuses it, and a Job steered since it opened the repository, or a tool whose address, key or
  account changed since (`toolMark`), opens it again first. A fetch already streaming finishes. It goes as `Authorization: Basic x-access-token:<token>` on a request to the host's own address (`HOSTS`), never one
  taken from the request, with no redirect followed. Bodies stream through unread, within 16 MiB of negotiation,
  1 GiB a fetch, 2 GiB a Job, 10 minutes a request and 3 fetches at once for the install. A refusal says why in git's
  own `ERR` line; the Audit has the action's call (`tool.call`), and telemetry counts requests and bytes, never a
  repository's name.
  **A repository that isn't public narrows its Job first** (`git/narrow.ts`). `checkout_repository` reads its
  visibility through GitHub's REST API with the tool's token; anything but `private: false` and `visibility: "public"`
  (internal, refused, unreachable) counts as private. Its `job_repositories` row is stored `private` and `pending`
  before the runner is asked to narrow the session (`session.narrow`, protocol 65), so a crash in between leaves the Job
  narrowed; the gateway refuses a pending row, and only the runner's `session.narrowed` without an error clears it. A
  runner below protocol 65, a session not live on it, or one it can't narrow (no sandbox) refuses the checkout with a
  plain sentence. Once private, a row stays so for the Job, whatever a later look says, and the Job's own record
  (`job_narrowings`, stored with it) outlives the tool and its rows: every later start of the Job's sessions carries
  `narrowed` (`narrowedHosts`), which a runner below protocol 65 is never sent: the step fails instead. A repository
  opened while public has its visibility read again at each gateway request; one private since is marked private and
  pending, its Job narrowed, and nothing is served until it is opened again. The Job's page says it is narrowed only
  once a runner confirmed it (`job_narrowings.confirmed`). The hosts are a fixed list the server sends, not a setting.
  A `git push` to it is **staged, never sent on** (`git/push.ts`): its discovery lists the host's branches as the
  tool's credential reads them; the push must name one branch (`refs/heads/*`, no delete; the default one only for an agent a person let push there, `agents.push_default_branch`, read at the push and again as its publication starts, never replaced, so a fast-forward only, and never with a pull request or in a stack, its card saying it is the default one), from
  the branch's real tip on the host, never a tip the push claims. Its body arrives whole, within 5 minutes, before the push
  takes one of the install's two slots for git (stagings and publications at once), so a slow upload holds none; bodies
  held at once are bounded by the lengths they announce, two of the largest for the install and one for a workspace. The server's own git (`git/stage.ts`, run as
  `plugins/git.ts` runs it, the credential in its environment) fetches that tip one commit deep (and the commits a push builds on past it, sixteen at most, as another branch it grew from: only branch tips the host advertises, never a commit it serves by its id alone), completes the thin
  pack against it and checks it (`index-pack --fix-thin --fsck-objects`), refuses objects it can't account for, a
  push that isn't a fast-forward (but on a branch Dispand published for the Job's agent, with the same tool, while the
  host's tip is still the commit Dispand pushed there, `mayReplace` in `git/published.ts`: then the summary counts from
  the branch its pull request merges into, read with GitHub's API, never from the commit it replaces, and names the
  files whose changes differ from it; the push still lands only on that tip), more than 1,000 commits, a pack over 100 MiB or a file over 100 MiB, and reads the
  commits, files (a rename with its old path) and flags (CI configuration, submodules, links, large files, LFS pointers, a file changed in a commit but not in the result, and, by file name only, a file that looks like a test, decides what tests run or is named by the Job's check command) itself, the flags from every new commit, not only the result: what one commit adds and a later one removes still lands in the history. Its discovery advertises `no-thin`, so git sends whole objects, never deltas on what only another branch holds. The objects are
  kept as one pack in the file store, under the Job's id (`staged_pushes`, 5 at most a Job, counted in the organization's files limit as an attachment is, `dispand_staged_push_usage`, and recorded in the Audit as `tool.pushStaged`; the count is checked with the Job's row locked; the summary keeps at most 200 commits, their subjects cut at 300 characters, 1,000 files and 1,000 flags, and refuses a path over 1,024 characters rather than cut it), until `publish_branch`
  sends them; git prints the branch as rejected with "staged: call publish_branch". `publish_branch`, served like
  `checkout_repository` and checked as any action (it asks by default, its limits read `repository` and `branch`), sends
  them with the tool it is called on, the one that staged them only and with the same credential (its `toolMark`, kept
  with the staging), so a token or sign-in changed since publishes nothing (`git/publish.ts`). Its Approval's card is
  read from the staged row the call names (`git/card.ts`), never the agent's words: the commits, files and flags above
  and the pull request; the arguments approved are the ones run, and a staging never changes, so what the card shows
  is what lands. The staged pack and the host's
  tips it builds on, pushed with `--force-with-lease` on the tip it was staged from (or "absent" for a new branch), so
  exactly what was approved lands or nothing does; then the pull request it asks for, through the REST API with the same
  token. A stack (`stack`, up to ten branches, bottom first) is one card and one `git push --atomic` with a lease per
  branch, so the host takes every branch or none (its limits judge each branch as a call of its own, `judgeCall`: one refused refuses it); its pull requests then open bottom first, each into the branch below.
  The host's own refusals (a protected branch, a rule, workflow files the token may not change) are reported in
  Dispand's words, never the host's text, naming only the branch Dispand gave. When the host's answer is lost, only what the host then shows that proves the call happened settles it (`git/look.ts`): every branch at the commit pushed, and a pull request from that head into that base with the call's title, created since the call started. Nothing proves it didn't (the host may still be taking it), so anything else leaves the call uncertain, for its agent or a person, and nothing is sent again. A branch at the pushed commit is taken as Dispand's push: that commit was built in the Job and exists only in its staging until it lands. A pull request from the call's head at the commit pushed, into its base with its title, created in the seconds since, is taken as the call's. The look happens only within the call: an uncertain call made again is refused as before, since nothing ties a later look to the exact push it was for. Once a push lands, its staging goes, in the same transaction that records the branch as
  Dispand's (`published_branches`, `git/published.ts`): the tool, the repository and branch, the commit it pushed, the
  agent whose Job did, and the pull request it opened. That record outlives the Job; a push that replaces the branch is checked against it.
  In the same transaction the Job's proof keeps each commit it sent, then whether the host, read back once with the same token after the push,
  has the branch at that commit (`confirmed`; an imported one never is, and is marked as the file's word): the commit GitHub's checks and the publish card are about, never one the agent names.
  `queue_merge` (`git/merge.ts`), served on the same tool, merges any open pull request in a repository the tool's account
  may merge in, whoever opened it, forks included: GitHub's rules on the branch (required reviews and checks, code owners) are
  what keeps a person in the loop where a team wants one, and Dispand never merges past them. It asks by default and may be
  set to run without asking, like any action; Dispand doesn't check that a review happened. A Run or a run-when rule stored
  for it while it asked before every call comes back as asking (migration `0382`, archive format 5): only a choice made since
  lets it run. Every rule below holds at the call
  itself (`queueMerge`), approved or not, so none depends on an approval. A workflow's Tool step may call it,
  as its builder chose it, with no approval like any Tool step; a poll can't, as it runs outside any Job. The call names the head and the base; Dispand reads the
  pull request with GitHub's GraphQL API, checks it is open and not a draft, at that head and into that base, mergeable,
  with no unresolved review thread, no failed or unfinished check on that head (the required ones, or all reported) and
  no other open pull request from its base, then enqueues it on the base's merge queue, or merges it with the repository's
  first allowed method only when GitHub reports it clean, both with `expectedHeadOid`, so a pull request that moved
  merges nothing. Without the clean status, a token whose account may bypass the branch's rules would merge past them.
  GitHub's writes can't pin the base. A pull request retargeted in the seconds between the read and the write is not
  prevented, only caught: the base in GitHub's answer is compared with the called one, and a mismatch is told to the
  agent as a failure to report to a person, never as the merge it asked for, and its `tool.call` Audit row says so (`outcome`:
  `retargeted`). Its author can retarget it, a fork's included: then the commit reviewed lands under the other branch's rules, which GitHub
  applies to that merge as to any. A pull request whose base has more open pull
  requests of the same branch name than one read shows counts as stacked and isn't merged. A pull request's text is anyone's,
  so its card shows who opened it and whether it comes from a fork. Its card reads GitHub with the call's own
  shared sign-in only, never a person's private account. A lost answer settles only on GitHub showing it merged or queued
  at that head; anything else leaves the call uncertain.
  `approve_pull_request` (`git/approve.ts`), served on the same tool, submits an approving review with the tool's token
  on the commit the call names (`commit_id`). It is an action of its own, so its permission (asking by default) is set apart
  from the GitHub server's review actions, which still never approve (`git/floors.ts`): a Run given to them covers comments
  and requested changes only. GitHub refuses an approval of a pull request the token's account opened, and the branch's
  rules decide what an approval counts for; Dispand adds no review check of its own. A lost answer leaves the call uncertain.
- **A tool server's confirmation request is answered yes only for the person who approved that exact call, and only with a plain yes.**
  During a call (never a listing), Dispand's client declares MCP form elicitation alone, speaks the 2026-07-28 protocol where
  the server does (a confirmation comes back as `input_required`) and takes a 2025 server's pushed `elicitation/create`,
  both answered by one handler (`answerConfirmations`, `tools/mcp.ts`). It accepts only when the call is one a person
  approved just before it, for this tool, action and arguments (an approval used up on `/mcp/job/tools`, or allowed on a
  cloud session's question), once per call, and only a form that asks for no field, or Google's one choice offering
  `ALLOW_ONCE` and `DENY_ONCE` (`plainConfirmation`), answered `ALLOW_ONCE`, never an "always" choice that would let later
  calls through unasked. Every other request is declined: one in a call that ran unasked (a standing permission, a
  remembered Allow, a poll, a workflow's Tool step), a field to fill, a choice that isn't Google's yes, a second request
  after the first. URL mode isn't declared, so a link to open is refused by the SDK. A declined call fails with
  Dispand's reason, even if the server answers after; the server's message is never shown, stored or put in a prompt, so
  a server gains no way to reach a person beyond the Approval card Dispand already shows, and no text in Dispand's
  words. A request pushed before the `tools/call` is sent (during the handshake) is never accepted. A call answers at most two requests (rounds, or pushed requests; later pushed ones are dropped), within the
  call's own deadline: nothing waits for a person, so no connection or Job is held. The `tool.call` and `poll.run`
  rows say whether a confirmation was `accepted` (whenever Dispand gave one, even if the call then failed or a second
  request was declined) or `declined`; a Tool step's call writes no row, and its step fails
  with the reason. Not done yet: turning a confirmation in an unasked call into an Approval. A 2026-07-28 server's
  `requestState` lets a later change ask the person and retry without holding the call. A server that
  answers the 2026-07-28 probe with an error, a closed connection or nothing for 10 seconds is called again the 2025 way,
  only while the `tools/call` hasn't been sent, so no call is ever sent twice.
- **A page open since before someone else's save neither drops nor misdirects a tool's credentials.**
  A save that touches a tool's address or sign-in goes with the tool's `reviewed` token as the page opened
  on it, and is refused when that token changed since (`unchangedSince`, on the row locked by the
  transaction that writes), so a secret never goes to a server it wasn't typed for. An OAuth client or a
  catalog entry's key goes with the token last read instead, so one typed before that token changed is
  cleared in the page. This guards against mistakes, not against a manager: the token is optional, and
  neither a new secret for the same client id nor signing in again with it changes the token.
- **The install's Google OAuth client goes to Google alone.** An operator may set one
  (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`), the client of the catalog's Google tools
  (Gmail, Calendar, Drive, Docs, Sheets: the entries whose `oauth.client` is `google`, each on a
  `*mcp.googleapis.com` address, which a catalog test checks) when a workspace entered none; one a
  workspace enters always wins. The connector offers it only to a tool made from such an entry at
  exactly that entry's address (`providedClass`), and the
  provider hands it only when the authorization server the SDK resolved is Google's issuer
  (`GOOGLE_ISSUER`), each time the SDK asks for a client: a custom tool, an edited or look-alike
  address, or a server naming another authorization server never gets it. It is never stored in a
  tool's state; the state records only its client id the tokens were obtained with, and a refresh
  uses it only when that id is the one set now, else the tool asks to re-authorize. A callback
  finishes with it only when its flow started with it. The clients an operator may provide for
  Slack, HubSpot, Asana, Dropbox, Box, Zoom and DocuSign (`<VENDOR>_OAUTH_CLIENT_ID`, `_SECRET`) follow
  the same rules, each bound to its vendor's entries (`oauth.client` names the vendor) and to the
  issuer `PROVIDED_CLIENTS` lists for it, so no vendor's client reaches another's entry or server.
  Each one's secret is redacted like the other OAuth
  secrets (from what the server sends back, and from telemetry) and is never in a view, a log or
  an error; a workspace's views say only that a client is provided. Its client id is public by
  OAuth's design: it is in the authorization URL the browser is sent to.
- **The install's Microsoft client goes to Microsoft alone, and the Microsoft tools' tokens
  to Graph alone.** The catalog's Microsoft mail and calendar entries are served in process
  (`tools/graph-mail.ts`, `tools/graph-calendar.ts`, sharing `tools/graph.ts`), each with its own
  sign-in and tokens, only for a tool made from that entry at exactly
  `https://graph.microsoft.com/v1.0/me`. Its sign-in uses Microsoft's endpoints fixed in code
  (`MICROSOFT_DISCOVERY`), never discovered, so no server can name another authorization server.
  An operator's client (`MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`) follows the
  Google client's rules above, bound to the issuer `https://login.microsoftonline.com/common/v2.0`.
  The server adds the access token only to requests it builds under that address, and accepts a
  page token only under it, so an argument can't send the token elsewhere; Graph's error text
  never reaches the agent. Its `send_message`, and every calendar action that writes (each may
  notify other people), asks by default, as the catalog never makes a send action run unasked; a person may let it run unasked per agent, through the usual permission. Message bodies and attachments are kept only in the Job's transcript and
  tool results, like any tool's. Mail is attacker-authored input ([attackers.md](attackers.md)).
- **A mailbox's password goes only to the servers its address names, over verified TLS.** A tool of
  the catalog's `imap` entry has a reserved address, `mail+imap://<imap host>:<port>?smtp=<smtp host>:<port>`,
  built from the servers entered or known (`tools/mail/address.ts`) and accepted only exactly as built and
  only for that entry; the connector serves it with Dispand's own IMAP server only for that entry at
  such an address, so a custom tool naming it reaches nothing. The rule that a tool with headers is reached
  over https gains this address, whose rules are these. Its user and app password are its sealed
  headers, bound to the whole address (both hosts and ports), so another address never opens them. Each
  call resolves the host once, checks every address it has against the list of `guardedFetch`
  (`ownAddresses`), and connects to the checked IP with the host name as TLS `servername`. Ports are
  993 (TLS) or 143 (STARTTLS required) for IMAP and 465 or 587 for SMTP, refused otherwise at save;
  TLS 1.2 or later, the certificate always checked against the host name, with no option to skip, and
  no password before TLS. An install whose network blocks SMTP's ports may give its own way to open the SMTP
  connection (`imapServer({ openSmtp })`, through `buildApp`): it gets the already checked IP and the server's
  port, and returns a byte stream over which the same TLS, certificate check and required STARTTLS run, so
  what carries the bytes never sees a password or a message. One connection per call, within 30 seconds; a message is read whole only when the server states it is at most 16 MiB. A
  server's own text (banner, `NO`, `BAD`) reaches no person, agent or Audit row: the reasons are
  Dispand's. Mail it reads is content attackers write ([attackers.md](attackers.md)); Dispand keeps
  none of it beyond the Job's transcript and tool results.
- **A server's address is untrusted when it asks for a sign-in.** A tool added by its address alone, with no
  header and no secret URL, at an https address or this machine, becomes an OAuth tool waiting for Connect when
  its first listing is refused with a 401 whose challenge names resource metadata. The challenge is read from
  that listing's own answer, through the same screened, guarded fetch: nothing else is requested, and the
  metadata it names is fetched only once a person presses Connect, under the rules below. A plugin's or a catalog
  entry's tool is never changed this way.
- **An OAuth tool's tokens, client secret and code verifier never leave the server**, but the
  tokens and the secret in a workspace export, encrypted ([secrets-and-telemetry.md](secrets-and-telemetry.md)). They are
  sealed per tool, keyed by authorization server, and go only where the MCP SDK's flow sends
  them: the access token to the tool's URL, the rest to its authorization server's token
  endpoint. Not to the browser (views say connected, needs authorization or re-authorize, and
  the entered client id), a runner, an agent, a log or telemetry. Every request of the flow
  (metadata, registration, token, refresh) goes through the connector's guarded fetch: the
  address guard, https only (but to this machine), no redirect to another origin, and the
  connection's 16 MiB budget; a token endpoint's refusal, whatever its status, keeps only its
  error code before the SDK reads (and logs) it. The authorization endpoint, where the browser is
  sent instead, is held to the same rule: one the server names in plain http, or any other
  scheme, starts no flow (`secureAddress`). An OAuth tool sends no static header and is
  reached only over https (or on this machine), and what it sends back is redacted of its
  tokens and client secrets. Members connect accounts only on a tool a manager added, private or shared, and send no address and no client
  (`tools.connect`); a shared account is signed in to again by who connected it or a manager (`maySignIn`), checked again as its tokens are saved. Only a manager enters, changes or
  removes its client id and secret, since that erases the tokens the whole workspace uses
  (`tools.authorize` with `client`). An entered client id and secret are bound to the authorization
  server they were first used with: another one the server names later never gets them. A flow
  or refresh still under way when the tool is pointed elsewhere, or when its sign-in ends or
  another one is made, reads, saves and connects nothing (each sign-in has its id, sealed with
  it and compared at each read and write). Only
  the session of the person who started a flow finishes it, with the `state` it sealed, once and within
  10 minutes. A flow started from a setup card keeps, sealed with it, the id of the caller's own
  conversation (`tools.authorize` checks the run is theirs); the callback builds the app path it
  goes back to (`/assistant` with the run and its workspace) from that run's row, never from the request. Credentials go from
  the person's session to `tools.authorize` and `tools.fillSettings` only: the card shows states,
  and neither the transcript, the agent nor the Audit gets a value. A step done there wakes only
  the conversation the card names, the caller's own (a runner connecting later wakes only the
  conversations of the person who saved a CLI on it), with a fixed sentence and the event's kind and
  tool, harness or agent on a row with no sender (`Engine.wakeChat`), never posted as the person's words, and only
  while that Job's root goes on (until then the turn is owed, not given). What the agent asks its person to do
  elsewhere (`setup_steps`) is text of the agent's, shown under the rules of its messages; the person's tick
  (`tools.tickSetupStep`, their own conversation only) approves nothing and grants nothing. A tool whose refresh is refused is marked "re-authorize": its calls fail before
  any request until its account is signed in to again (above); a call never starts a flow. A call whose sign-in ends or changes under way
  (disconnected, removed, or the tool given another address, transport or client) fails, and never goes on without a token. The client metadata
  document (`/oauth/metadata`) is public on purpose: it holds the app's name and callback only.
- **A person's private account serves only their own, private work.** A tool's shared account serves the workspace. On a tool of private
  accounts, a private account is used only if its person allowed that account, named to them, on that trigger, agent or chat, and the agent has the tool at the call.
  What is stored is the accounts they were shown as they agreed, each by its sign-in, sent by their page or kept with what they approved: never worked out from what the agent has by then, nor merged
  with an earlier list. A path that showed them none stores none, and they are asked on the trigger's page. On a trigger it is also for who could open the trigger as their page showed it: allowing is refused, checked with the trigger held, when that changed since (`allowAccount`, `triggers/procedures.ts`). Every call goes through one choice (`signInFor`, `tools/sign-in-for.ts`), read at the call from whose work it is (`ownWork`,
  `runners/grants.ts`), and never from what the caller says of a person. A private account serves:
  - its person's own conversation while they haven't shared it;
  - a Job of a trigger they own and opened that use of themselves (`ownTrigger`), started by itself or by hand by them, and that trigger's polls;
  - a consult started from one of these, when every Job up its chain is that person's.

  A trigger that uses one is private to its owner unless they open it to the workspace: everyone then reads its Jobs, with what they read in the account,
  which only the owner may decide. Nobody else can open the use or point a trigger at a private account. A colleague's other edits of a workspace trigger,
  its instructions included, are accepted and don't end the use: whoever opens such a trigger to the workspace trusts its members with
  what it does in the account, and each action's Ask still goes to its owner. They may change what its poll reads there too, and its owner is told so: a poll of a private account calls only actions its tool marks read-only, whatever the
  workspace lets polls read and whoever set it, refused as it is saved, the poll on or off, and at each tick. What its polls and deliveries took while it was private is deleted from it
  as it is opened, in that write (`leavePrivatePeriod`, `triggers/procedures.ts`), what waits included, so no reader has to hide any and none starts a Job. The key and time of each item stay, read by dedup alone. Whatever records on a trigger holds its row, as the opening does, so nothing slips in between:
  what a call under way or a late delivery records after is the workspace's, as any later one (a poll opened between two of its pages counts and lists what came after alone), so its owner's account may have been read a moment before they opened it. The Audit's rows stay: once the trigger is open, who reads the Audit learns that its polls ran and its deliveries came, when, how many items and how big, never what. Its owner reads that before opening it, that everything it collected while private is deleted, what arrives until the change is applied included, what waits now, and how many table changes wait and will start Jobs of the workspace, in the trigger's form and on the card of a proposal that would open it (`itemDrops`, `triggers/drops.ts`), which tells a Job neither. What the approver accepts is that sentence, not a count: more by then refuses nothing. Their approval
  carries the kinds its card named (what waits, its poll history, table changes), as their page sent them, none from a page that sent none; the approved change is refused, checked with the trigger held, when a kind they don't name would go, so nothing goes of a kind they weren't told of. A poll of a private account taken over through a proposal drops what waits by the same rule, its card giving the count alone. The use ends as the trigger changes owner, as it polls another account or as its owner leaves the workspace, and it is for the private accounts its owner's page showed as they opened it
  (`triggers.private_opened_for`), private or open to the workspace: the page, or the answer to a proposal whose card shows them, sends each tool with the id of the sign-in it showed (`accounts`),
  and what is stored, read with the trigger held, is those still that person's connected sign-in, on a tool the trigger's agent has then, in place of whatever was stored before (`privateUseAfter`). An account that took the place of the one shown before the save or the apply (another one connected, the tool's address changed, its person gone and back) is stored for none. So a tool a colleague gives the agent while the page is open, or gives back later, needs allowing again, and an opening that names none is for none, whatever the trigger was for before and even with the access it had. An agent can't name any. Giving an agent its first private tool makes the giver's triggers on it private and opens none.
  A trigger's Job, and a consult under it, also needs the trigger's agent to have the tool at the call, read with the opening in one statement (`ownTrigger`). That is checked at each call, poll and delivery's Job, against the sign-in there is then (`covers`), so an account that ended doesn't come back with a tool given back, nor does the opening grow with what the agent is given
  later: an account connected in place of an ended one is used by a trigger only once its owner allows it again (`triggers.allowAccount`), and so is any on a tool the agent was given since, the first its owner ever connects there included: allowing the agent on an account, in a chat or the Inbox, doesn't allow the trigger, whose form tells its owner alone which tools it runs without. Allowed before its owner ever connected one, a trigger names no account there and uses none: the first they connect waits for them as any other.
  An ended sign-in leaves a row that says only that this person had one on this tool, with the agents they removed from it, under an id nothing allowed names; it holds no token nor account, and goes with the person or the tool.

  The same rule covers a Stem conversation in an AI app they connected, but no private account is reachable there yet: the app's endpoint (`/mcp`) offers no
  installed tool and no consult.

  Everything else gets none: a shared conversation and what it consulted, a workflow at any step, a page's button or code, a Job or a poll of any
  other trigger, and someone else's work. With none to use, or none connected, nothing is sent and the call says why: it falls back neither to another person's
  account nor to a shared one. Whether a person has an account there, and whether it works, is told to a Job only in that person's own work, but that a refused call or a skipped poll of a trigger they own, opened to it or not, says when they have none that works, and how to connect it: any other Job reads how the tool
  stands for the workspace, and so do the setup card and `setup_readiness` of a shared conversation, but for its person. A conversation shared while a call is under way gets neither the result nor the server's words. What the conversation already held is
  shared with it, as anything it says. Someone archived, removed from the workspace or out of the organization has none from the next call on.

  The sealed sign-in opens only for its tool and person: both are in what it is sealed with. A mailbox connected by IMAP may be a private account too:
  the workspace's tool of private mailboxes holds no address and no password, and each person's own address, user and app password are sealed for
  them on their sign-in (`settings_sealed`, `sealMailbox` in `tools/store.ts`), opened only for a call with their sign-in (`connectionTarget`), checked by
  signing in before it is saved, and emptied as the sign-in ends (`endOwn`). Its server is the one the person entered, under the same rules as a
  shared mailbox's (`tools/mail/address.ts`), but that while the person may not set up tools, read at each connection and as it is saved,
  every address of its servers is also checked against every range but the public internet (`publicOnly` in `tools/mail/net.ts`, with the runner's list `PUBLIC_ONLY`): connecting a mailbox never
  reaches further than adding a tool does. It can't be shared as an account: its password is its person's (`tools/own-mailbox.test.ts`). An approval, and an answer remembered for a run, hold only
  for the sign-in they were given with, and only its person may approve a call with it. "Always" isn't offered, as it would be the agent's for everyone.
- **An agent asks a person once before it uses their private account, and each action's Ask or Run applies on top.** The first call asks in their own
  conversation, whatever the agent's settings or remembered answers say. The answer is kept per sign-in and agent (`tool_sign_in_agents`), until the
  person removes the agent or the sign-in ends; another one starts with none, and an agent they removed stays removed on it. One signed in to again in place keeps them, and the use opened on triggers, only when
  it is confirmed to be the same account: by the server's ID token or, for the catalog's Gmail and Microsoft entries, by what Google or Microsoft Graph answers with the token just given (the mailbox's address, the
  user's id, the calendar's owner), asked at a fixed address of that provider, with no scope more. Another account, or one that can't be told, starts with none. What names the account is sealed with
  the sign-in, and is never in a view, a log, a metric or the Audit. An accepted limit: an address its provider gave to someone else since names the same account. Only an answer to a question that said it was the first use counts: never an ordinary
  approval, nor one remembered for the run. A removal uses up, in its transaction, all that was asked or approved for that account and agent, answered or not. A CLI session that
  began while the agent was allowed can't ask: its calls are refused from the removal, or another account, on, and its person's next message there starts one that asks. They alone list the agents they allowed (`tools.allowedAgents`) and remove one
  (`tools.removeAllowedAgent`), never a manager nor a Job: no view names them, and the Audit row of a removal doesn't say which. The Audit does name the agent of each tool
  call, as for any tool, so a manager can tell from it that an agent called a tool of private accounts.

  In a trigger's Job the call is refused and its person asked beside it, once for the agent and the account, in their Inbox (`tools/ask-later.ts`): nobody else who reads the
  Job is told of the question, only their own answer counts, and a no is kept, so no trigger's Job asks again. The Job never waits and the trigger is never paused. What they allow is that
  pair and nothing of the agent's content, which colleagues may change; another tool of private accounts, however the agent came to it, is another pair, asked for only once the trigger is opened for that tool too: until then its calls are refused and nothing is asked.

  A poll is no call of the agent's, and isn't asked about: its owner chose the account and the action it reads, and the page lists its agent with those they allowed. Removing the agent from the account stops its polls there
  too, one under way included: they record nothing until its person allows the agent again.

  An accepted limit: a colleague can edit a shared agent that a person already allowed on their private account, so that it acts differently in that person's own
  chats and in the Jobs of their triggers (changed instructions, a new consult, a rewritten skill or harness). The person sees what it does there, and each action's Ask or Run still applies. A
  private agent narrows this: nobody else changes the agent itself, but it follows the workspace's shared skills, which any member edits, and its harness, which a manager
  does. Such a change isn't refused, and its author isn't told of the agent, as either would tell them that it exists; its owner isn't told of the change either, but reads that they
  still apply, with the skills it uses, as they create it private in its form. A tool that a skill's change adds reaches a private account only once the agent's owner allows it: the agent, at its first call in their own chat, and for a
  trigger of theirs, the trigger then the agent. The change itself stores nothing of what anyone allowed.
- **An account ends with what was under way on it.** Its person disconnects a private account; who connected a shared one disconnects it, and only they or a manager connect it again; a manager removes the tool.
  Another address, transport or client ends them all, and leaving the workspace ends a person's private ones there. A refresh or a flow under way then
  saves nothing, and a call fails. A poll whose sign-in ended or was replaced during its call records nothing and drops its waiting items; a new
  sign-in starts it from the present, and so does another owner of a trigger that polls a private account. On a private account it reads nothing until its owner allows it to use the new one.
- **A Web Push carries the item's kind (an Approval of a trial says so), the name of its agent or workflow when there is one, a count, the newest item's id and the number of items waiting, nothing else.** What
  agents wait on, a Job that failed by itself, and a note a Job left (only for a person who turned notes on, `notification_settings.note`), reach the browsers the item's addressee or the Job's person (`runs.owner_id`) allowed (`push_subscriptions`, from Your profile), as their Notifications settings let them (`notification_settings`), through
  the browser vendor's push service: the payload is exactly `{ text, count, itemId, waiting }`, and a failure's or a note's `tag` (`dispand-failed`, `dispand-note`), `waiting` how many Inbox items wait for the addressee in that
  workspace (a number, which the service worker shows as the app icon's badge; we decided this number may pass through that
  service), `text` a
  sentence saying the kind and, when there is one, the agent or workflow ("Drafting needs your decision.", "Drafting's trial needs your decision. …": we decided a trial's Approval says that what is approved happens for real,
  "Stem's budget is holding its work.", "A Job of Drafting failed.", never the failure's words, "Drafting left you a note.", never the note's words, the same whether the budget is spent or only has too little left for
  the next call: no amount, nor whether one was spent), `itemId` the newest item's opaque id, a failed Job's run id or a note's id (a ULID: its
  creation time and random bits), never a question's text, an answer or a proposal's items. We decided an agent's or workflow's
  name, which the owner may make business-specific, may pass through that service. The payload is
  encrypted to the browser's keys (RFC 8291) and signed with the install's VAPID key, generated
  once and sealed like the other secrets; a subscription's keys are sealed too, and `push.list`
  returns neither them nor its endpoint. The server posts only to an `https://` endpoint the
  addressee subscribed, in production never to its own addresses (the tools' guarded
  fetch), reads only the answer's status and gives up after 15 seconds. Signing out deletes that browser's subscription (`push.unsubscribe` needs only a session, never a workspace, and deletes only the person's own rows),
  another person subscribing the same browser (the same endpoint) replaces it, and one the push
  service answers 404 or 410 for is deleted. The page's only worker is its own service worker
  (`worker-src 'self'`, `/sw.js`), which shows every push, sets the badge to its number, and opens `/inbox?item=<id>` on a
  click. A morning summary's payload is exactly `{ kind: "summary", text, itemId }`: `text` one fixed sentence ("Your morning summary is ready."), `itemId`
  the opaque id of the workspace whose summary it is, which a click opens (`/summary?w=<id>`); it says nothing of what is in it, and goes only to a
  person who asked for it and may still open that workspace (`authorize`, checked before each summary is claimed and sent). The push procedures, the Notifications settings (`notifications.get`, `notifications.update`) and the notes' (`notes.list`, `notes.markRead`) are no tool.
- **A notice e-mail carries the push's sentence, a count and two links, nothing else.** Only where the install gives a mail
  sender (`buildApp`'s `noticeEmail`; a self-hosted install has none, and Your profile offers no e-mail), only to a person who turned
  **E-mail** on, only to their address once it is verified (`user.email_verified`), one e-mail per workspace and at most one an hour for each (`email_sends`,
  claimed before it is sent, so two flushes never both send it; each item once, `email_deliveries`, `email_failure_deliveries` and a note's `emailed_at`):
  the newest item's sentence as its push says it (a name in it as `mailLabel` writes it: letters, digits and spaces, so a member's
  agent name makes no link nor line of its own), how many items wait for the person, a link to the Inbox and one to Your profile to turn it off. Never a question's text, an answer, a proposal, an
  amount, why a Job failed or a note's words. The mail sender sees the person's address and that text.
  A failed Job or a note is mailed only to a person who may read its run when the e-mail is sent (`readableRun`), so reading
  it by e-mail takes access to each restricted item its Job used (`notifications/email-limits.test.ts`).
  A morning summary's e-mail (`notifications/summary.ts`), under the same conditions, is its push's sentence, a link to `/summary` with the workspace's id
  and the one to Your profile: at most one a day in each workspace (`morning_summaries.summarized_on`, claimed the same way), outside the hourly limit.
- A cloud harness's key is sent only to its base URL, which must be `https://` when a key is
  set (plain http only to loopback); listing its models follows no redirect, and a provider's
  error reaches the owner as a short reason, never its body.
  A base URL carries no user name or password (a save that has one is refused: the key has its
  own sealed field), and one an older save kept is never returned: views show the address without
  it, and an update that sends the address back as shown keeps what is stored.
  A harness's runner and base URL are its workspace managers' to set, whoever made it: every
  agent and workflow of the workspace that uses the harness sends its prompts and inputs there,
  the workflows of other members included. The base URL may be loopback or on the deployment's
  own network (a local model server is a supported provider), and model listing and model calls
  go there from the server. **Out of scope:** a manager reaching the server's network through a
  harness's base URL; a deployment that hosts people it doesn't trust with that blocks those
  addresses at its egress.
  A cloud session opens the key at each model call and holds it only for that call: no
  `cloud_sessions` row, event, step error or log carries it, and a failed call ends the step
  with a short reason (refused key, no credit left, rate limit, status code, unreachable host), never the
  provider's body, once a transient failure has been retried within bounds (`retryDelay`). A cloud agent's tool calls (other than `ask_user` and `submit_outputs`, which
  Dispand answers itself) each need the owner's approval, shown whole, but for the actions the
  agent lets run unasked ([agents.md](agents.md)). The owner may remember a decision for the run or, when offered,
  for the agent's future runs. The engine stores it from the server-resolved tool key; no cloud
  caller writes permanent permissions independently. The obsolete session allowance column is
  removed; current permission policy is read at every call.
  A tool's headers go only to its URL, which must be `https://` when it has headers (plain
  http only to loopback) and can't carry a user name and password. A query parameter whose
  name says it holds a secret is sealed with the URL, which is shown as its template
  (`splitSecretUrl`); URLs saved with one in plain before are sealed once, at server start
  (`sealToolUrls`), with their cached listing redacted; an OAuth tool found so stops
  (`reauthorize`) until a manager gives it a URL without one, as an OAuth tool can't hold a secret
  URL. A sealed URL is opened only under the rule a new one is saved under (`https`, or this
  machine), so a plain-http one sealed at start fails closed; a sealed URL's template still showing
  a secret, as a later matcher tells one apart, is narrowed at start too. They are for the server they
  were entered for: changing a tool's origin (scheme, host, port) or its transport drops
  every saved header, and only those given with that change are kept, so the owner enters
  them again for the new address. The cryptography holds it too: a header's AAD also names
  the origin of its tool's URL (`headerAad`), so a header left on a tool pointed at another
  origin doesn't open and is never sent there. Headers sealed before this binding are sealed
  again once, at server start, with the origin their tool calls then (`tools/reseal.ts`); MCP calls follow a redirect only
  within the tool's origin, and a failure reaches the owner as a short reason made by
  Dispand (host, status), never the server's answer as it came: when a listing or a call is refused
  with a status, the reason may quote the message its body gives, as one line of plain text of at
  most 300 characters, attributed to the server, redacted like what it returns (its secret headers,
  URL secrets and the OAuth tokens the connection sent), and never a page nor a message longer than
  4,096 characters. A sign-in's failure quotes nothing, and the Audit keeps only the failure's kind. Whatever the server sends back (action
  names and descriptions, results) has the header values, and each word of them but a scheme
  name, replaced by "••••" before it is stored or shown. The values of `x-mcp-toolsets` and
  `x-mcp-readonly` are settings, not secrets, and aren't replaced; this exempts no other header. **Out of scope:** a server that sends
  them back transformed (encoded, split, reversed): it already holds them, and only the owner
  sees what it returns. A catalog entry that runs on the owner's machine (a runner entry) never
  takes a key in Dispand: the snippet it shows has placeholders, and the key stays in the
  runner's config. Dispand calls the URLs the owner
  enters (a tool acts as whatever account its headers authorize), except, in production, its own
  addresses: loopback, link-local and the subnets of the app's network interfaces (the Compose
  network with PostgreSQL), checked on the address each connection is made to.
  Tool steps call a tool from the server, with its headers, through the same connector and
  rules: an agent never gets a Tool step's tool or its headers, only the outputs a prompt or
  input wires to it. A Tool step runs only the HTTP tools of its run's workspace (looked up by id and
  workspace at each call), and a call cut by a restart is never made again: its step fails.
  An operator with the database and the key can read them (see [`SECURITY.md`](../../SECURITY.md)).
