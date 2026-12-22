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
- **A mail draft an agent prepared for review is never changed or sent over a version nobody saw, nor sent twice.**
  A deliverable (`deliverables/drafts.ts`) records each version of the draft Dispand saved, or found changed in
  the mailbox, immutable. Every save and send names the version it acts on and is checked at use, on the
  deliverable's row locked: the mailbox is read first, a change found there is recorded as a version of its own,
  and the act is refused naming it; the draft is never replaced over it. A send also needs the tool still signed in
  as the draft's mailbox, and carries the confirmed version's content in the request, so what leaves is that version
  even if the draft changed in the last instant. A write takes the deliverable's turn (`hold`), committed before the
  mailbox is called: while its answer is missing (a timeout, a lost connection, a restart) every save and send waits,
  an agent's included, until it can no longer land (`HOLD_MS`); then what the mailbox shows settles it: a send found
  in the sent mail by the `Message-ID` Dispand gave it was sent, else the draft as read is recorded and a send needs a
  new confirmation. A send is never retried. An agent never sends one: a call of a tool's own action that would send a
  deliverable's draft by its id (`send_message` with its `draftId`, any action named for sending with a draft id, `draftId` or `draft_id`, of
  one of the workspace's deliverables) is refused before any approval is used, whichever tool it goes through, and
  recorded (`tool.call`, `refused`, reason `deliverable`), since its approval binds the id, not a version. **Out of scope:** an edit made in the mail app between the check and the
  write, which Gmail can't refuse (it has no precondition): a save replaces it, a send sends the confirmed version
  instead. Also out of scope: the same mailbox connected in another workspace, whose Jobs can't see this one's deliverables, so a send there by the draft's id isn't refused (the match is per workspace); and a runner's mail tool that runs its own send unasked, which the server never sees. Versions keep the mail's content, removed with the run's content (`retention/runs.ts`); Audit rows
  (`deliverable.*`) and telemetry hold ids, version numbers, a recipient count and kinds, never an address, a
  subject or a body, nor the mailbox's words on a refusal.
- **Who reads, saves, sends and reviews a mail draft.** A deliverable is read by whoever may read its run
  (`readableRun`: a person's conversation is theirs alone), checked at each call of the person's procedures
  (`deliverables/procedures.ts`, through `inReadableRun`, the same "not found" for anything else), and by its own
  Job through its tools (`deliverables/tools.ts`), which reach only that run's drafts. Saving and sending, a person's
  own acts (never a Job's procedure), go only as whoever signed the draft's Gmail tool in, read on the deliverable's
  turn; a Job saves its own run's drafts and has no way to send. A Job makes or saves a draft only while its agent has the
  Gmail tool and that tool's `create_draft` action runs unasked for it, as its own call of that action would; otherwise it
  is refused before the mailbox is called. Its read gives the draft as Gmail has it, edits made there included: a tool
  result, as the Gmail tool's own `get_draft` is, so it steers nothing ([agents](agents.md), tool results). A development build with
  `DISPAND_FAKE_MAILBOX=1` keeps every tool's drafts in memory instead (`fakeMailboxes`, for end-to-end tests); a
  production build never reads it. A review request is a Question about one version
  (`questions.deliverable_version_id`), asked of the run's person as its Approvals are (`engine/addressee.ts`) and
  answered by them alone: Gmail is read first, then, in the transaction that records the answer, the version the
  person read must still be the latest, with no write under way, or nothing is recorded (`onLatest`); the answered
  Question is tied to that version. The Inbox's generic answer refuses a review request (`questions/answer.ts`), and a
  request closes unanswered, in the transaction that finds it, once the draft is sent, found sent or gone, or its tool
  removed. Its Audit rows (`question.*`) carry the version's number; the agent's message and the feedback are the
  run's words, removed with its content (`retention/words.ts`).
- **A page open since before someone else's save neither drops nor misdirects a tool's credentials.**
  A save that touches a tool's address or sign-in goes with the tool's `reviewed` token as the page opened
  on it, and is refused when that token changed since (`unchangedSince`, on the row locked by the
  transaction that writes), so a secret never goes to a server it wasn't typed for. An OAuth client or a
  catalog entry's key goes with the token last read instead, so one typed before that token changed is
  cleared in the page. This guards against mistakes, not against a manager: the token is optional, and
  neither a new secret for the same client id nor signing in again with it changes the token.
- **The install's Google OAuth client goes to Google alone.** An operator may set one
  (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`), the catalog's Gmail tool's client when
  a workspace entered none; one a workspace enters always wins. The connector offers it only to a
  tool made from the catalog's Gmail entry at exactly its address (`providesClient`), and the
  provider hands it only when the authorization server the SDK resolved is Google's issuer
  (`GOOGLE_ISSUER`), each time the SDK asks for a client: a custom tool, an edited or look-alike
  address, or a server naming another authorization server never gets it. It is never stored in a
  tool's state; the state records only its client id the tokens were obtained with, and a refresh
  uses it only when that id is the one set now, else the tool asks to re-authorize. A callback
  finishes with it only when its flow started with it. Its secret is redacted like the other OAuth
  secrets (from what the server sends back, and from telemetry) and is never in a view, a log or
  an error; a workspace's views say only that a client is provided. Its client id is public by
  OAuth's design: it is in the authorization URL the browser is sent to.
- **An OAuth tool's tokens, client secret and code verifier never leave the server.** They are
  sealed per tool, keyed by authorization server, and go only where the MCP SDK's flow sends
  them: the access token to the tool's URL, the rest to its authorization server's token
  endpoint. One exception: the catalog's Gmail tool's access token also goes to Gmail's REST API
  (`https://gmail.googleapis.com/gmail/v1/users/me`, Google's own, behind the same authorization
  server), for deliverables (`deliverables/mailbox.ts`). Only for a tool made from the catalog's
  Gmail entry at exactly its address (`providesClient`), with tokens Google's issuer
  (`GOOGLE_ISSUER`) issued; no redirect is followed. A token Gmail refuses is refreshed once
  through the SDK, as a call's is. Only the person whose flow finished the sign-in, recorded in
  the sealed state and dropped with it whenever a sign-in is made or ends, saves to or sends
  from that mailbox, read on the deliverable's turn; a sign-in made before it was recorded has
  no such person until it is made again. A Job saves its own deliverable without one, and
  never sends. Not to the browser (views say connected, needs authorization or re-authorize, and
  the entered client id), a runner, an agent, a log or telemetry. Every request of the flow
  (metadata, registration, token, refresh) goes through the connector's guarded fetch: the
  address guard, https only (but to this machine), no redirect to another origin, and the
  connection's 16 MiB budget; a token endpoint's refusal, whatever its status, keeps only its
  error code before the SDK reads (and logs) it. The authorization endpoint, where the browser is
  sent instead, is held to the same rule: one the server names in plain http, or any other
  scheme, starts no flow (`secureAddress`). An OAuth tool sends no static header and is
  reached only over https (or on this machine), and what it sends back is redacted of its
  tokens and client secrets. Any member connects a tool, but only a manager enters, changes or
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
  any request until someone in the workspace signs in again; a call never starts a flow. The client metadata
  document (`/oauth/metadata`) is public on purpose: it holds the app's name and callback only.
- **A Web Push carries the item's kind, the name of its agent or workflow when there is one, a count and the newest item's id, nothing else.** What
  agents wait on reaches the browsers the item's addressee allowed (`push_subscriptions`, from the Inbox) through
  the browser vendor's push service: the payload is exactly `{ text, count, itemId }`, `text` a
  sentence saying the kind and, when there is one, the agent or workflow ("Drafting needs your decision.",
  "Stem's budget is holding its work.", the same whether the budget is spent or only has too little left for
  the next call: no amount, nor whether one was spent), `itemId` the newest item's opaque id (a ULID: its
  creation time and random bits), never a question's text, an answer or a proposal's items. We decided an agent's or workflow's
  name, which the owner may make business-specific, may pass through that service. The payload is
  encrypted to the browser's keys (RFC 8291) and signed with the install's VAPID key, generated
  once and sealed like the other secrets; a subscription's keys are sealed too, and `push.list`
  returns neither them nor its endpoint. The server posts only to an `https://` endpoint the
  addressee subscribed, in production never to its own addresses (the tools' guarded
  fetch), reads only the answer's status and gives up after 15 seconds. Signing out deletes that browser's subscription (`push.unsubscribe` needs only a session, never a workspace, and deletes only the person's own rows), and one the push
  service answers 404 or 410 for is deleted. The page's only worker is its own service worker
  (`worker-src 'self'`, `/sw.js`), which shows every push and opens `/inbox?item=<id>` on a
  click. The push procedures are no tool.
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
  Dispand (host, status), never the server's answer. Whatever the server sends back (action
  names and descriptions, results) has the header values, and each word of them but a scheme
  name, replaced by "••••" before it is stored or shown. **Out of scope:** a server that sends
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
