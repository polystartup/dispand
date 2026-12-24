# Packages, the API, runners and harnesses

- **Apps and packages:** pnpm monorepo. `apps/web` (`@dispand/web`): TanStack Start app,
  UI and server. `packages/domain` (`@dispand/domain`): database, entity schemas and
  procedures. `packages/runner-protocol` (`@dispand/runner-protocol`): Zod schemas of the
  messages between the server and runners. `apps/runner` (`@dispand/runner`): the runner
  installed on agent machines (`apps/runner/README.md`). No production module imports,
  directly or through others, the values of a module that imports it: `pnpm run lint` runs
  dependency-cruiser (`.dependency-cruiser.js`); an `import type` doesn't count, and tests and
  their helpers are left out.
- **API:** oRPC 1.x procedures in `packages/domain/src/rpc`, mounted at `/api/rpc` by a
  TanStack Start server route. The UI only goes through them, so a REST/OpenAPI and MCP surface
  can later export the same contract. Every procedure admits its caller through a gate in
  `rpc/context.ts`: `signedIn` (a person or a Job), `member` or `manager` (a role in the workspace,
  read at each call), `reader` (`member`, and a person with the Read-only role, for the procedures listed in `READER_PROCEDURES`) or `orgOwner`, and starts from the base named after it (`signedInProcedure`,
  `readerProcedure`, `memberProcedure`, `managerProcedure`, `orgOwnerProcedure`), unless public on purpose (`auth.status`, `auth.setup`, and an
  invitation's sign-up and its preview, checked by its token); a test walks the router for it. A person's own act (their workspaces,
  invitations, profile and subscriptions, what they send a chat, the say over plugins and native CLI
  rules) also passes `notJob`, which refuses a Job with one answer (`auth.personOnly`); a test walks
  the router and the sources so that no procedure refuses a Job inline. A server whose people are created by another flow
  builds the app with `{ setup: false }`: `auth.setup` is then refused and `auth.status` says
  setup isn't needed, so the web app never shows the setup screen.
- **Runners:** pairing is approved in the browser (`runners/pairing.ts`). The machine's `pair` sends its
  name, OS, architecture, version and a random secret to `POST /runner/pair` (public; at most 1,000
  pending requests), which keeps both hashed with the address it saw (`X-Real-IP`) and answers a short code
  (8 characters, 10 minutes) and the link `/pair?code=…`. A manager opens it: `runners.pairing` shows the
  machine, `runners.approvePairing` (manager, role read in the transaction that writes) creates the runner in
  their workspace, `runners.refusePairing` ends the request. The machine collects with its secret alone at
  `POST /runner/pair-collect` (public): 202 while pending, 403 once refused, then once its token (32 random
  bytes, minted now, stored as SHA-256), the runner image built from the server's commit and, when the
  approver asked for it, an enrollment challenge of theirs. The code only finds the request. It then dials `/runner/ws` with
  `Authorization: Bearer <token>` and `Dispand-Protocol: <version>` (`PROTOCOL_VERSION`, bumped by
  every change to the messages; a test fails on most changes to their schemas until `PROTOCOL_DIGEST`,
  beside it, is set again). The hub takes every version from `OLDEST_PROTOCOL_VERSION` (raised with a
  change an older runner can't parse or honor) to its own. An older runner is refused with 426 "update
  the runner" and its version recorded (`runners.protocol_version`; runners seen before protocol 2
  were set to 1 by migration 0009), so `runners.list` reports it `outdated` with what updates it in
  place: the runner image built from the server's commit (`runners/image.ts`, `sha-<7 characters>`;
  the build records the commit, `DISPAND_COMMIT`), pulled and run on each setup target, and, unless
  its last hello said `sandboxed`, `install.sh --update`. A newer numeric version is recorded the same
  way and refused with 400, so a runner ahead of its server shows as outdated too, with the same
  image; any other version gets 400. `RunnerHub`
  (`packages/domain/src/runners/hub.ts`, one per app) hands each event to
  its handler (the engine), raises `runners.last_seq`, then acks it; seqs at or below it are
  acked and dropped. Events aren't stored by the hub: the engine keeps transcripts itself.
  Delivery is at least once (a crash between the handler and `last_seq` replays the event); a
  message the protocol refuses (it bounds every string and refuses U+0000, which Postgres can't
  store) is dropped without an ack, and an event the handler can't store (a Postgres data
  exception) is logged, recorded as handled and acked. Nothing is queued for a runner: `send`
  writes only to a ready runner and resolves whether it was written; a session's start, chat
  messages and answers go numbered through `sendInput`, and are delivered once the runner
  receipts them ([acknowledged delivery](runner.md), protocol 43). A connection is ready
  once caught up: the runner's `hello` carries `lastSeq` (the last event it resends) and the
  sessions it is starting or running with the input numbers they took, and when the hub has
  handled events up to it, it calls the caught-up handler (`Engine.reconcile`), which resends
  what the runner lacks and decides each session (`decide`); meanwhile an input of a session the
  runner doesn't hold there waits for that session's decision (`decided`); if the handler fails
  the connection is dropped and the next `hello` retries. A connection says `hello` once: a second
  ends it (1002), so its catch-up runs once. The hub also ends a connection a write to it waits on
  past 30 s (a runner not reading), or that sent nothing, not even a pong, from one of the hub's
  pings (every 30 s) to the next: a stuck runner holds up only its own sessions, and catches up
  once it connects again. Revoking a runner (Settings › Harnesses › Runners) clears its token and
  closes its socket (4001), and the runner ends its sessions rather than keep them for a reconnect; it is refused while a harness uses the runner. A manager first moves the
  runner's harnesses to another runner of the workspace (`runners.move`, the runner's card): one
  transaction locks both runner rows, refuses a target that never connected or can't run a moved
  harness (its CLI, and what `cliProblem` asks of a start) and a source that holds a personal
  enrollment, re-points the harnesses and writes a `workspace.harnessMoved` Audit row each. A step
  not started yet follows its harness: a fresh start's scope is checked against the runner its
  harness names then (`openSession`), not one a former session left on the row, which may be
  revoked; a chat's next session follows it too. So does a session the source never got the start
  of (no start written, no event of it: a runner that died), decided in the session's write turn,
  on its step locked (`Engine.followMoved`): it is opened again on its harness's runner, keeping its slot or its place
  in the queue, and starts there once the tools below have moved (not a run that has ended). Its
  Job token is replaced, as a chat's that follows its harness is. It writes no Audit row of its own:
  the harness's `workspace.harnessMoved` row says where it went, and its start there its
  `job.started`. Live sessions,
  and steps that resume one, stay where they ran until they end. The source's runner tools follow
  (`runners/move-tools.ts`), each in a transaction of its own that locks its poll triggers first
  (no key update), then the tool row: the order of a poll that starts a Job (its trigger, then its
  agent) and of an agent save (its agent, then the tool). A tool moves once every agent
  that has it runs on the target and nothing on the source still uses it: a live session that has
  it (as `narrowSessions` reads a session's tooling), a question about it still owed, an open Job a
  poll on it started, a poll on it with deferred items or a walk under way. The target must report
  each tool's server (refused before anything moves otherwise). A revoked source has no harness
  left: moving it again moves the runner tools it
  was revoked with, whose sessions the revoke ended. A moved tool is re-pointed: its
  actions are discovered again on the target (or, offline, once it connects: the runner tools never
  listed on a runner are listed when its `hello` is caught up, each as `tools.refresh` lists one;
  while its organization is refused, at its next connection or by a refresh), its Run grants reset (Off choices stay), a
  `tool.moved` Audit row is written, and its polls start over with a baseline: no cursor,
  watermark or item of the source's server crosses, and a page the source still answers is skipped
  (`Scheduler.recordPoll` compares the tool's runner and permission revision with those it called).
  A session that starts on the source between the check and the write keeps the tool's server
  until it ends, its grants reset; the move lists the tools it left, and running it again moves
  them. A poll whose walk can't finish (its source no longer answers) would hold its tool
  for good: a manager may move such a tool anyway (`abandon`), once told it drops that walk and its
  deferred items; the Audit row says so (`outcome: poll-abandoned`). Anything else holding the tool
  still keeps it. `runners.work` lists what is
  still pinned to a runner, the Jobs the person may read, and tells a manager whether others remain.
  A workspace manager can call
  `runners.refreshClis` to send a live runner a `clis.request`. Its matching `clis.replied`
  replaces the stored CLI inventory, including when the report is empty. An unasked one is
  ignored, except that one carrying `subscriptions` (the runner sends it as soon as a personal
  subscription stops serving, and again once it serves again, with every enrolled one in it)
  updates those as `hello` does, and never the inventory; a server from before this drops it,
  and the next report says the same.
  Personal CLI subscriptions (protocol 37, `runner-protocol/src/subscriptions.ts`): the runner
  reports each subscription signed in on its supervisor as a digest of the provider identity,
  never a token; a personal action's `session.start` carries a `grant` with a short relative
  deadline; the runner asks `subscription.enroll` and `grant.check` (by `askId`, not
  `requestId`), and the server ends a grant with `grant.end`. Enrollment
  (`runners/subscriptions.ts`): a member calls `runners.startEnrollment` for a runner and gets a
  single-use challenge (32 random bytes, stored as SHA-256, 10 minutes) bound to them, the
  workspace and that runner; typed on the runner, its `subscription.enroll` binds them, the runner,
  the harness and the reported identity digest (`subscription_enrollments`, one per harness per
  runner; a new one replaces the old). The binding is deleted when the runner reports another
  identity or none for that harness (`hello`, `clis.replied`), when the runner is revoked, when the
  person loses their assignment (`removeAssignments`) or ends it (`runners.endSubscription`, only
  their own); `liveEnrollments` also checks the person's access and the runner at each read.
  `runners.subscriptions` shows a workspace's enrollments (runner, harness, whether it is the
  caller's), never the digest, and the stored CLI inventory drops `subscriptions`. A Job's page names the
  subscriber of its personal steps (`spending.job`): only that person's own work uses their
  subscription, so it is the run's person, whom its readers already see. Placement
  (`runners/grants.ts`): when a step is authorized (started or queued) it is placed once, in
  `step_runs.placement`: the run's person's own work (`ownActor`) on a runner where they hold a
  live enrollment for that CLI runs on their subscription, with its actor and enrollment kept:
  a Job or chat they started by hand, a workflow run they started themselves
  (`trigger.own`, written as the run is made; never a page's code or a Job) and a consult whose
  every Job up its chain is theirs, the first one started by hand, and the Jobs and runs of a schedule they own
  (`triggers.owner_id`, `schedules.owner_id`, whose its Jobs and runs are) while it isn't kept on the workspace's model
  key (`workspace_key`). Edits by anyone, of it, its agent or its workflow's steps, leave both alone; only a take-over
  makes it someone else's, and only its owner takes it off the key, each checked in `ownershipAfter` for every save (a
  Job's call counts as its item's approver, never itself; one a Job makes with no approver starts on the key). Everything else (consults under a schedule, other people's
  schedules, triggers, events, polls, pages, other people's work, no person) runs on the workspace's credential, and a CLI whose login is an enrolled subscription
  serves no workspace-credential step without a workspace model key (`engine.fail.personalOnly`).
  A container runner (`clis.sandboxed`) signs its workers in to no CLI: without the model key for
  the harness's provider it serves no workspace-credential step either, and the step fails naming
  `dispand-runner model-key` (`engine.fail.modelKeyMissing`, Codex's `codex login` problem included).
  Each start or resume of a personal step gets a new grant (`personal_grants`, 5 minutes) after
  checking again the run's person, the enrollment (same id, runner and harness) and their access,
  ending the step's earlier one; so does each message or answer before delivery. A failed check
  pauses the step (held, no slot, `job.paused`), never another credential. Another person's
  answer (a manager's, from their Inbox) is recorded as theirs and waits, worker kept, for the
  subscriber's consent (`questions.consent`, `questions.consent` column: awaiting, then given once,
  bound to that answer and enrollment, `question.consented`). It then goes only to the worker that
  asked (the grant stored with the question, still live), with the answerer still allowed to
  answer; otherwise, as for an agent's answer or a resume that would carry it, the step pauses for
  explicit recovery: neither CLI restores a pending request in a replacement worker. `grant.check` repeats the checks and renews the deadline; an
  expired, ended or failing grant is denied and deleted. Grants end, with `grant.end` to their
  runner, at turn end, when the step ends or pauses, when a newer one replaces them, and when
  their enrollment ends. One that ends otherwise while its step is at work (its enrollment ended,
  a check denied it, its deadline passed on the runner) has its worker stopped by the runner with
  the protocol's `GRANT_ENDED` words, whatever kind marks the error: the step pauses for why
  (`grant` when its checks still pass), and goes on only on a fresh grant, every check run again:
  once that worker is gone (`session-ended`, or its runner's next report no longer lists it).
  A personal chat's worker runs one turn, its grant ending with it: what the chat still owes then
  starts a fresh worker, whose start carries it, files included (runner protocol 44).
  A subscriber's own plan limit (`spending/plan-holds.ts`) holds a personal step before a turn, never during one. `heldBy`
  (`spending/holds.ts`) asks it wherever a start, a resume or a delivery asks whether a run may work (`rootGoing`): while the step
  has its grant, which ends with its turn, that turn is under way and nothing holds it. A lost session's resume
  (`resumeHere`) and every start as it goes (`launchHere`, right before `issueGrant`) ask whatever grant is left.
  `checkGrant`, `enforceCli`, `callHeld` and `reserveCall` never ask. A manager's limit on the runner's own login is asked at the same
  points (`runnerHold`). The step then waits as one held at a budget does
  (`BudgetHolds`), marked `planLimit` with the window that holds longest. A fresh
  worker records the owed input its start carries (`step_runs.worker_started_for`; the oldest
  owed, which follows the start, when it carries nothing); once its turn has ended (idle, its
  grant gone) with that same input the oldest still owed, no other worker starts
  for it, by any path (`Engine.workerSpent`, `dispand.personal.workers_held`), until the person
  sends a new message. A worker lost or paused mid-turn didn't end its turn, and is resumed as
  before. We chose to write no Audit row and to show nothing for it: the message stays unanswered
  until the next one. Personal execution stays off behind `personalSwitch`: nothing is placed
  personally, the hub denies every grant check (`dispand.runner.personal_refusals`), and the
  runner refuses a start that carries a grant.
  `hub.request` sends
  a `tool.discover` and waits for the `tool.discovered` with its `requestId` from that same runner
  (not numbered, not acked; "runner offline" or "timed out" after 45 s otherwise); `hub.call`
  does the same with a `tool.call` (a poll's call of one action, protocol 9) and its
  `tool.called` (the result's MCP content, `isError` and `hasMore`, protocol 10: the server's
  `_meta.result_has_more`, or why the runner refused), a reply of
  the other kind resolving nothing; `runner.tool_call` spans and `dispand.runner.tool_calls`
  and its duration count them by outcome (`ok`, `error`, `refused`, `failed`).
  `SessionStart` is a union on `harness` (`claude-code`, `codex`, whose permission modes are only
  `default` and `bypassPermissions`) and carries `skills` and `mcpServers` by reference; the engine
  sends none yet. The runner refuses a start with MCP servers, or for Codex, before making its
  folder. Skills: before the run folder, it fetches each package from
  `GET /runner/packages/<id>?session=<session id>` (Bearer runner token; `packageForRunner` in
  `skills/runner-access.ts` gives only a package a live session on that runner holds, the one
  the request names: what that session's start mounts, read at each fetch). It then writes each one
  read-only as a plugin under `ownStateDir()/sessions/<hash of the session id>/plugins/<name>`
  (`apps/runner/src/skills.ts`: the runner's own `.claude-plugin/plugin.json`, then
  `skills/<path>`, each `SKILL.md` rewritten by `canonicalSkillMd` with only `name` and
  `description` (one line, no `---`) in its frontmatter and every `@` turned into `＠`). Those are loaded as the SDK's `plugins` (`skipMcpDiscovery`), readable by the
  session's file tools and never editable. They are written again at each start or resume and
  removed when the session ends (and on the runner's start). A plugin error at init that names one
  of them ends the session; a duplicate name doesn't.
- **Native skills (protocol 16):** Dispand no longer installs a plugin in a CLI account (no
  `plugin.request` from the server; the container image answers one with `NO_NATIVE_INSTALL`). The
  bare runner keeps its checksum-pinned Skillshare executables only to read what an earlier version
  installed: at session start and resume, `packageForRunner` supplies the stable native name and
  source key, and fresh native inventory decides whether to omit the stripped copy. Only an
  installed, known-enabled matching binding on the chosen harness, without pending or changed
  context, qualifies. Other states keep the workspace copy. They go with the bare runner.
- **Each CLI's usage, and holds (protocol 42, `apps/runner/src/usage.ts`):** every report goes
  out with the session's other events, through the backlog, before the end of its turn.
  - **Claude Code:** a main-loop call counts once, by message id, from its `message_start`
    (input, cache reads and writes, of them the 1-hour ones) and its `message_delta` (output).
    A subagent's calls that run a tool send one frame each (its `parent_tool_use_id` set), which
    only counts them; its last call and the CLI's own (a session's title) send none (checked on
    Claude Code 2.1.346). At each result, what its cumulative `modelUsage` holds beyond what was
    reported goes out per model, which also brings a cut call's output, with the number of calls
    it sums when more than one (`calls`, protocol 50): those the runner saw a frame of since the
    last result and didn't report on their own, never more, as more calls than ran would price a
    long one at the short rates. Both name a model by the same id once a context suffix (`[1m]`, in
    the totals) and a date (`-20251001`, in the frames of a model asked by its undated id, such as
    `claude-haiku-4-5`) are taken off; a short alias (`sonnet`, `opus`, `haiku`) is resolved alike
    in both (checked on Claude Code 2.1.332). That sum starts from a resumed transcript's saved totals, so
    what each CLI session reported is kept in the runner's state (`usage/<CLI session>.json`,
    never the run folder, which its agent can write) and a resume starts from it. They are saved
    as each report goes into the backlog: a report the backlog loses (a full one, or a crash before
    it is written) is not counted again by a resume, which we accept; so is a CLI killed before it
    exited, whose resume restores older totals than were reported: its first new calls go uncounted. The login is
    `plan` for a personal subscription's session, or when `accountInfo()`, asked before the first message goes, names a subscription
    on Anthropic's own API and the init message's `apiKeySource` names no key; else `key`.
    Frames of model `<synthetic>` count nothing.
  - **Codex:** per thread, subagents' included, each `thread/tokenUsage/updated` counts its
    `total` beyond the thread's last one, never `last`, in a report of its own (one call): the update a resume replays (a turn this
    process didn't start, on a thread it didn't open) only sets that baseline, and a thread's first
    update for a turn that started here counts its `last` (a subagent reloaded after a resume). The model is the
    thread's (`thread/start` or `thread/resume`), a subagent's the one Codex
    gives for its thread (`thread/read`), asked as each of its turns starts, as Codex may resume it
    on another model: what it uses waits for the answer, at most 2 seconds or until the session's turn ends, and
    with none counts under the model known so far. Its input holds its cached tokens, taken out of the uncached input. A
    turn Codex ends `interrupted` reports its cut response, which Codex never does, as
    `estimated`: its input at the thread's last response's (the context only grows); with none,
    at the first input this runner saw for the model (Codex's own instructions and tools, which the
    runner never sees), or what the runner sent into it (3 bytes a token) when that is more; and its
    output from the bytes it had streamed. A turn cut while only its tools ran counts one such
    response too: we accept that over-count (mostly cache reads), so that cutting turns over and
    over never spends unseen. A turn that ends `failed` reports the same estimate when something had streamed, and nothing
    for a response refused before it. `account/read` gives the login: `plan` for a personal subscription's session or a ChatGPT account on OpenAI's own provider.
  - **A hold** cuts the running turn (Claude Code: `interrupt()`, a turn the CLI started by itself
    included, then each turn it had already taken is cut as it starts, and its background tasks (agents, teammates, shells), which may outlive their turn, are
    stopped (`stopTask`), not waited for: what they used comes with the CLI's next result, or with
    its totals on the resume, as the stop lets it exit cleanly; Codex: `turn/interrupt` of its turn and of each subagent's,
    which may outlive it, the held end coming once all have ended). No other turn starts, and its end
    is the `held` turn-end, never an error or the outputs reminder (with outputs accepted, the
    result). A stop then closes the input and lets the CLI exit: the SDK's throw after the cut
    turn's error result fails nothing, and only `session-ended` follows. A message the server
    sent before the hold that the CLI hadn't read never reaches it.
- **Harnesses:** a harness is `cli` (Claude Code on a runner, with a permission mode) or `cloud`
  (`anthropic`, `openai` or `openai-compatible`: base URL, model, system prompt, max tokens,
  effort, temperature for `openai-compatible` only), in `harnesses` with `type`
  (`packages/domain/src/harnesses`). A cloud harness's API key is sealed in `api_key_sealed`
  (AAD `apiKeyAad(id)`); views carry only `apiKeySet`, an omitted key on update keeps it (unless
  the provider or base URL changes: the key is then dropped, so it never reaches another URL) and
  `""` clears it (only `openai-compatible` may have none). Harnesses, marketplaces, plugins, skill
  packages and tools belong to a workspace (`workspace_id`); their names are unique per workspace. A key goes only to an `https://`
  base URL, or plain http to loopback; an address with a user name or password is refused. `loadCloudHarness` (server-only) opens it for the model
  clients (`cloud/model-client.ts`). `harnesses.models` lists a provider's models
  (`cloud/models.ts`: no redirects, 10 s, errors are "The provider refused the key" or
  "Couldn't reach <host>", never the provider's body). `harnesses.detect` (managers) lists them
  for a key not saved yet, through the same checks, and names the model a new harness starts from
  (`defaultModel`): the new cloud harness sheet asks for the key and provider first
  (`CloudKeyStep`, embeddable elsewhere), then opens the form preset from them.
- **Cloud sessions:** a step whose agent uses a cloud harness runs in process, in `CloudRunner`
  (`packages/domain/src/cloud/runner.ts`), which Dispand's engine drives like a runner:
  `RoutingAdapter` hands cloud sessions to it and CLI ones to the hub, and it reports the same
  `HarnessEvent`s, with `runnerId` `cloud` (`CLOUD_SOURCE`). Dispand runs the tool loop: the
  model gets the built-in `ask_user` (Claude Code's `AskUserQuestion` shape, a `choice`
  question) and, in a chat or a step that expects outputs, `submit_outputs` (`builtins.ts`, the
  runner's rules and texts: `confirm-outputs` in a chat only when later steps expect values,
  one reminder elsewhere; any other step,
  such as a consulted Job, ends with its last message as `result`, cut as a runner's is at 200,000 characters with "[truncated]"), and the agent's tools through a `ToolCaller` (none until
  agents get tools); every other tool call asks a `permission` question, unless its spec says
  `ask: false` (read at every call). Tool questions carry a server-resolved memory offer.
  `Engine.answer` writes run-only decisions or per-agent permissions in the same transaction
  as the answer. The installed tool caller reads those permissions; it never grants them
  independently. Tool calls of a turn run one after another, and a
  turn makes at most 50 model calls (`MAX_CALLS_PER_TURN`): at the bound the session waits on a
  `permission` question with no tool call (`turn_limit`, its calls and its Job's spend) for the Job's
  person, in the chat for a chat. Allowed, one user item starts the count again; denied, a Job ends as
  stopped by hand and a chat's turn ends. A consulted Job asks nobody (its asker waits on it): it fails
  as before. Each session is a `cloud_sessions` row: its history
  (append-only, the provider's raw assistant content kept as it came; a tool call's arguments that aren't JSON are replayed as `{}`), what it waits on, the tool call
  in flight, its event seq and last event. Every state change is written with the seq of the
  event it causes before that event goes to the engine, one at a time, so on boot
  (`Engine.recover`, then `reconcile("cloud", …)`) only the last event is handed over again, and
  the engine drops it by seq; a tool call cut by the restart is answered "it may or may not have
  run" instead of being run again, and a model call cut by it is made again (its streamed text
  may show twice). A shutdown cuts the turns under way the same way (`Engine.stop` closes the
  runner): no session's loop writes after the database closes. Out of scope for now: an event the engine fails to store is logged and not
  retried (only the last one is replayed on boot), and a provider answer holding U+0000, which
  JSONB can't store, ends the session with an internal error. Each model call loads the current harness and key, then applies the agent's model and effort overrides
  captured at session start. A provider error ends the step with a short reason
  (`providerError`), never the provider's body. One sent inside the stream, after a 200, reads as
  the same one sent as the response, by its documented type or code (`failureOf`); only a connection
  that failed or was cut says the host couldn't be reached. An answer that ended for any reason but
  those its API documents as a normal end, its output limit or a refusal is a provider's error too, never a result. A transient one (408, 409, 429, a 5xx, a
  connection lost or timed out, a stream that closes before its answer ends among them, unless the provider's `x-should-retry` says otherwise; never an
  account out of credit or at its spend limit) first makes the call again (a message queued
  meanwhile joins it, as at any model call), up to 5 times, after what the provider asks (`retry-after-ms`, `retry-after`, at most 5
  minutes) or else 5 s doubling (`retryDelay`, `cloud/clients.ts`; the SDKs' own retries are
  off, as each bounds its waits its own way). Not once the answer's text or a tool call began to stream (thinking alone may be asked again, and what it streamed is counted), and in
  this process only: the wait is kept nowhere, so a restart makes the call at once. An answer cut
  midway, by an error, a stop or an interrupt, leaves its text in the history: a chat continued after it reads what the person can.
  Each model call sends that history within a context budget (`budgetContext`,
  `cloud/model-client.ts`): the model's input limit (`contextBudget`, `cloud/models.ts`, a table
  by model id; 128k tokens for a model it doesn't know) less the answer's room (the harness's max
  tokens, else an eighth) and a fifth to spare. Tokens are estimated, not counted (a token per
  3 bytes of UTF-8, the assistant's raw content as sent, a file as `fileInput` sends it). Past
  the budget, the oldest messages are left out of the call, each run of them replaced by a line
  saying so, never the first user message, the latest one, nor the latest message with its tool
  results; a tool call and its results go or stay together. The cut moves in steps of a quarter
  of the budget, so the provider's prompt cache holds between steps. What is always kept is sent
  as it is even past the budget. Once anything is left out, an Anthropic call asks the API to drop
  the thinking blocks that no longer hold (`prefix_mismatch_behavior: "drop_block"`, beta
  `thinking-binding-controls-2026-08-01`) instead of refusing the call: a block holds only after
  the exact messages it was written after (out of scope: an Anthropic-compatible gateway that
  refuses that beta fails such a call). The stored history stays whole. A provider refusing a
  call as too long for the model (`contextTooLong`, `cloud/clients.ts`: OpenAI's
  `context_length_exceeded`, Anthropic's "prompt is too long", the words of OpenAI-compatible
  servers) has it made again at once, once, with half of what was sent, a cap kept for the rest
  of the session's loop in this process; refused again, the step fails saying the conversation
  no longer fits. Each call's tokens, as the provider counts them, add up on its step
  (`step_runs.input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`: input
  includes the cached part, read from or written to the cache, the latter Anthropic's only),
  shown on the run page's step; counts no provider could mean (negative, fractional) are left
  out, as are the calls a stop cut before they answered. A runner session's step has none: its
  usage needs a protocol change.
