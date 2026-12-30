# Tools, skills and plugins

- **Tools (MCP servers):** one `tools` table, MCP connector and Settings → Tools serve agents, sessions and Tool steps,
  with a catalog and runner (stdio) tools. A `tools` row (`packages/domain/src/db/schema.ts`) is
  `kind: "http"`: URL, transport (`streamable-http` or `sse`), headers sealed one by one in
  `headers_sealed` (name in lower case → sealed value, AAD `headerAad(id, name, url)`, which names the URL's origin: a header opens only while its
  tool calls the origin it was entered for; `resealToolHeaders` (`tools/reseal.ts`) seals again,
  at server start, a header sealed before that binding, with its tool's origin then), the actions
  of the last listing that succeeded (`ToolAction`: runner-protocol's `McpAction` plus an
  optional `outputSchema`) and `actions_error`, the short reason the last one failed. Names are
  unique case-insensitively per owner. `ToolConnector` (`tools/mcp.ts`, `createMcpConnector`,
  `context.tools`) is the one way to call an MCP server over HTTP: `listActions` (30 s, at most
  200 actions; an action whose schema is over 64 KiB is left out alone, its name kept in
  `tools.actions_left_out` and shown on the tool's page) and `callAction` (5 min; text parts joined, others as
  `[image]`/`[resource <uri>]`: the `text` Tool steps and polls read; an agent reads `agentText`,
  set when it differs: the same with an embedded resource's text after its placeholder (each file cut
  to its share, so what follows it stays), then the structured content as JSON unless a text already says it; each cut at 200,000 characters with "[truncated]" (`agentText`: the
  parts' text first, to half of it at most, then the structured content), NUL and lone
  surrogates made storable), one SDK client (`@modelcontextprotocol/client` v2) per listing or
  call. Its errors are `ToolError`s with a reason made here (host, status), never the server's
  text. Redirects are followed only within the tool's origin. Everything the server sends goes
  through one screen in the connection's `fetch` before the SDK reads a byte of it
  (`tools/inbound.ts`, `screenedFetch`): at most 16 MiB per connection (every response and the
  SSE stream together), and each message (a body read whole whatever its declared type, or an
  event of a stream, told apart with the SDK's own `isJsonContentType`) refused past 100,000 JSON
  values or 200 actions (`inboundProblem`). The screen rewrites nothing; what the SDK returns has
  the tool's header values (but those of `x-mcp-toolsets` and `x-mcp-readonly`, which are
  settings), and each word of them but a scheme name such as `Bearer`, replaced by
  "••••" field by field (`redact`: the server got them and may send them back) before anything
  reads or cuts it. A listing
  reads its pages one by one and stops past 200 actions or 64 pages; requests the server sends
  the client are dropped unanswered (Dispand offers no client capability); connecting
  included, the whole listing or call ends at its deadline or when cancelled. In production the connector's
  fetch is `guardedFetch(ownAddresses())` (`tools/network.ts`): it refuses loopback,
  unspecified and link-local addresses and the subnets of the app's own interfaces (the Compose
  network with PostgreSQL), checked on the addresses the socket connects to; development (and
  e2e) may call loopback fakes. Procedures `tools.*` (`tools/procedures.ts`): `create` saves,
  then lists the actions (a failure is stored as `actionsError`, not refused); `update` (an
  omitted header is kept, `""` removes it; a new URL or transport clears the actions, and any
  change to where or how lists them again); `refresh`; `delete` (refused while an agent, a
  skill package or a workflow's Tool step holds it: `toolHolder`); `list` and `get` give `headerNames`, never values. Headers go only to an
  `https://` URL (plain http only to loopback), and a URL can't carry credentials.
  `toolTarget` (server-only) opens the headers for a call.
  **Sign-in (`tools.auth`):** `none`, `headers` (follows from the headers) or `oauth`. An OAuth
  tool has no headers (they would reach its authorization server too) and no secret URL. The
  connector implements the SDK's `OAuthClientProvider` (`tools/oauth-provider.ts`) over the
  tool's sealed state (`oauth_sealed`, AAD `oauthAad(id)`, `tools/oauth-store.ts`: client
  information and tokens per issuer, the issuer saved last, discovery, the owner's entered
  client, and a flow under way with its `state` and PKCE verifier), each change on the row
  locked; the SDK does discovery (protected-resource metadata from the 401's challenge,
  authorization-server metadata), the client (Dispand's metadata document at
  `<app>/oauth/metadata` when the server supports them and the app's URL is https, else
  registration, else the client id and secret the owner entered), PKCE, the resource indicator,
  the issuer checks and the refresh, every request through the connector's `fetch` (the address
  guard; redirects only within the request's origin, the SDK's rule). Plain columns say what the
  page shows without opening the seal: `oauth_status` (`authorize`, `connected`,
  `reauthorize`), `oauth_client_id` (`enteredClientId` in views), and `oauth_state_hash` (SHA-256 of the flow's `state`).
  `tools.authorize` (any member, but on a shared account someone else connected, below; an entered client, which erases the stored tokens and puts the tool back to `authorize`, a manager's only) starts a flow with fresh discovery and no
  token and returns the authorization URL; `GET /oauth/callback` (`handleToolOAuthCallback`,
  the owner's session) finds the flow by its state's hash among the owner's tools, compares the
  state, uses it up (10 minutes at most), hands the parameters to the transport's `finishAuth`,
  marks the tool `connected` in the write that saves the tokens and lists its actions on a fresh connection; a failure is stored
  as `actionsError`, and leaves the tokens the tool had. A listing or call (`connectionTarget`) of a tool not `connected` fails
  before any request; one whose refresh is refused (its tokens discarded, or none to refresh
  with) marks the tool `reauthorize` and fails with that reason, and never starts a flow; one the
  server refuses for more scope (`403 insufficient_scope`) fails alone, the tool still `connected`; tokens
  another connection rotated meanwhile are kept. Tokens are redacted from what the server sends
  back, with the client secrets. Only over https (or loopback), like headers. The entered
  client is bound to the issuer it is first used with (another issuer refuses the flow). The
  store (`oauthStore`) is bound to the tool's URL and transport as the flow or call found them:
  pointed elsewhere meanwhile, it reads and writes nothing, and the callback connects nothing. It
  is bound to its sign-in the same way: the sealed state has the sign-in's id (`signIn`), another one
  once a callback saves tokens or a client is entered or removed (`newSignIn`, which also drops a flow
  not finished) or the tool starts over (`noSignIn`: pointed elsewhere, or back to OAuth). A refresh, a call or a flow that started with
  another sign-in reads and writes nothing, and marks nothing `reauthorize`; a listing or call then fails there
  (`tools.fail.signInEnded`), so it never goes on without a token. A listing
  saves neither its actions nor its failure once the tool is pointed elsewhere, given other headers or signed in otherwise, and a call is
  refused when that happened since its caller read the tool (`sameTool`). A
  token endpoint's refusal (any status) is reduced to its error code (`bareTokenErrors`, after
  the connection's screen) before the SDK, which logs the description, reads it; an OAuth
  connection's requests are https only but to loopback (`httpsOnly`). Refreshes of one tool run
  one after the other in the process (a refresh token is used once), each with the tokens the
  last one saved; a connection gives its turn back as it ends, or, when it had sent a refresh,
  once that one is saved or fails (30 s at most), so no other sends the same token meanwhile (a turn that
  comes after the connection ended is given back at once, and that attempt stops). Telemetry: `tool.oauth.<step>` spans and
  `dispand.tool.oauth` (step, result), also for a disconnection, a sharing and the removal of an allowed agent (`signInChange`, which logs them). Settings → Tools
  (`_app.settings.tools.tsx`, `ToolSheet.tsx`) lists the tools, adds and edits them (header
  values are password fields, shown as "Set" once stored) and shows each action's parameters.
  A page may be open since before someone else's save, so a save sends only what its person
  changed, and what touches the address or the sign-in (a header, the URL, an OAuth client, a
  catalog entry's key, the plugin's URL put back) goes with the tool's `reviewed`: a hash of the
  address, the sealed headers and URL and the sign-in, then the OAuth client id. Changed since,
  the save is refused (`tools.changed`, compared with the row locked by `unchangedSince`) and the
  page is to be opened again; a key or a client typed before the tool was read again with another
  `reviewed` is cleared, never sent for what it has become. A caller that sends no `reviewed` is not
  compared, and a new secret for the same client id isn't told apart. A client is saved before its
  sign-in: one that fails answers with the `reviewed` of that save, for the same page to go on.
  Its "Sign-in" picks headers or OAuth; an OAuth tool's sheet (`ToolSignIn.tsx`) says connected,
  not connected yet or re-authorize, offers Connect or Re-authorize (`tools.authorize`, then the
  browser leaves for the server's sign-in and the callback brings it back to
  `/settings/tools?tool=<id>`, which opens the tool's sheet) and the client id and secret a
  server may give, the secret never shown again.
  **Whose account (`tools.sign_in_mode`):** an account is a connection on a tool. `shared` (the default) is the one sign-in above, for everyone,
  so several accounts of one catalog entry are several shared tools, each with its name, its sealed sign-in and its permissions on each agent;
  `private`, an OAuth tool's only, has every person connect their own account. A tool is made one or the other for good: nothing
  switches it, and a private one never leaves OAuth (`tools.update` refuses it). A workspace has one private tool per catalog entry, or per address and
  transport of a tool not from the catalog (`tools_private_idx`). A person's sign-in is a row of
  `tool_sign_ins` (one per tool and person): its sealed state, status and state hash, as the tool's columns. The seal's AAD (`oauthAad(toolId, userId)`) names
  the tool and the person, so a state copied to another person's row doesn't open. The client a manager
  entered stays in the tool's own sealed state, with the server it is bound to; a person's row has only what
  their sign-in gave (a registered client, tokens). `personStore` is `oauthStore` over that row: the same
  binding to the tool's target and to the sign-in it read, and a refresh turn per tool and person.
  Any member connects an account on a server the workspace has a tool of already (`tools.connect`, given that tool's id; a new kind of tool is a manager's to add,
  and the caller names no address or client): a private one goes on that server's private tool, made the first time (every tool of the server
  locked, so two first accounts at once make one); a shared one is a new shared tool with the name they give, on no agent until given to one. The
  new tool (`toolLike`) has the first one's address, transport and entered client, and its catalog entry's actions and defaults, or no action until
  one is listed. The entry, the actions turned off and those polls may read are the first one's. A sign-in that can't start leaves no tool made for it. The callback finishes either as below.
  A shared account its person began and never finished (theirs by `owner_id`, `authorize`, no `signed_in_at`) is taken up again by `tools.connect` with the
  same name on the same server, and is theirs to delete (`tools.deleteMine`; any other tool is for who sets up tools, `tools.delete`).
  Who may use a shared account goes through the one access check, kind `account` (`tools.access`, `tools/access.ts`): Workspace, everyone's
  use, or Custom, its list's (not offered yet: the column's check allows Workspace alone). Never Private: one's own account is a sign-in on the
  server's tool of private accounts, whose access, as a runner's or a plugin's tool, never changes (`fixedAccount`). Every list and lookup of a
  tool reads only accounts the caller can use (`openAccount`), and so do search, the Stuck group, setup cards, proposals, drafts, the review and
  pages; the Audit holds back the name of one they can't use, deleted since too when its `tool.deleted` says `custom`. Putting one newly on an
  agent or a skill takes its use; one it has already stays. Changing it takes its use and Set up tools; renaming a shared one alone, also
  having connected it or owning it (`editsAccount`): where its calls go and with which credentials stays with Set up tools. Deleting it takes
  Set up tools, as `tools.closed` lists for them the accounts they can't use, unnamed.
  Signing in again takes its use too, and stays as below: stricter than the use alone, as a new sign-in replaces the account everyone uses.
  At each use, the person the work is for must use it (`usableFor`): a run's person (`runs.owner_id`, with its limits), a poll's trigger's
  owner; Stem only one open to everyone, until it acts for the person chatting. A session isn't offered one they can't use, a call of one
  (a Tool step's, one from an earlier list) is refused with "The person this work runs for can't use one of its tool accounts.", and a poll
  is skipped with it, read in its workspace, never under SYSTEM, until they may again.
  Who signs in on a shared tool (`maySignIn`): a manager, or the member who connected its account, connected still or disconnected since, and only a manager where none is recorded (they were deleted, or it was connected before this was kept).
  Where nobody ever connected one, the member who made the tool, or any member where a manager made it, but while another member's sign-in is under way (`tools.notYourSignIn`). Anyone else is refused, told whom to
  ask: who connected it, by name while they are in the workspace, or a manager (`tools.askToReconnect`, `tools.askManagerToReconnect`). The callback asks again
  in the transaction that saves the tokens: a person removed from the workspace, or a manager no more, meanwhile connects nothing.
  `tools.authorize` then starts the caller's own sign-in, the callback finds its flow in either table, and
  `tools.disconnectMine` ends the caller's own row alone. On a shared tool it ends the account for the person who connected it (`tools.connected_by`, set by the
  callback or as they shared it, kept as they disconnect it, null once another address or client ends the sign-in or they are deleted) and for nobody else: the tool stays, on its agents too, with its client; a manager renames
  or removes it (`tools.update`, `tools.delete`). `tools.shareMine` makes the caller's private account a shared tool with the name they give, in one transaction: a new tool (`toolLike`),
  their tokens sealed for it, them as `connected_by`, and their private sign-in ended. It waits for a refresh of theirs under way (`refreshTurn`), whose
  new tokens it would lose, and nobody else can share their account. A failed sign-in
  is said to nobody else: nothing of it goes in the tool's `actionsError`. The callback keeps its reason in the person's sealed state (`failed`)
  and brings them to the tool's page, where `mine.error` gives it to them alone (null to a Job, whose conversation others may read), until
  they start another sign-in or a listing of theirs works; a listing of theirs that fails leaves its reason there too. Another address, transport or client ends every person's
  sign-in with the tool's. A person's sign-ins in a workspace end
  as they lose it (`endPersonSignIns`), with the agents they removed and the use they opened on their triggers, and their rows go with the person. Whatever ends or replaces one goes through `endOwn` or `replaceOwn` (`tools/oauth-store.ts`), which end what was asked about it
  and give its row another id, so that no trigger opened for the last one is for this one (`covers`, `runners/grants.ts`), and keep the agents they removed. An ended one's row stays without its sealed state (`authorize`) until they
  connect again, under the same id, as a first one keeps the id its flow began with: no page shows either before it is connected, and naming it then allows nothing (`usedNow`, `triggers/private-use.ts`).
  An agent's deletion and the end of a sign-in take the rows of the two in one order (`lockSignInAgents`, `engine/step-rows.ts`), then what was asked about them, by id and once for all the sign-ins (`endAskedApart`, `tools/ask-later.ts`).
  A person's answer to one of those holds their sign-in before the question, as the end of a sign-in does (`lockAsker`, `engine/question-flow.ts`).
  One made again in place (no disconnection) is the same one, its agents, opened triggers and creation time kept (so its polls go on from where they were), only when the account is confirmed to be the same; to another account, or
  where nothing tells, it is replaced (`replaceOwn`). `mine.renewed` (`kept` or `ended`) has the page say which. The account is what the server's ID token names (`accountOf`) or, for the catalog's Gmail and
  Microsoft entries, whose sign-ins ask for no ID token, what their provider answers to the scopes they already have (`accountAt`): the mailbox's address, the Graph user's id, and for the
  calendar, which can't read the user, its owner's address. It is asked once, as the callback has the tokens (`dispand.tool.oauth`, step `account`), and sealed with them; a refresh neither asks nor changes it, and a shared account's is never asked.
  A sign-in that ends with its person's access (removed from a workspace or the organization, deleted, left Read-only, or an owner who hands the
  organization over and keeps no role there) is also revoked at its provider (`tools/grants.ts`), after the commit that ended it: its sealed state,
  read in that transaction, is opened in memory only, and its refresh token sent to the revocation endpoint its issuer's metadata names (RFC 7009),
  as its client, through the connector's network policy, within 5 seconds (`ToolConnector.revoke`). Revoking may end the whole grant of that
  account, for every client of the same project (Google's does), so it is sent only when no other live sign-in, in any workspace of any
  organization, may be the same grant: each sign-in's `oauth_grant` holds digests of its issuer and account keyed by the install's secret key,
  with the kind of id the account was told in (an ID token's subject, an address, another id), or of its issuer alone when its account isn't
  known (`none` without tokens; `grantOf`), and the check reads only whether such a value exists, under SYSTEM. Each ended credential is
  sent once. One whose account isn't known, or was told in another kind of id, one not read since the column came (null, until `markOAuthGrants` at start-up), or one under another
  key keeps it from being sent. The digest never leaves the database: no answer, Audit entry, export or archive holds it. Microsoft's sign-in names no
  endpoint. `dispand.tool.revocations` (result: `revoked`, `shared`, `unknown`, `no-endpoint`, `failed`) counts each; nothing of the token or the
  provider's answer is logged.
  The action list stays the tool's, from its catalog entry or a manager's `tools.refresh`: what a server lists may depend on the
  account, and every member and agent reads the list. A listing (`refreshOwn`) takes the sign-in of whoever asks (`tools.refresh`, or the
  sign-in just made) and checks that it works: why it failed, a sign-in to make first included, is refused to them (`tools.refresh`),
  never stored in the tool's `actionsError`; after the callback, the log has its kind alone. A
  member's listing, and anyone's at the callback, writes nothing on the tool's row. A manager's `tools.refresh` stores theirs as a shared tool's (it
  replaces the list, and ends the Runs of what it drops) and answers `storedFromMine: true`; a page can say so beforehand, from `signInMode` and
  `people`, which only a manager is given. The write's transaction reads again that the sign-in is still the one that listed and that its person
  manages the workspace: ended or changed meanwhile, nothing is stored.
  Where the sign-in on a tool of private accounts stands has two levels (`oauthStatusOf` and `signInOf`, `tools/catalog.ts`). For the workspace (Stem's review), it is set up once
  its client is in place, whoever is connected: entered or the install's for Google and Microsoft, which register none; any other server is
  taken to register one. For a person (`mine`: the `signIn` and `oauthStatus` of the tool's view, the setup card's step for the
  conversation's person, and `setup_readiness`'s; in a conversation they shared, for them alone: anyone else, and the Job, are told how it stands for the workspace, and their sign-in wakes no one), it is then their own sign-in: the step clears, and wakes the agent, as they connect, never as a manager enters the client.
  A person picks the mode (`tools.create`, `installFromCatalog`): what an agent may propose names none.
  **What a call may have changed is recorded around it** (`tools/effects.ts`, `tool_effects`): a Job's call of an action not
  marked read-only (one nobody can classify counts as changing) gets a row in its Job's workspace, `calling`, committed before
  the call goes out, then `done` or `failed` once its server answered, or `uncertain` when no answer came to go by: sent and then
  timed out, cut or its connection lost, an answer too large to read, a 5xx, or a server Dispand runs saying it couldn't confirm (Graph's writes, `_meta`
  `dispand/unanswered`, `ToolResult.unanswered`). A row holds no input: only a fingerprint of the tool, the action and the
  arguments, keyed with the install's secret (`SecretBox.fingerprint`), so the same call is told again without the row saying
  what it sent. Its `connection` is the process's (`CloudRunner.connection`): one process alone on its database takes every
  row still `calling` as `uncertain` as it starts (`Engine.recover`); processes that share one (a `PlaceGate`) leave that to
  their embedder, for a process that is gone (`uncertainCallsOf`, as `releaseReservationsOf`). Each `uncertain` one leaves an
  Audit row (`tool.uncertain`: the Job, the tool and the action) in the same transaction, and a line on its Job's page (`uncertain`
  in `runs.get`); one made with a person's private account (`own_user_id`) is on the page for them alone, as its result was. Rows
  go with their Job's record. A poll's calls, and a runner's own tools, get none.
  **An `uncertain` call is neither redone nor taken as done** (`tools/effect-settling.ts`): the same call (same fingerprint) of the
  same Job is refused while one is `uncertain` or `declined`, or the same call is under way (`calling`), checked under the Job's advisory lock where the row is written
  (`startEffect`), with words that say how to settle it. The agent reads a notice with the call's id and calls `settle_call`
  (every Job has it): `happened` or `didNotHappen` settle it (`happened`, `notHappened`), and never block again (the agent decides
  then); `cannotTell` asks a person (`askAboutEffect`, a Question apart from the run, routed by `firstHop` and moved on as any
  routed one: "It happened", "It didn't happen: do it again", "Don't do it again"). "Do it again" lets the call out through its
  normal path, approval included, and a second lost answer blocks it again. An agent with no `settle_call` (a workflow run's
  session) has its person asked at once. With nobody to ask, or nobody left, it is `declined` by nobody: refused, until the
  agent's own `settle_call` says what it found; a person's "don't" stands. A Tool step whose call is `uncertain` waits on its
  Question, on the step (the step and its run `waiting`); "do it again" sets it `pending`, and anything else fails it saying why.
  Its call made again goes only where the one it repeats went: the row keeps a keyed mark of the address, the headers and the
  account its sign-in names after the input's fingerprint (`targetMark`; not the tokens, so a refresh or signing in again as the
  same account keeps it), and `startEffect` compares them at use. Another address or account refuses it, makes the call it repeats
  `uncertain` again, and asks again with only "It happened" and "Don't do it again";
  at a restart, one whose record is `calling` or `uncertain` waits the same, and one `done` fails saying it was carried out. A
  cloud agent's call cut by a restart is answered from its record (`cutCallText`, by `call_id`). Each settling leaves a
  `tool.settled` Audit row (the tool, the action, the outcome and who said so), and the Job page's line follows live
  (`Engine.effectsChanged`, an `effects` event of `runs.stream`). The Question's options are English for now. Who may be told of
  a call and settle it is one rule, `mayKnow` (`tools/effects.ts`): one made with a person's private account is theirs alone
  (nobody's while they are away or once they are gone), any other whoever reads its Job. The Job page's line and Questions and
  their stream events (`askedAboutOthers`), who is asked, whose answer settles it, `settle_call` (whose agent stands for that
  person until the Job is shared) and an import (its Question held for them) all read it.
  **Which sign-in a call uses** is one choice, `signInFor(db, tool, work)` (`tools/sign-in-for.ts`), read at each call: every
  `InstalledTools.call` says whose work it is (`Work`: a run and the agent calling, or a poll's trigger), and `connectionTarget`
  and `toolMark` take what it chose. `shared`: the tool's own. `private`: the row of the person whose own, private work the run is
  (`ownWork`, `runners/grants.ts`: their unshared conversation, a connected AI app's Stem one included, or a consult whose whole chain is
  theirs, up to one; or a Job of a trigger they own and opened that use of (`ownTrigger`), by itself or by hand by them, with what it consults. The AI app's endpoint, `connector/mcp.ts`, offers no installed tool and no consult yet, so no private account is reached from there), while they may open the workspace (`authorize`); else none, with a stored sentence saying why
  (`tools.fail.own*`), and nothing is sent: a shared conversation and what it consulted, a workflow at any step, a page's code, the Job of
  any other trigger or of one someone else pressed, someone with no sign-in. A trigger's Job or poll whose owner has none that works says that one, whether they opened that use or not (`ownedTrigger`): what is wanted first is to connect it. A poll's own call reads with its trigger's owner's, under the same condition, and asks nothing first: its owner chose what it reads. Never another person's, nor a shared account. A conversation shared while a call is under way gets neither its
  result nor the server's words, only that the action may have been carried out (`tools.fail.ownSharedDuring`). A poll with none to use is recorded `skipped` with that sentence. A sign-in made
  again is a new row id, so an approval's mark, an answer remembered for the run (`ToolSubject.signIn`; "always" isn't
  offered, as it would be the agent's for everyone) and an approval someone else gave (`takeApproval`, `approvedBy`) never
  cover it. `tools/call-sites.test.ts` lists every caller. `tools.get` and `list` give `signInMode`, `mine` (the caller's own
  status, or null; to a Job, only in its person's own, private work, `ownWork`: any other is told how the tool stands for the workspace) and, to a manager only, `people`: each member's name and whether they are
  connected, never to a Job. `connectedByMe` says whether the reader connected the shared account it has, so is the one to disconnect it.
  **An agent asks before its first call with a person's private account**, whatever its settings or remembered answers say: `tool_sign_in_agents` keeps
  the agents they allowed, one row per sign-in and agent (`keepApproved`, in the transaction that uses the approval up, before the call goes). While an agent has none, `signInFor` says `asks`: that tool alone then
  asks as a steered Job's tools do (nothing unasked, no "always"), in what a session lists and at the call, and the question's `about.note` says why. The row stands,
  whatever changes of the agent, until its person removes it or their sign-in ends; another one has none. Each action's Ask or Run applies on top.
  A CLI session under way when they allow it still prompts for the actions set to run, as for any permission loosened meanwhile: the next session doesn't.
  One begun before its person connected an account prompts too, so it can ask once they have. One begun with those actions running unasked never prompts: once its
  person removes the agent, ends the account or connects it anew, its calls are refused, saying so, and their next message there starts a new session, as a sharing does (`renewChats`).
  `tools.allowedAgents` lists the caller's own on a tool, and the agents whose triggers' polls read their account though nobody was asked about them, and `tools.removeAllowedAgent` removes one, for that person alone, never a Job: the tool's view names none, and
  the Audit row of a removal, which managers read, says no agent (`operation` `agent-removed`).
  While it asks, only an unused answer to a question that carried that note allows a call (`takeApproval`, `approvedBy`): never an ordinary approval, nor one remembered for the
  run. A removal uses up every question of that sign-in and agent, answered or not, in its transaction, so nothing asked or approved before it allows anything after.
  **In a trigger's Job the question is asked apart** (`tools/ask-later.ts`; `ownWork` says `fired`, `SignIn` `later`), a button's its owner pressed and what the Job consults included: the
  Job waits for nobody. Its session is given the tool's actions to run unasked, so every call reaches the server, steered Jobs too, and `InstalledTools.call`, where every call
  goes, refuses it, telling the agent to go on without the tool, and asks its person once for the pair (sign-in, agent): a question of the Job with no step or session
  (`questions.apart`), with the action's name and none of its arguments, in their Inbox and told to nobody else who reads the Job. It counts in no run's `waiting`, outlives its Job, never moves
  to someone else, and ends with the sign-in, the agent or a removal. An Allow keeps the pair; a Deny is kept too (`tool_sign_in_agents.declined`) and no trigger's Job asks again, while a chat still does.
  Nothing else of the agent is kept with the answer or compared: its instructions, skills, plugin versions and model change freely.
  **A poll's pair is the trigger and the account** (`triggers.private_opened_by`), and it asks nothing. It calls only actions the tool marks read-only, whatever the workspace lets polls
  read (`onlyReads`, `tools/pollable.ts`), checked as it is saved, the poll on or off (`configChecked`), and at each tick, since a colleague may change what a trigger open to them polls. But a removal is kept (`tool_sign_in_agents.removed`): until its person allows the
  agent again, that agent's polls on the account are `skipped`, one under way records nothing, and then start from the present.
  The tool's list may name an action the person's private account lacks: when a call with it fails, that account's list is read, and
  one that doesn't have it says so in place of the server's words (`tools.fail.ownLacksAction`).
  The catalog (`tools/catalog.ts`) is a code constant: `github`
  (`https://api.githubcopilot.com/mcp/`) and `firecrawl` (`https://mcp.firecrawl.dev/v2/mcp`) are
  HTTP entries whose header templates (`Authorization: Bearer {token}`) are filled from the
  owner's settings; `tavily` is an OAuth entry whose authorization server registers
  Dispand (`client: "registers"`), and `exa` an open server (keyless, rate-limited); both declare their actions as asking, so every search asks; `fetch` (`uvx mcp-server-fetch`) and `brave-search`
  (`npx -y @brave/brave-search-mcp-server`, `BRAVE_API_KEY`) are runner entries. `tools.catalog`
  searches names and descriptions; `tools.installFromCatalog` creates an HTTP tool through the
  same `createTool` as `tools.create` (with `catalog_id`), or returns, for a runner entry, the
  `mcpServers` snippet for the runner's config with `"<your key>"` placeholders (no value is
  sent or stored). Settings → Tools
  has "Browse catalog" (`ToolCatalog.tsx`).
  Each HTTP entry declares its `actions` (name, description, read-only, pollable, and whether it
  asks before use by default; its `unasked` and `pollable` are derived from them by `http()`;
  an action the entry doesn't declare asks, whatever the server's `readOnlyHint`),
  and a tool made from it starts with them (`declaredActions`) until a listing succeeds and
  replaces them. `tools.addFromCatalog({ catalogId, name? })`, the grant tool
  `tools_add_from_catalog` (it creates a tool, so an item may name it with `{ "$item": n }`),
  adds an HTTP entry's tool with no header value; its zod schema refuses a runner entry with its
  snippet, so the refusal comes when proposed. `tools_catalog` is a `configure` read.
  `signInOf(row)` derives `signIn`: `needed` for an HTTP catalog entry with settings and no
  header, or an OAuth tool not connected; `connected`; or `none`. `tools.get`/`list` give it with
  `signInPath` (`/settings/tools?tool=<id>`). `connectionTarget` refuses a tool that needs
  sign-in before any request, so nothing lists or calls it, and the scheduler records such a
  poll `skipped` with "needs sign-in" at claim and again before the call (`pollProblem`, which
  also gates a trigger's creation, doesn't look at it: a poll trigger is made before the
  sign-in). The tool's sheet shows the entry's settings (`CatalogSettings.tsx`), saved by
  `tools.fillSettings` (owner only, not a tool), which seals them as the entry's headers and
  lists the actions. An agent's text links to a tool's page with its `signInPath`: `AgentText`
  navigates in the app for a path with one leading `/` and no `.` or `..` segment (`isAppPath`);
  every other link stays a button that opens a new tab.
  The mail entries (`docs/services/`): `gmail` is an OAuth HTTP entry for Google's hosted Gmail
  server, whose `oauth` (scopes, authorization parameters and `client`: `registers` when the
  vendor's authorization server registers Dispand or reads its metadata document, `own` when the
  owner must enter a client, `google` or `microsoft` for that vendor's client the install provides,
  which `providedClass` offers only to such an entry at its address, each class its own vendor's
  client; the install text says which) goes into the tool's `ToolTarget`
  (`oauthRequest`, while `catalog_id` names it): `tools.authorize` then starts the flow with the
  SDK's `auth` at once (the server lists its actions without a token), asking for those scopes
  instead of the metadata's whole list, with `access_type=offline`; `gmail-runner`
  (`@artymclabin/gmail-mcp`) and `microsoft-365` (`@softeria/ms-365-mcp-server`, mail actions
  only) are runner entries, pinned. `google-calendar`, `google-drive`, `google-docs` and `google-sheets` are
  OAuth HTTP entries for Google's other hosted Workspace servers, as `gmail` (`client: "google"`,
  `docs/services/google-workspace.md`); their actions are those servers' listings, which answer
  without a token (`evidence`), and Drive's poll preset reads files created since the last poll. `notion` and `linear` register Dispand (`client: "registers"`);
  `slack` needs the owner's own internal Slack app (`client: "own"`, `docs/services/slack.md`).
  Notion and Linear declare the reads their signed-in listings mark (`SIGNED_IN_LISTING`); Slack its documented names, all asking. `hubspot` and
  `asana` need the owner's own client; `airtable`, `clickup`, `monday` and `todoist` register
  Dispand. Asana, ClickUp, monday.com and Todoist declare the reads their vendors mark (`evidence`:
  Asana's and ClickUp's tool references, monday.com's signed-in listing, Todoist's server source at a commit);
  HubSpot and Airtable declare their documented names, all asking. An entry with no scope (`hubspot`, `monday`: the server decides)
  sends none, in its registration or its authorization request. `stripe`, `intercom`,
  `intercom-eu` (Intercom's EU region: its own address and authorization server) and `zapier`
  register Dispand; Stripe declares the five tools its docs describe as reading only, Intercom the
  two Fin Operator reads its annotation table marks, Zapier the reads its signed-in listing marks but `execute_zapier_read_action`, which asks. `gitlab`, `sentry` and `supabase`
  register Dispand; `supabase`'s address carries `?read_only=true` (SQL as a read-only Postgres
  user), and `context7` is an open server (keyless, rate-limited). Sentry and Supabase declare the
  reads their sources mark, at a commit; Context7 its listing's two, both asking (each takes the agent's question). Rank 15: `salesforce` (its read-only
  `platform/sobject-reads` server), `dropbox`, `box`, `zoom` and `docusign` need the owner's own
  client; `calendly` and `fireflies` register Dispand. Box and Fireflies declare the
  reads their vendors mark; the others declare their documented names, all asking. An entry Dispand serves itself is marked `inProcess`: its address may use a scheme of its own, and its reads need no `evidence`. A runner entry's
  `server.sandbox` (the `browser` entry: Microsoft's Playwright MCP image by digest) goes into its snippet as is: the runner runs
  it in a worker of its own (the runner's `sandbox.image`, docs/security/sessions.md); the digest's only home is the entry, and
  a new one reaches a runner when its owner pastes the new snippet and restarts. An entry may name `unasked` (the actions that run unasked when
  a person gives the tool to an agent, `defaultUnasked`; every other action asks, whatever the server says),
  `pollable` (written to `tools.pollable` at install) and `poll`, a poll trigger's preset that the
  trigger sheet fills in when the tool is picked. A runner tool created from the catalog's "Pick
  the runner" carries its `catalog_id` (`tools.create` takes a runner entry's id). A tool pointed
  at another URL, transport or runner tool loses its `catalog_id`.
- **Skills:** a skill package (`skill_packages`, a workspace's) holds one or more skills, a folder
  each with its `SKILL.md` (YAML frontmatter `name`, equal to the folder, and `description`), and
  their files (`skill_files`, `bytea`, keyed by package and `<skill>/<path>`); `skills` lists each
  package's skills. `validatePackage` (`packages/domain/src/skills/package.ts`, pure) is the one
  check every way in goes through: every path passes `isSafeRelativePath`
  (`packages/runner-protocol/src/paths.ts`, shared with the runner, which will write the files
  under its session folder: relative POSIX, no empty, `.` or `..` segment, no `\`, control
  character, `.claude` or `.mcp.json` segment, 255 characters and 10 segments at most), no two
  paths collide (case ignored), and a package is at most 500 files, 2 MiB per file and 8 MiB in
  all. `skills.create`/`update` make a user-made package of one skill named like it from a name,
  description, Markdown instructions (written as `SKILL.md`) and files (base64); an update without
  `files` keeps the stored ones. A plugin's package (`plugin_id`, from plugin installs) is
  read-only: update and delete are `FORBIDDEN`; it shows "From plugin X". So is the built-in
  platform skill (`built_in`, shown "Built in"), whose name no other package may take. `requiredToolIds` must be the workspace's tools
  (`NOT_FOUND` otherwise); they are kept as rows of `skill_package_tools`, each once and listed by
  id, gone with the package or with the tool (a person's delete of a tool a package requires is
  refused; a plugin's removal deletes its tools' rows first). Settings › Skills lists the
  packages (a row expands to its skills) and edits user-made ones in a sheet. Skills and plugins are the workspace's
  and its agents', never a runner's: a runner receives a package or a plugin's native revision only while a live
  session on it holds it (`sessionHolds` in `engine/tooling.ts`, what the start mounts), checked at each fetch, so a
  chat's skills and plugins never stop it from switching to a harness on another runner (a runner-bound
  tool still may, `engine/chat-selection.ts`). It keeps its agent's skills there, and its granted plugins
  run whole only on a container runner.
- **Plugins:** Settings › Plugins has Discover (every marketplace's entries, searchable, and the
  Marketplaces list: add any by `https://` Git URL or GitHub `owner/repo`, sync, last error) and Installed. A marketplace
  (`marketplaces`, a workspace's; `claude-plugins-official` and `anthropics/skills` are built in,
  seeded at setup and by migration 0017, not removable) is a Git repository with a
  `.claude-plugin/marketplace.json`; a sync (`plugins/git.ts` `fetchGit`, then
  `marketplace.ts` `parseMarketplace`) stores its entries, and a failed one keeps them and stores
  `sync_error`. An entry's source is a path in the marketplace's repository, or a Git repository
  (`github`, `url`, `git-subdir`, with its `ref`/`sha`); any other is unsupported, with its reason.
  `plugins.preview` fetches the entry and reads it (`read-plugin.ts` `readPlugin`, pure over the
  checkout, links never followed; `plugins/fs.ts` holds what both layouts share: the root, the
  read's budget, regular files and skill folders). A plugin with a root `plugin.json` is read in
  the Agent Plugins 1.0.0 layout (`standard.ts` `readStandardPlugin`, `plugins.layout =
  'standard'`). A schema-less root object beside a named `.claude-plugin/plugin.json` instead uses the Claude loader; explicit schemas retain strict validation: `plugin.json`'s `$schema` must be the 1.0.0 id (schemas
  are known by id, never fetched), its closed fields are checked (an unknown one is listed and
  ignored, as is an `extensions` that isn't an object; any other violation rejects the plugin);
  skills are the immediate folders of `skills/` holding a regular `SKILL.md`; MCP servers come
  from `mcp.json` only, checked whole (its `$schema` the same version, else no server is read)
  then entry by entry (closed `stdio`, `streamable-http` and `sse` variants, a `./` or bare
  command, a contained `cwd`, no `PLUGIN_ROOT`/`PLUGIN_DATA` in `env`, an https URL unless
  loopback, valid headers, none holding `${…}`). Of the extension namespaces, only `com.dispand`
  is read (its manifest key may hold a `description`, nothing else), and neither is a marketplace
  entry's `skills` or manifest. Its definitions (`definitions.ts` `readDefinitions`) are files
  under `com.dispand/`: `primitives/*.json` (a table: `fields.create`'s input with the referenced
  table's name for its id, the primitive flag and a parent naming one of its reference fields,
  whose table must be a primitive of the plugin), `agents/*.md` (frontmatter `name`,
  `description`, a `harness` kind hint, the plugin's `skills`, `tools` as `mcp.json` names or
  `catalog:<id>`, `bundles`, `tables` by name or `all`, `consults` of its other agents,
  `selfLearning`; the body is the system prompt) and `triggers/*.json` (`triggers.create`'s
  input with its agent's definition name, a primitive trigger's table and fields by name, a
  poll's `server` or `catalog` for its tool). Each is a regular file of at most 2 MiB (100 of
  each kind), parsed with a Zod schema built from its procedure's input, and checked against
  the plugin: a skill, server, catalog entry, agent or parent it names must exist. A table it
  names that the plugin doesn't define is left to the setup to find in the workspace. A bad
  definition, or one naming a skipped definition, is listed as not imported alone. Otherwise the Claude plugin layout is read:
  skills (`entry.skills`, else `skills/*`), MCP servers
  (`.mcp.json`, the manifest's `mcpServers`), agents (`agents/*.md`) and what is never imported
  (hooks, commands, `bin/`, servers running `${CLAUDE_PLUGIN_ROOT}`, links, files a skill can't
  hold, skills `validatePackage` refuses). `plugins.install` stores the plugin (`plugins`: url,
  sha, what it offered, its definitions (`plugins.definitions`, migration 0061), what wasn't
  imported; a plugin with definitions installs with nothing else ticked) and one skill package named after it with
  the ticked skills. That package is the plugin's: `skill_files` holds its files in effect, and
  `skill_file_upstream` (migration 0072) the files as the plugin has them, so a path whose content
  differs is its owner's change, one only in effect a file they added, one only upstream a file
  they removed. The owner changes it file by file (`skills.setFile`, `skills.removeFile`, each
  checking the whole package with `validatePackage`; `skills.readFile` for the editor, whose
  `revision` `setFile` refuses once the package has changed),
  `plugins.update` follows the plugin only for the files the owner left alone (`rebaseFiles`),
  `plugins.resetOverride` with `file:<path>` puts one path back, and its delete is refused like
  any element's. A package kept at uninstall keeps its files in effect and no upstream ones. Ticked HTTP MCP servers become HTTP tools (only as reviewed: the server
  definitions at that commit, else `CONFLICT`; a stdio server that runs a command is refused) and
  ticked agents become a system prompt on the harness the owner picks. An imported agent or tool
  is the plugin's element (`plugin_id`, `plugin_component`): its row also keeps the plugin's
  values of the fields a plugin gives it (`upstream`) and the fields its owner changed
  (`overridden`, migration 0071). `plugins/overrides.ts` owns both: `ELEMENT_FIELDS` classes
  every column of `agents` and `tools` as the plugin's, a local setting (harness, model, headers,
  sign-in, enabled actions) or the system's, and a test fails on an unclassed column;
  `agents.update` and `tools.update` call `overriddenAfter`, so a field that now differs from
  the plugin's value is an override and one written back to it is not; `plugins.update` goes
  through `rebase`, which replaces what the owner left alone and stores the new value under an
  override; `plugins.resetOverride` writes the plugin's value back through the element's own
  update. A plugin's agent or tool isn't deleted on its own (`refuseOwnDelete`), is named inside
  its plugin (`tools_workspace_name_idx` is unique per workspace and plugin; shown as `<plugin>/<name>`,
  `plugins/names.ts`), and what an uninstall keeps becomes its owner's own, with no `upstream`.
  A definition makes nothing
  on install: what is set up from one is the owner's, listed in `plugins.created` (by kind, and
  under `from` by definition key, `primitive:<name>`, `agent:<name>`, `trigger:<name>`), and
  `plugins.list` names it for every plugin and marks each definition whose row still exists.
  `plugins/setup.ts` sets tables up from definitions: `setupItems` turns those picked into
  proposal items (every `tables_create`, then every `fields_create`, then each
  `tables_set_primitive`, with `{ "$item": n }` where an id goes, each parsed by its procedure's
  input through `parseWithRefs`, as a proposal's are). What `created.from` records is reused by
  id while its row exists; a name of one of the plugin's tables never binds by name, and any
  other table name finds the workspace's table or waits (`waiting`). `plugins.setupPreview` shows
  the items through `itemsView` (`proposalView`'s naming) and `plugins.setUp` makes them as the
  owner (`runItemsAsOwner`: each through its procedure with the owner's own context, stopping at
  the first refusal, every id recorded with `recordCreated` in the transaction that makes its row
  (`InitialContext.pluginRecord`), which `recordInPlugin` uses too; span
  `plugins.setup`, metric `dispand.plugins.setups`). Both are owner-only and not tools.
  `plugins.install` takes the same pick as `setup`, in one confirm: the install sheet shows each
  ticked agent definition's rights in words from the definition itself (no plugin row exists yet
  for `itemsView`), and `plugins.preview`'s `reviewed` covers the definitions as well as the MCP
  servers. The pick is turned into items inside the install's transaction, so one it can't make
  (a table naming another plugin table left unticked) installs nothing; the items are made after
  the commit, and one refused leaves the plugin installed, with Set up going on from there.
  Since no items are shown, a setup run from the install (`setupItems(…, fromInstall)`) gives
  every tool on Ask and adds no plugin server the install left unticked (it waits for Set up,
  which shows its address), and a poll of an agent it makes waits (a poll runs its action
  unasked); the sheet lists what was refused or left waiting.
  `npx dispand plugin check` (`apps/cli/src/plugin.ts`) reads a local folder with that same read:
  `checkFolder` (`plugins/check.ts`) calls `readForInstall`, as `readEntry` does on a checkout, and
  sums it up with `componentsOf`, as the preview does. A trigger that `triggers.create` would refuse
  whatever the workspace (`cronProblem`, `tableProblem`, `holdsProblem`, `instructionsProblem`) counts as not imported, and so do
  the skills when they are over a package's caps together (`validatePackage`). It is a
  bundle of its own in the CLI, without the server or the database: the build drops them
  (`apps/cli/plugin-check-bundle.ts`).
  `npx dispand plugin new` (`apps/cli/src/plugin/new.ts`), in the same bundle, copies `examples/law-firm`,
  which the CLI's build ships, under a name the manifest's own rule (`PluginName`) accepts.
  Stem proposes the same install: `plugins_discover`, `plugins_preview` and
  `plugins_list` are `configure` reads, and `plugins_install` is a grant (a proposal item) whose
  input carries `plugins_preview`'s `reviewed` and the `setup` pick. Every install requires
  the token, whatever it picks; from a Job, it also refuses MCP servers, settings, agent files
  and a native install; its setup items run under the Job's context, whose approved item is the approval.
  A tool's `shown` hook runs when an item is proposed: for `plugins_install` it reads the plugin
  again, refuses a token that isn't that read's, and stores the picked agents' rights on the item
  (`ProposalItem.shown`), which `proposalView` returns and `PluginInstallItem` shows. The tool's
  `tables` is the whole workspace, so only a Job on every table proposes it.
  `marketplaces_add` (`marketplaces.add`, a Git marketplace or skill repository, or with
  `kind: "well-known"` a skill site) is a grant too: its `shown` hook resolves the address as the
  add will (`marketplaceUrl`, `wellKnownIndexUrl`) without fetching it, so the Inbox shows the
  address that will be read and an address the add would refuse (not https, credentials) is refused when proposed; its Audit rows
  are about a `marketplace`. Listing, syncing and removing marketplaces stay the owner's.
  What a setup makes is the plugin's from its insert: `runItemsAsOwner` passes
  `context.pluginElement` (a value no input sets) and `tables.create`, `fields.create` and
  `agents.create` write it on the row (`tables.plugin_id`, `plugin_component` and the
  `definition` it was made from; `fields.plugin_field`; an agent's `plugin_id`,
  `plugin_component` and `upstream`; migration 0073). A plugin's table is named inside its
  plugin (`tables_owner_name_idx` is unique per owner and plugin), isn't deleted on its own, and
  a name in a definition that isn't one of the plugin's tables finds only the owner's own.
  Triggers come last, one `triggers_create` each on its agent (made before, or by an item of
  the same setup): a table-change trigger names its table and fields by id, a poll its tool (the
  plugin's server's, or the owner's catalog tool, added by an item when missing). A trigger whose
  agent isn't set up, whose field isn't there yet, or whose poll `pollProblem` would refuse is
  listed in `waiting` instead of stopping the run; a poll on a server this same setup adds waits
  until that tool has listed its actions. A plugin's trigger keeps `plugin_id`,
  `plugin_component`, `upstream` and `overridden` (migration 0074): `triggers.update` records
  overrides of its name, instructions, config, concurrency and rate (on or off is a local
  setting), `triggers.delete` refuses it, and `plugins.resetOverride` takes `kind: "trigger"`.
  Agents come after the tables, one `agents_create` each, on the harness picked: the plugin's
  agent (prompt, description, bundles, self-learning), whose fields the owner overrides as any
  plugin agent's. Its tables resolve as above, else wait; its skills give it
  the plugin's skill package when one is installed in it; its tools are those already added for
  the servers and catalog entries it names, else added by an item placed before the agents: a
  `tools_add_from_catalog` for an HTTP catalog entry, a `plugins_add_server` for one of the
  plugin's HTTP servers (also for the servers picked alone). `plugins.addServer` (`plugins/servers.ts`)
  adds that server through `createTool` with no credentials, only at the URL and transport the
  owner reviewed (the stored components', else `CONFLICT`), records it in `created` under
  `server:<name>`, and refuses a stdio server or one whose URL needs a setting (the install sheet
  adds those). Such a tool reads "needs sign-in" while its listing is refused with a 401 or 403
  (`signInOf`), until the owner enters its headers or signs in on its page; its consults name the agents this setup makes before
  it (`$item`, ordered so a consulted agent comes first) or those the plugin made earlier. A
  missing skill, tool or consult is listed in `waiting` and the agent is made without it.
  `plugins.updatePreview` syncs the marketplace, reads the entry's current commit and returns
  what an update would change (`plugins/update.ts`): for each of the plugin's agents, tools and
  triggers, `planElement` compares the plugin's new values with the ones kept underneath
  (`upstream`), a definition's names resolved to ids as a setup resolves them. A field the owner
  overrode that the plugin changed is a conflict; a field they left alone follows, classed by
  `classify` as `widening` (an agent gains a bundle, a table, a skill, a tool or a consult, or a
  consult stops asking; a tool's URL or transport; a trigger's config, more Jobs at once or an
  hour), `wording` (an agent's name, description or instructions, a tool's name, a trigger's
  instructions, a skill taken off an agent, a skill's files) or `silent`. `FIELD_CLASS` holds
  every overridable field to a class, by a test. `plugins.update` applies at once when nothing
  is a conflict, widening or wording; otherwise only with the preview's `reviewed` token, and
  with `take` naming the conflicts whose plugin value the owner takes. It stores the plugin's new
  values underneath, then writes each element through its own procedure (`tools.update`,
  `agents.update`, `triggers.update`), so their checks apply and a tool moved to another origin
  loses its headers; an element its procedure refuses is returned in `failed`.
  What the new version defines that the installed one didn't (`additionsOf`: definitions and
  HTTP servers) is returned as `additions` and is part of the token, but the update makes none
  of it: once it is applied, the row opens the plugin's Set up, whose items show what each new
  element would be allowed to do and whose own `reviewed` token binds what is made. A definition of a staying agent or
  trigger that names a catalog tool the owner lacks, or an element that version adds, is linked by no update until it
  exists: `elementPlans` returns each as a `later` sentence, shown as `later` (informational, not in the token); Set up's
  `waiting` says the same when it makes an agent without a tool or consult. What the new version no longer has
  (`leavingOf`: an agent, a table or a tool with no definition or component of its name; a
  trigger with no definition, or one that names another agent now) is returned as `removals`:
  `inUse` with that `leaving` set, so the plugin's elements the update keeps count as staying,
  each staying agent read as the update leaves it (`afterOf`). A dropped trigger whose agent
  stays is an element of its own (an override, an unfinished Job it started, changes held back,
  a widget). `plugins.update` takes a `choices` record as an uninstall does, re-checks the
  removals with the plugin's tables locked, and applies them through `removeElements`, the
  function the uninstall uses. `releaseNotes` gives the installed and the new commit and, when
  the plugin has a `CHANGELOG.md` at its root (a regular file of at most 256 KiB, read with the
  checkout, `plugins/release-notes.ts`) whose heading names the new manifest version, that
  section, cut to 10,000 characters. The checkout is shallow, so no commit subjects between the
  two are shown. The sheet renders it as plain text.
  A plugin's table isn't overridden: `tablePlans` compares the definition it was last merged
  with (`tables.definition`) to the new one (`plugins/table-merge.ts`, `tableChanges`) and lists
  each difference with its starting tick: a field added or a move ticked; a removal, a type
  change, choices removed or replaced, the primitive flag or the parent unticked, with the rows
  whose values it takes away; one the owner already changed is `stale`, and one naming a table
  that isn't there yet `waiting`. `plugins.update` takes the ticked keys per table (`tables`),
  part of the `reviewed` token, applies each through the field or table operation a person uses
  (`applyTable`), then keeps the new definition of every table the version still defines, but
  for what waits, which the next update offers again. A declined change isn't offered again by
  an update: it shows on the plugin's row (`plugins.tableChanges`, the same `tablePlan` from the
  table as it is now to the definition kept), each with "Apply" (`plugins.applyTableChange`,
  through `applyTable`, leaving the definition kept as it is). We decided its token covers the
  table now (its fields, flags and, for a change that takes values away, those values), the
  plugin's installed commit, the definition kept and the change: one read before a table edit,
  or before an update that changes that table's definition, is refused. As in the update, the
  token is checked and the change then made through the field operation, under that operation's
  own lock: a value written in between to a field being removed goes with it, which we accept
  (removing the field is what was asked). A move that would have to move the table's first field
  is `stale`: the update's reorder keeps the first field first. Set up also offers the plugin's HTTP servers
  that aren't tools yet and need no setting, unticked (`pick.servers`). A tool an update gives
  an existing agent is attached with every action on Ask (`toolPermissions` with nothing
  unasked): the update's screen shows the tool gained, not which actions would run unasked.
  `plugins.uninstallPreview` returns each of the plugin's elements (agents, skill packages,
  tools, tables) with why an uninstall asks about it and the other elements it needs
  (`plugins/closure.ts`, `inUse`): its owner changed it (an override, a trigger's override, a
  skill file, a table's fields), it holds rows, memory or a running Job, or something that stays
  refers to it. `REFERENCES` classes every foreign key to an element's table as part of the
  element, its history, content, or a reference followed, and a test holds the schema to it.
  `plugins.uninstall` and an update that drops elements first lock every element row of the plugin (`lockElements`: the consult lock, then tables, triggers, agents, skill packages, tools, in the order their writes and a Job's start take them), so an override or a new use waits for the removal. `plugins.uninstall` takes the preview's `reviewed` token and a choice per element (`keep` or
  `delete`), checks them as a whole (`checkChoices`: every element asked about has a choice,
  one a workflow uses, or a table whose rows a table that stays names, is kept; what a kept
  element needs has a stated choice; a kept table's referenced tables are kept with it) and applies them
  in the order agents, skills, tools, tables: a kept element becomes its owner's own (a tool or
  a table under a free name), any other goes, and what used it loses it. The removal sheet
  (`PluginRemoval.tsx`, `removalPlan`) starts everything asked about kept, lists what a kept
  element needs under it, and selects matching native bindings. Native removals use reviewed revisions, one harness at
  a time, before the atomic workspace removal; a failed native operation leaves the workspace
  plugin present and shows partial native progress without repeating completed removals.
  `plugins.uninstall` accepts an explicit checklist scoped to that plugin's owned rows. Checked
  skills and tools are unlinked from kept agents and skill requirements, then deleted; a current
  or active workflow's tool still blocks deletion. Selected agents use `Engine.deleteAgents`,
  preserving Job history. Unticked components become the owner's own (`plugin_id` set null),
  including unused skill packages; setup-created business data stays. Calls without a checklist
  retain the previous behavior: keep agents and tools, and delete only unused skill packages.
  Reinstalls name copies apart (`agentName`, `toolName`, `skillPackageName`). Reinstalling imports a separate skill package
  under the first free numbered name (`-2`, `-3`, …), preserving retained files and agent links.
  The install sheet defaults to complete native installation on every eligible runner/harness
  pair; explicit exclusions persist while the sheet is open. `db/cascades.test.ts` walks every cascading
  foreign key from `plugins` and fails on one reaching the owner's data. A marketplace with
  installed plugins can't be removed.
- **Skill sources:** a marketplace row has a `kind`. `marketplace` is the format above. A Git
  repository with no `.claude-plugin/marketplace.json` but a `skills/` folder is a `skill-repo`: one
  entry, named after the repository, read by `readPlugin` like a plugin. Without either, a
  repository with a `.claude-plugin/plugin.json` is one plugin: a `marketplace` of one entry, its
  root, named after the repository (so its installs find it again if a `skills/` folder makes it a
  `skill-repo`), described and versioned as the manifest says (`onePlugin`). Without that either, one with a root `SKILL.md` is one skill: a
  `skill-repo` whose entry, named after the repository, lists the root as its skill folder (`.`),
  read as one skill named by its `SKILL.md`, every file of the repository but `.git` its files,
  with a skill's caps. A plugin with both `plugin.json` and `skills/` stays a `skill-repo`. Each is
  read again at each sync, so its kind follows the repository. A `well-known` site
  (`plugins/well-known.ts`) publishes `https://<site>/.well-known/skills/index.json`
  (`{ skills: [{ name, description, files }] }`, files at `/.well-known/skills/<name>/<file>`):
  one entry, named after the host. Install downloads each listed skill over https and checks it
  as a package of its own, and its `sha` is a SHA-256 of the files. Redirects are followed only
  to the same origin (at most 3). Caps: an index of 1 MiB and 200 skills, 2 MiB per file, 32 MiB
  and 60 s per read. Add picks the kind ("Git repository", auto-detected as marketplace or skill
  repository, or "Skill site").
- **Add from a link:** `/settings/plugins?add=<source>&kind=git|well-known` (`git` by default)
  fills Discover's add form, `owner/repo` shown as the GitHub URL the server reads, and nothing
  more: the person adds it with the form's button, through the same `marketplaces.add` as a
  typed source. The source is text only, never followed or fetched before then; one longer than
  the field's 2000 characters, or an unknown kind, is dropped. Above the form, the host it is
  fetched from shows in ASCII (a look-alike letter shows as `xn--`), someone in several
  workspaces picks the one it goes to (`?w`, kept with the source), and a member reads that only
  a manager can add it. Signed out, the link comes back after sign-in (`?redirect`).
