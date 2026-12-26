# Platform tools, Stem, memory and the Inbox

- **Platform tools:** a Job's session gets some of Dispand's own procedures as tools.
  `platform/tools.ts` is the registry: each tool names its procedure (`rows.create` is the tool
  `rows_create`), its bundle (`data`: `tables.list`, `tables.get` and the rows procedures, with
  `tables.list` given to `configure` too, which needs table ids;
  `configure`: creating and renaming tables, creating, changing and ordering fields), what the
  agent reads about it, and how to find the tables a call touches from its input (a row or a
  field gives its table). Every other procedure is listed there as not a tool, and a test walks
  the router and fails on a procedure that is in neither list, so adding one never hands it to
  agents unnoticed. An agent has `bundles` and `dataTables` (all tables, or a list), copied into
  its Jobs' snapshot. `dataTables` is stored as `agents.all_tables`, or as the agent's rows of
  `agent_tables`, whose keys cascade with the table or the agent: a list comes back by table id. `callPlatformTool` (`platform/call.ts`) is the one path a call takes: the
  Job must still be going, the tool's bundle and every table touched must be in the Job's
  snapshot and still on the agent (rights shrink with the agent at once and never grow after the
  Job was created, but for a table the Job creates: we decided it joins the agent's `dataTables`
  and the Job's snapshot tables, where each is a list, in `tables.create`'s own transaction
  (`joinCreatedTable` in `platform/rights.ts`: the agent, then the run, locked `FOR UPDATE`, then
  the agent's row of `agent_tables` added, the plugin's agent marked overridden on `dataTables`;
  refused when the agent already has its 100 tables)), an id that names nothing is answered like a table out of scope ("Not
  found"), and the procedure then runs in process as the Job's owner (`InitialContext.job`,
  which only that function sets; the gates read it instead of a session). Refusals and
  procedure errors come back as words, any other failure as "The tool failed". Cloud sessions
  get these tools through `platformToolCaller` (`platform/cloud.ts`), the engine's `ToolCaller`
  in the app: the tools of the session's Job, with their JSON Schema, marked `ask: false`, so
  the cloud runner asks no permission question for them; a workflow run's session gets none.
  CLI sessions reach the same tools over MCP at the Job endpoint, `/mcp/job`
  (`platform/mcp.ts`, the route `routes/mcp/job.ts`): one endpoint for every Job, stateless,
  built with the MCP server SDK (`requireBearerAuth`, `createMcpHandler`, one
  `McpServer.registerTool` per tool the Job may use now, each calling `callPlatformTool`). The
  bearer is the Job's token (`platform/token.ts`): `dj_` and 32 random bytes, issued in
  `Engine.createJob`, stored as its SHA-256 (`runs.token_hash`, how a request finds its Job)
  and sealed (`runs.token_sealed`, opened by `CliHarnessAdapter.start` at each start, a resume
  included); a token names its Job only while the Job is running or waiting. The start carries
  it as `jobToken` (protocol 5) and no address: the runner adds the Job server to the
  session's MCP servers itself (`withJobServer` in `apps/runner/src/mcp.ts`: `/mcp/job` of its
  configured server, named `job`, a name starts can't use; a same-named server of the user's
  own CLI config is replaced for the session on Claude Code, and refuses the session on Codex,
  which would merge the two), and lets `mcp__job__*` tools run
  without a question; every other MCP tool asks as before. Both harnesses apply the one policy
  for a call to an MCP server's tool (`toolPolicy` in `apps/runner/src/tool-policy.ts`: disabled
  actions, protected arguments, unasked actions, bypass, the question and what its answer
  grants), Claude Code from `canUseTool` and the `PreToolUse` hook, Codex from its approval
  request. The agent's page
  sets the bundles and tables (`components/settings/JobRights.tsx`).
- **Stem:** the workspace's built-in agent, an `agents` row with `built_in =
  'assistant'` (migration 0048; a partial unique index keeps one per workspace,
  since migration 0186, which merged the one each person had). No procedure's
  input carries `built_in`: `ensureAssistant` (`agents/builtin.ts`, behind the owner's
  `agents.ensureAssistant`, not a tool) makes it, for the first person who opens it, on the harness they pick, named "Stem", with
  its starting instructions (`STARTING_INSTRUCTIONS`), `data` and `configure` on all tables, the
  `workspace` self-learning target, the platform skill and a chat trigger, and gives the one there
  is otherwise, as it is. From then on its settings are its row's, read and changed as any agent's:
  no start puts any back, and a later version's starting instructions reach no Stem that exists (what
  must keep improving goes in the platform skill, whose files each start syncs). `assistantGuard`
  refuses only its deletion and a change of its name, in `agents.update`, `agents.delete` and
  `createProposal` (refused when proposed, with the reason). Its chat is its oldest chat trigger that is
  on, as any agent's (`firstChatTrigger`): without one, `agents.assistant` gives `triggerId: null` and
  the page has `agents.chat` make it. It keeps the business in the workspace's memory: the platform skill's day-one proposal ends
  with a `memory_add` of the business (`type: "business"`) in place of a change of its own
  instructions, and an install from before gets the target once (migration 0080, on Stems
  whose `self_learning` was empty); a description already in its instructions stays there until
  the owner approves the move it proposes. Migration 0175 wrote on the rows from before what the
  app used to add as it read them: the name, and the fixed instructions, followed by the person's own.
  It stays `assistant` in code and data. The product's own sentences about it (the first run, "Let
  Stem deal with it") take its name from the label `agent.assistant.name` of the `messages` files
  (`packages/domain/src/messages/`); its starting name and instructions and the platform skill
  (`{{assistant}}`, filled as `skill.ts` bundles it) take the English value. The web's `/assistant` (`components/assistant/AssistantChat.tsx`)
  is its chat trigger's `ChatPanel` beside the list of its conversations (`runs.list` with
  `kind: "chat"`, newest first, titled by the first message; a plain list of Jobs, not
  assistant-ui's thread list), the open one held in the URL's `run` (absent: the latest;
  `new`: one that hasn't started), or first launch while there is no Stem: the harness
  sheet when the owner has no harness, then a picker that calls `agents.ensureAssistant`.
  `agents.assistant` and `harnesses.list` decide which. `/` has no
  page of its own: its route's `beforeLoad` redirects to `/assistant?run=new`.
- **The enhancement review:** `ensureAssistant` also gives Stem an ordinary schedule trigger
  (`REVIEW`), Mondays at 09:00 in the workspace's budget time zone of that moment (one made earlier keeps its own), one at a time, made **off**. Nothing marks it: it is turned on,
  edited and deleted from the agent's triggers, and an agent with `configure` can be given another.
  Its Job calls `workspace_review` (`workspace.review`, a `configure` read), whose hours are in the
  workspace's budget time zone (UTC until one is set) and which runs
  `reviewSignals` (`assistant/review.ts`): a deterministic read of the rows, each signal with
  the ids it names and a key; a signal whose key an Approval names and the
  owner denied in the last 30 days is left out, and a Job limited to some tables isn't told
  of the others. The model only proposes, one proposal per signal (the platform skill's
  `references/review.md`), or one for all of them in a steered conversation. A scheduled Job has no chat, so its questions are already
  `notifications`: its Approvals go to the Inbox with no change to `request_approval`.
- **The platform skill:** the skill package `dispand-platform` (`assistant/skill/`: its
  `SKILL.md` and references on Dispand's concepts, triggers and how to propose a setup), bundled
  into the build by Vite's `import.meta.glob` (`assistant/skill.ts`), so its files are the
  application's. `syncPlatformSkill` writes it as each owner's one built-in package
  (`skill_packages.built_in`, migration 0050, a partial unique index), replacing its files when
  they differ from the build's; it runs at server start for every owner
  (`syncPlatformSkills`) and in `ensureAssistant`, which attaches it to the Stem it makes. It
  reaches sessions like any skill package (a CLI start names it; a cloud session lists it and
  reads it with `read_skill`). Any agent may be given it: it describes, it grants nothing.
- **Skills and tools in sessions:** `engine/tooling.ts` says what a session's agent gives it
  (`sessionTooling`, from the session's step: the Job's agent, or the workflow node's): the
  agent's skill packages and effective tools as they are now, kept, for a Job, to those of its
  snapshot. A CLI start carries the skills (the runner fetches each package from
  `/runner/packages/<id>`, which serves a package only to the runner of a harness whose agent
  has it, and a community one only to a session started steered) and one `runner` MCP server per runner tool of the harness's own runner, named by
  `serverName` (lowercase words joined by `_`, never `job` or `dispand`, distinct; the CLI starts
  each behind the runner's MCP proxy, `apps/runner/src/mcp-proxy.ts`, see Attachments); they are
  read at each start, so a resume carries them as they are then, and are never stored with the
  step. A CLI session gets at most 50 skill packages and 20 runner tools (`MAX_SESSION_SKILLS`,
  `MAX_SESSION_RUNNER_TOOLS`), the first in name order; saving or reading an agent on a CLI
  harness past either returns `leftOut` (per kind, the limit and the names past it), and the
  agent page warns with it in a whole sentence. HTTP tools never travel. A cloud session gets them through `installedToolCaller`
  (`tools/cloud.ts`): one tool per action, called on the server through `InstalledTools`, asked
  before each call like any tool that isn't Dispand's own, and checked again at call time
  (a tool taken back, or an action gone, isn't called). `createEngine` combines that caller
  with the app's (`combineToolCallers`). A Job's CLI session gets its agent's HTTP tools from
  the tools endpoint, `/mcp/job/tools` (`platform/tools-mcp.ts`, the route
  `routes/mcp/job_.tools.ts`): same bearer as the Job endpoint, one tool per action, called through `InstalledTools`. An action's name
  (`exposedName`) is readable words plus a mark made of the tool's id and the action's name
  alone, so it stands for that tool and action for good and an approval can't come to mean
  another (`platform/exposed.ts`; when such a call is asked about, the engine records on the
  question which tool and action it is, `questions.about`, shown in the Inbox and in a chat);
  the endpoint uses the SDK's low-level `Server`, so a tool's JSON Schema is shown as
  it is and never compiled on the server. The runner adds it as the server
  `job_tools` next to `job` (`withJobServer`), and its tools ask like any MCP tool. A call runs
  only if `takeApproval` (`platform/approvals.ts`) finds and uses up an approval: a question of
  the Job's run, still going, of kind `approval`, answered with an allowance, not yet consumed
  (`questions.consumed_at`), for the tool name the CLI asked about
  (`mcp__job_tools__<name>`), canonically equal arguments and the tool as it was asked about
  (`toolMark`: its address, headers and OAuth sign-in, kept in `questions.remember`; a cloud session has it in the key
  its question and its approved call go by). What may be called is read again
  at call time, before an approval is used. An action the agent has a Run for
  (`agent_tool_decisions`: one row per agent, tool and action, `run`, `ask` or `off`; migration 0189) needs no approval, there and in a cloud session (`ask: false` on its spec):
  the Runs start from the actions' `readOnly` (the server's `readOnlyHint`, kept at
  listing), or for a catalog tool from its entry's `unasked` alone (`defaultUnasked`), when `agents.create` or `agents.update` adds the tool, only for actions
  nobody decided yet, and are then changed by `agents.setToolPermission` or a future-run answer (`agents.toolAsk` reads them, with each action's use in the last 30 days, `agents/action-counts.ts`;
  changing permissions is a proposal-only platform grant). A row is the agent's whichever way it has the tool, chosen or with its skill packages. With the workspace's
  strict permissions on (`workspace.setStrictPermissions`, migration 0081), a Run holds only while its `strict_target` (the target with the tool's listed actions and schemas, its
  plugin's commit, the `fingerprint` of each package that brings a tool the agent didn't choose, and the agent's `revision`) still matches
  (`holds`); whatever takes the tool from the agent, points it at another server or takes the action from its listing makes it an Ask (`endLostRuns`, `askAgain`, `endUnlistedRuns`). What each rule protects against: [security/agents.md](../security/agents.md).
  An action's limits are on the same row (`limits`, migration 0229; `agents/limits.ts`): they decide a call by its arguments (`judgeCall`), so a cloud spec's `ask` is then a function of them.
  Every read and write of these rows is in `agents/tool-ask.ts` (a test holds the rest of the code
  to it); `savedPermissions` there is what `toolingOf`, `agents.toolAsk` and proposals read, `unaskedByAgent` what polls do.
  A Job's session start names those actions (`unasked`, their
  exposed names, at most 500; protocol 7), and the runner lets `mcp__job_tools__<name>` run
  without a question for them (the Claude permission hook or Codex elicitation): the CLI
  prompts for the others. A scoped owner answer carries `remember` (protocol 20), after the
  engine validates the offer and writes its decision. An allow adds that exact MCP action to
  the session's cache; a deny blocks it. The engine marks remembered allows consumed so a later
  revocation cannot revive a leftover approval. Workflow runs' CLI sessions have no Job token, so
  no such tools.
- **Memory** (`memory/`): the workspace, each Data table, each agent, and each person with each agent (the `person` scope:
  their private memory, below) have a memory, one
  `memories` row per entry (scope, its table, agent or person and agent, `path`, `name`, a one-line
  `description`, a `type` among `business`, `practice`, `fact`, `reference`, `body`, the
  `author` of its current revision, `accepted_at`, `removed_at`) and every revision, a removal
  included, in the append-only `memory_revisions`. A table's or an agent's memory goes with it, a private one with its person or its agent.
  `memory/store.ts` is the one writer: an entry is checked by `MemoryEntryInput`
  (`memory/model.ts`, which holds the caps: 100 live entries per scope), its path by
  `isMemoryPath` (runner protocol: a safe relative `.md` path of at most 120 characters, never
  `CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md` nor `MEMORY.md`), and writes to one scope are
  serialized by a transaction lock. The index (`memoryIndex`) is never stored: it is made from
  the entries, grouped by type. A person's write makes the person the author; an agent's clears
  the acceptance a person gave (`memories.accept`). Revert brings back the previous revision,
  author included, and restore a removed entry as it last was. The owner's procedures
  (`memories.*`, not tools) back the workspace memory page under Settings (`MemoryPanel`), the caller's private memory first,
  one group per agent (`memories.mine`). `memories.move` takes one of its entries to a shared memory, in one transaction: written there by the
  person, at the revision they read (one changed since is refused) and a path that must be free, and removed from the private one,
  where its history stays.
  Every write is a `memory.write` span and `dispand.memory.writes` (scope, operation, result),
  never a path or a body, and a `memory.written` Audit row in the write's transaction (by the
  person or the Job, on the entry, with `scope`, the table or agent, and `operation`: `add`,
  `update`, `remove`, `accept`, `revert` or `restore`; a person's write included, a refused one
  none).
  An agent's self-learning switch (`agents.self_learning`: targets among `agent`, `data`,
  `workspace`, empty by default) says where its Jobs may write memory. Setting it is part of
  `agents.create` and `agents.update`, grants a Job reaches only through an approved proposal;
  the Job's snapshot keeps the targets and `rightsOf` gives those the agent still has.
  A Job's memory tools (`memory/tools.ts`, `MEMORY_TOOLS` in `platform/tools.ts`) are, like the
  inbox ones, run by `callPlatformTool` through their `run`, which gets the Job's rights. They
  have no bundle: their own `available` rule gives them (`allowed`), `memory_read` to every Job
  and the three writes to a Job whose rights hold a target. A table scope's table goes through
  the call's table check like any other; the rest of the rule (which target, `data` for a table,
  `configure` to read another agent's memory) is `memory/tools.ts`'s. A write is authored by
  the Job (`{ agentId, runId, configure }`); a write refused for its target is a `memory.write`
  span and counted like the store's own refusals, and a read is a `memory.read` span and
  `dispand.memory.reads` (scope, result).
  **Private memory**: `privacyOf` (`workspace/access.ts`) says whether a Job is a private conversation (it reads and writes the
  `person` scope, its person's with its agent, with any target), was consulted from one (it reads no private memory and writes
  none at all) or is neither (it never reaches the scope; a shared conversation is one). It is asked at each start and each call, and
  `writePrivacyOf` at each write, for a session begun before its conversation was shared ([Chats](chats-and-languages.md)). A private conversation
  writes a shared memory only as an item of a proposal its person approved (the day-one setup's business). The store finds another
  person's private entry for no one, whatever id it is given. What such a conversation reads of the scope that it didn't
  write itself is recorded (`conversation_reads`, `memory`), at its start and by `memory_read`.
  `artifact_show` (`artifacts/show.ts`, `ARTIFACT_SHOW` in `platform/tools.ts`) is every Job's,
  in the same way: it stores generated HTML or SVG in `artifacts` (cascading with the run) and,
  in one transaction, a tool message whose `result` is a reference
  (`{ kind: "artifact", artifactId, title, format, size, replaces? }`), published to the open chat through
  `engine.settled`, for cloud and CLI Jobs alike. Snapshots and events carry the reference only;
  `artifacts.get` checks access to the parent Job before returning the code. Its Audit row and its `artifacts.show` span
  hold ids, the format and the size in bytes, never the code or the title.
  The chat shows the reference as a card, but never one that a later card names in `replaces` (only the latest version of an artifact shows) (`components/chat/ArtifactPart.tsx`, the `artifact_show`
  tool of the thread's toolkit, so history replays it without running a tool). Once scrolled into view, the card asks whether its reader lets this
  artifact run (`artifacts.consent`, a row of `artifact_consents` per person and artifact). Run, after a
  warning, gives that consent and Stop takes it back (`artifacts.setConsent`). With it, the card fetches the code and renders it with Generative Frame (`generative-frame/react`,
  opaque-origin `srcdoc` frame, no CDN, height up to 480 px); see [the security model](../security/browser.md). A running
  artifact has Expand: a dialog (so Esc, the focus trap and the focus's return to Expand are
  Radix's) with a new frame filling the window's height, the inline one unmounted, so the
  artifact's scripts start over. The frame is given the app's theme (`styles/tokens.css`, read by
  `useThemeTokens`) and told of each light or dark change. Esc doesn't reach a frame that holds
  the focus: the dialog has a Collapse button.
  `jobs_show` (`jobs/show.ts`, `JOBS_SHOW` in `platform/tools.ts`) shows a Job in the chat. It
  comes with `configure`, the bundle that lists and reads Jobs, and needs no proposal: it only
  writes to its own chat. It takes a Job's id and checks it with `readableRun` as the calling Job
  reads (itself, the workspace's Jobs outside conversations, and, when it is a conversation itself and not a consulted Job, its person's other chats with the same agent; a workflow's run is
  no Job), answering one "Not found" for anything else; then, in one transaction, a tool message
  whose `result` is `{ kind: "job", runId }`, the id and nothing read from the Job, published
  through `engine.settled`. Nothing of the Job is copied: each reader reads it through `runs.get`
  and `runs.stream`, whose one `NOT_FOUND` answers a run gone, never there or not theirs. Its
  Audit row names the Job (`job`), and its `jobs.show` span and `dispand.jobs.shown` count hold
  the result only.
  The chat shows the reference as a card (`components/chat/JobPart.tsx`, the `jobs_show` tool of
  the thread's toolkit, one part per message, so a Job shown twice is two cards): the Job's agent,
  a conversation's first message, its status, its last recorded activity and Open (its run page).
  The card reads the Job through the shared run watch in the background, so every card of one Job
  shows one state and none takes the conversation's stream. While the watch is interrupted the
  card says it isn't up to date, with the time the Job last came; a refused Job shows one line and
  nothing of it. Only the status, an error and that label are announced, in place: an update moves
  no focus and scrolls nothing. The call's own trace line is left out, as an artifact's is.
  The setup card (`platform/readiness.ts`): once an item of an approved proposal that makes or
  changes what runs (a `creates` or `grant` tool, never a spending or memory item) is made,
  `callPlatformTool` adds one tool message to the Job's chat, `{ kind: "setup", runId }`, under
  the run's lock so a conversation gets one, whatever the agent writes. `setupReadiness` reads
  the conversation's applied items (agents created or changed, drafts, tools added, triggers
  created or changed), the tools of those agents (chosen, and required by their skill packages)
  and poll triggers, and gives `steps` (`runner` for an agent whose CLI's runner isn't connected,
  `harness` for a cloud draft while no harness runs now, both marked `draft` or not; `set-up` for
  a draft whose harness exists; `tool-sign-in` for an OAuth tool not connected, `tool-settings`
  for a catalog tool without its settings, by `signInOf`, either `refused` when the server answered
  its sign-in or key with 401 or 403; `item-refused` and `item-not-made` for
  each item of an applied proposal that wasn't made, until an item of the same tool is made after
  it, each made item replacing one, as the agent is told to propose what is left again; one a restart cut
  is `interrupted`, with its `proposalId` and `item`, until the agent settles it, below), the
  steps already `done` (a tool signed in or set, a draft set up, read from the same rows, never
  stored), the Questions still `waiting`, `ready` and a `title` (the business name of its first proposal that
  creates an agent, table or trigger). States only: ids, names and kinds, but for `asked`: the
  steps the agent asked of its person (`setup_steps`, `platform/setup-steps.ts`; free, `configure`,
  a conversation only, at most 20), rows of the table of that name tied to the run, with the agent's
  title, line and instructions. They add the card as an applied item does, without any proposal, but never while a proposal of the conversation waits for its approval (the call is refused: its person would see the list before the setup exists); an
  open required one keeps `ready` false. The card shows their words as `AgentText` does. Their
  person ticks them with `tools.tickSetupStep` (their own run only, as `ownRun` says), audited as
  `conversation.stepTicked` and `conversation.stepUnticked` with the step's id and whether it is
  required, never its words, or say they can't do one (`cant`, `conversation.stepDeclined`): with the
  agent's `otherwise` (what it does instead) it holds nothing back; without one a required
  step wakes the agent at once, and holds `ready` back until the agent removes it or its person does
  it after all. The agent settles an `interrupted` item with `setup_steps` too (`settle`, `settleInterrupted`,
  `platform/proposals.ts`): made, as the element it found, or free to be made again under the same approval; a
  manager's step's proposal is then applied again. The Job reads it with
  `setup_readiness` (`configure`) and in `proposal_apply`'s output (`setup`); its person with
  `tools.setupReadiness`, their own run only. The card (`components/chat/SetupPart.tsx`) reads
  it live and puts each step's action in place: `ToolSignIn` with the run's id, so the callback
  comes back to the conversation (`/assistant` for a Job of an enabled chat trigger, the Job's page
  for a button, scheduled or other Job), and `CatalogSettings` for a manager, with app-written instructions that open.
  What is done stays, ticked, under a count of the person's steps; a list done whole is folded when the
  conversation is opened again. `components/chat/SetupBar.tsx` shows its person the next required
  step above the composer, from the same read and with the same rows. Which step is next, if any, is
  one pure function (`nextStep`, `platform/setup-next.ts`) that the bar, the Inbox and the bell use. The platform skill's done
  rule (`references/setup.md`) tells the agent to call a setup ready only when it is.
  A step done from the card wakes the conversation's agent with no message from its person
  (`Engine.wakeChat`, `engine/chats.ts`): the sign-in's callback (`finishFlow`) and
  `tools.fillSettings` given the card's run (checked as the caller's own, as `tools.authorize`
  does) call it once the tool goes from being a step (`blocksSetup`) to not being one, and so does
  `tools.authorize` when a manager enters the client of a tool of private accounts, its whole step;
  `harnesses.create` given the card's run calls it once the harness it adds runs now (a cloud
  model, `model-connected`, or a CLI whose runner is connected, `runner-connected`); a CLI saved
  while its runner was away wakes it once that runner connects (`wakeSetupsOnRunner`, from the
  hub's catch-up): a running conversation of the harness's owner with a setup card (not a
  personal subscription's chat, whose turns are its subscriber's to start), whose
  readiness has fewer `runner` steps with that runner connected than without, once per harness
  (a conversation holding that harness's event isn't woken by a later reconnect), its owner as the
  actor; and `plugins.setUp` given the card's run (checked as the caller's own) calls it once it
  makes a drafted agent that conversation waited on (`agent-set-up`, the agent's id and name). It goes
  through the chat's own input path (`chatInput`: the root, the run and the chat step locked, a
  new root for the turn, its slot, `Engine.deliver`), as an input row of Dispand's: `role` `user`
  with no sender (`owner_id` null) and `result` `{ kind: "event", event, toolId | harnessId | agentId, name }`. The
  session reads a fixed sentence (`WAKE_TEXT`) that names no tool and says it isn't the person's;
  the thread shows the event as Dispand's line (`EventPart`), and a fresh session's retell
  (`earlierConversation`) leaves it out. A tick wakes it too (`steps-changed`), but only the one that
  leaves no required step to the person. It wakes only a chat with a setup card whose session
  started, open or completed after a quiet while (then taken up again, as by a message), its root
  going on (a paused or over-budget Job writes nothing, not even a hold), no turn under way, nothing
  queued, no new model choice pending (the person's next message applies it), and whose newest input isn't a wake still unanswered, read under the chat step's lock: two
  steps done at once give one turn. Otherwise the turn is owed: `runs.setup_wake_at` is set, in the
  tick's own transaction for a tick, so no moment loses the last one. It is given as one `steps-changed`
  wake when the turn under way ends (after its person's queued messages) or at a scheduler tick, once
  nothing holds the chat any more (a pause, a budget, a Question, a restart). It is cleared by the
  wake it gives, by the agent reading the setup itself, by a required step unticked before that, and
  when the chat can take no turn any more or its person may no longer open the workspace. Each wake writes `job.woken` (the tool's, harness's or agent's id and the event's kind) and counts
  in `dispand.setup.wakes`.
  Drafts (`plugins/drafts.ts`): `agents_draft` (`agents.draft`, a grant, a Job's call only, under
  the manager gate as any configuration write) keeps an agent definition (the plugin file format,
  with `harness: "cli" | "cloud"`) in the generated plugin the item names, replacing one of the
  same name. A generated plugin's Set up refuses a cloud harness for a `cli` draft, and the agents
  it makes aren't its elements: removing it keeps them. It has no agent id, so no item, trigger or Job can name it. It
  is set up while the plugin's `created.from` names a live agent made for it: a manager's Set up
  (`runItemsAsOwner`), or an `agents_create` of a proposal with that plugin under the draft's name
  (`recordInPlugin`), on a CLI harness for a `cli` draft. A runner counts as connected as `harnesses_limits` says (`hub.isOnline`).
  Every start the engine sends for a Job (`launch`: the first, one sent again after its runner was
  away or its slot came, a resume) reads its memory again (`memory/read.ts`), and the stored
  start never holds it; a resumed cloud session keeps the new system prompt for its next calls.
  `memoryForJob` takes the workspace's, the agent's, for a private conversation its person's private one, and, with `data`, every table within the
  Job's tables now (a primitive trigger's table first, the others by name), and for a Job with
  `configure` leaves out, and counts, the entries a Job without it wrote and no person accepted.
  `fitMemory` is the one fill rule of its renderings: every scope's whole index first (a table or the private memory
  whose index no longer fits is left out whole), then entries in order until one doesn't fit,
  within the rendering's budget, measured on what is sent, the closing line ("More memory, with
  memory_read: …") included. The system prompt gets `memoryPrompt` (96,000 characters at most)
  after the agent's instructions; nothing is snapshotted, and workflow agent steps get none. The
  read is a `memory.prompt` span (counts only) and `dispand.memory.prompts` (none, whole, cut).
  On a runner the same reading, but the private memory, also goes as files (`StartFields.memory`, protocol 13): the
  engine hands it to `CliHarnessAdapter.start`, which serializes the start without it and fills
  `memoryFiles` within what that leaves of the 1 MiB frame less 32 KiB, measured in UTF-8 bytes
  of each file's JSON (each scope's `MEMORY.md`, then entry files with their frontmatter; the
  closing line in the workspace's `MEMORY.md`), a `memory.files` span and
  `dispand.memory.files` (none, whole, cut). The runner writes them under the run folder's
  `.dispand/memory/<workspace|agent|tables/<id>>/` (`apps/runner/src/memory.ts`), emptied at
  each start and removed when the session ends, and the runner prompt's block says where they
  are.
- **Skills in cloud sessions** (`skills/cloud.ts`): the way Agent Skills work. At every model
  call `sessionSkills` reads the skills of the session's packages (`sessionTooling`: for a Job,
  its snapshot's that the agent still has); the system prompt lists each skill's name and
  description (`<package>:<name>` when two packages share a name), and the built-in
  `read_skill` (`cloud/builtins.ts`, a name `tool-names.ts` reserves; offered only when there
  are skills) reads one file of one of them, `SKILL.md` first, without asking the owner. A call
  reads the skills again, refuses a path `isSafeRelativePath` refuses (`..`, `.`, absolute,
  backslash), and looks the file up by its exact stored path `<skill>/<path>` in that package:
  nothing is decoded or normalized and no filesystem is involved, so an encoded path names no
  file. A missing file's answer lists the skill's files; a file that isn't UTF-8 text is
  refused; a longer one than a tool result may hold is cut. Each read makes a `skill.read` span
  and counts in `dispand.skill.reads` (how it ended only).
- **What polls may read** (`tools/pollable.ts`): `tools.pollable` (the owner's list, migration
  0042; null: the actions the server marks read-only) says which of a tool's actions a poll may
  call, and `isPollable` adds that no agent holding the tool must ask before using it (the
  action has a Run that holds for every agent that chose it; an agent that has the tool only through a
  skill's required tools never lets a poll read, whatever it may run in a Job). `tools.pollable` and `tools.setPollable`
  (one action at a time, so an outdated page never undoes another's choice)
  are the owner's (never platform tools); the tool sheets show each action's state and why one
  isn't polled. Polls check `isPollable` when a trigger is made and at every dispatch.
- **Proposals** (`platform/proposals.ts`, table `proposals`, migration 0034). Agent items save
  `toolPermissions` beside their parsed input: explicit overrides, retained permissions on
  updates, or defaults computed when prepared. `itemsView` exposes these as `tools[].runs`;
  `takeItem` returns the saved permissions for the procedure, without re-reading defaults.
  Each permission carries a target binding, checked under the agent write's tool-row lock;
  `tools.permission_revision` (migration 0064) increments on each retarget, so pointing a tool
  back does not make an old approval valid again.
  Plugin setup uses the same preparation and execution, with a preview digest checked before
  writing. Old pending agent grants lacking a permissions snapshot must be proposed again.
  A tool of the
  registry marked `grant` (`agents.create`, `agents.update`, `agents.setToolPermission`,
  `agents.delete`, `tables.delete`, `fields.delete`, `fields.retype`, `triggers.create`, `triggers.update`, `triggers.hold`, `triggers.release`, `triggers.delete`, `tools.add` (an address and no
  headers; `tools.create` stays the owner's) and `tools.delete`;
  a tool's name is its path in lower case with `_`) is refused by `callPlatformTool`
  unless `takeItem` uses up a matching item of an approved proposal of the Job: one
  transaction that locks the Job's approved proposals and marks the first unused item with
  that tool and canonically equal input (`canonical`, `platform/approvals.ts`). Without an
  item, a grant still runs when its `direct` check passes: `triggers.update` has one
  (`ownTriggerOff`: the parsed input is `id` and `enabled: false` alone, on a trigger of the
  owner's whose agent is the Job's and that no person holds), `triggers.hold` another
  (`ownTrigger`: any trigger of the Job's agent), `triggers.release` another (`ownHold`: one of those its agent held itself,
  `held_by_agent`; both checked again under the trigger's lock, as is a deletion, `refuseOnPersonsHold`), and `fields.retype` another (`dryRun: true`, which only
  counts; its `shown` refuses proposing a dry run, and gives the card the count of files the change deletes). `agents.delete`'s `shown` refuses the Job's
  own agent, whose deletion would stop the Job in the middle of its call; the Inbox marks the
  items that can't be undone (deleting a table, a field, a tool or an agent, and changing a
  field's type). `propose`, a
  tool with no router path (`PROPOSE`, handled in `callPlatformTool`), stores a draft through
  `createProposal`: configuration writes of the Job's bundles only (`grant` tools, and the
  others marked `write`: `tables.create`, `tables.rename`, `tables.setPrimitive`,
  `fields.create`, `fields.update`, `fields.reorder`, and the memory writes `memory_add` and
  `memory_update`, refused when proposed outside the Job's self-learning targets through their
  `shown`), inputs parsed by the tool's schema
  and stored as parsed, storable text, at most 60 items and 64 KiB. An input may hold
  `{ "$item": n }` where an id goes, `n` an earlier item whose tool creates something
  (`CREATES`: `tables_create`, `fields_create`, `agents_create`, `triggers_create`,
  `tools_add`); it is parsed with a random placeholder id in its place (also checked against
  the Job's tables, so a Job limited to some tables can't name a table it creates) and stored
  as the reference. A `write` call matching an unused item uses it too (a tool with a `run`,
  such as `memory_add`, takes it before it runs), and a call made as an
  item is `pending` from when it is taken until its call ends, then records on it the id its
  output carries (`createdId`) or, when the procedure refused it, `failed`; `takeItem` compares a call with an item's input whose references are replaced
  by those `createdId`s (an item naming one with none can't match). `proposal_apply`
  (`APPLY`, also handled in `callPlatformTool`) checks the proposal is the Job's and approved,
  then calls `callPlatformTool` for each unused item in order with that item's position (`at`:
  only that item may be taken, and a call that can't take it is refused), stops at the first
  refusal or at a `pending` item (another call is making it; one still pending past `MAKING_MS`, longer than any call
  takes, was cut short and is closed by the hourly sweep or the Job's next take or apply, on any process: made or free
  again as its Audit row says, else `interrupted`; a late write whose Audit row commits with it then fails, `checkStillMaking`,
  and a late outcome changes nothing unless the item is still `interrupted` from that very take), and
  returns each item's outcome; no transaction spans items (some reach the
  network), so a later call goes on from the first unused one. It is traced
  (`platform.proposal_apply`), counted (`dispand.proposals.applied`) and logged when it stops. `request_approval` takes
  an optional `proposal` id (cloud: `approvalMessage`; runner: `requestApproval`, protocol 8,
  so a runner that would drop the argument is told to update), kept in the question's input. When the engine records such a question it calls `attachProposal` (draft
  to `asked`, with the question's id; `questions.proposal_id`, migration 0035), and
  `Engine.answer` calls `settleProposal` in the answer's transaction (`approved` on a
  person's yes, `declined` on a no). `questions.list` adds `proposal` (`proposalView`, null for anyone but the question's addressee now: the
  items, each with `refs`, the keys of its input that hold ids according to `REFS`, what it
  `creates`, its `createdId` and whether it `failed`, and the names of those ids, a
  table-change trigger's table and fields and what used items created included); the web shows
  it with `ProposalItems`, which reads such a trigger's config in words (`ChangeConfig`) and a
  reference as what the item it names creates. `propose` may name a business (`plugin`, kept
  on the proposal, migration 0053): each time an item's call records a `createdId`
  (through `proposal_apply` or a direct call), `recordInPlugin` adds every `createdId` of the
  proposal's items, by kind, to the plugin
  "Generated: <business>" (`plugins.source = 'generated'`, `created`; no marketplace, URL or
  commit), creating it on first use (one per name in the workspace, `plugins_workspace_generated_idx`). It lists and
  owns nothing: `agents.plugin_id` and `tools.plugin_id` stay unset, and
  `plugins.uninstall` of a generated plugin deletes its row only; `plugins.update` refuses it;
  `plugins.list` names what it lists as it is now, leaving out what was deleted since.
- **Inbox:** every question a session asks is a row of `questions` with a `kind`: a permission
  is an `approval`, a choice or a confirmation a `question` (set when it is asked; migration
  `0030` moved the existing ones). An answer records who gave it (`answered_by`: a user, or an
  agent with its Job and the agent's name then) and when. `questions.list` takes `status: "pending"` (what waits) or `"all"`: what
  waits, newest first, then the 100 latest done items (answered or expired), each with its
  workflow or its agent and trigger, its answer and its answerer, and, while it waits, the consults its Job works on
  (`consultsAbove`), by which a chat's consult line finds it. The page is `/inbox`
  (`routes/_app.inbox.tsx`, `components/questions/InboxItem.tsx`): "Waiting for you", where
  each item is answered in place, then "Done"; `/notifications` redirects there, and the bell
  counts what waits. A person's own conversations whose setup has a required step for them are there
  too, one entry each (`questions.setups`, `platform/setup-inbox.ts`, `components/questions/SetupItem.tsx`):
  worked out at read time from the card's own readiness (`readinessOf`, one batch of reads however many
  conversations) and `nextStep`, never stored, so the entry goes by itself and is never "Done". "Not now"
  (`tools.postponeSetup`, the person's own run only) sets `runs.setup_postponed_at`, with a
  `conversation.setupPostponed` Audit row, and changes nothing in the conversation. It is cleared under
  the run's lock when the agent asks for a new required step (one `setup_steps` call that adds more
  of them than the open ones it removes, so a step reworded in one call isn't new, while one put in the
  place of a step the person can't do is) and when an item of a later approved proposal is made. A
  step asked, ticked or done on the card, an item made and "Not now" tell only that person's bell
  to count again (`attentionChanged`): no push goes. The count (`questions.count`, and `questions.stream` after every change)
  reads what "Waiting for you" lists, with the same predicate and after the same check at use of
  the caller's escalations, so it counts each waiting item once and never one the Inbox would
  not show. `questions.away` (`questions/away.ts`) is the shared read of what a person who was away
  comes back to: their Questions already overdue or due within the next day, what waits for them, by that predicate, and
  what their automated Jobs did since. The Inbox and the bell also hold the person's failures (`jobs/failures.ts`): their own
  runs of the workspace that failed by themselves (not with `STOPPED`, which every stop gives: by
  hand, a declined checkpoint, a revoked consult, a deleted agent), not a consult's Job (the Job
  that asked gets its failure), until acknowledged. `runs.failures` lists them in a Failed group,
  one item per source: repeated failures of a Job's trigger fired by a schedule, an event or a
  poll, or of a workflow its schedule started, are one item with how many and the latest's
  details. A run started by hand (a chat, a Job's button, a workflow's Start), a Stem Job, and a
  Job whose trigger was deleted since (its runs lose the link) are one item each. The bell counts
  each item once beside what waits, with the same predicate and the same source key
  (`failureItemsOf`); completed runs never count, and no push goes for a failure.
  `runs.acknowledge` records who and when on the run (`failure_acknowledged_at`,
  `failure_acknowledged_by`), with a `job.failureAcknowledged` Audit row, and never changes its
  status. The Inbox's item sends its latest run with `earlier`: every failure of that run's
  person from the same source still open and finished no later than it is acknowledged too, each
  with its own Audit row, as each run's Audit lists them; a failure that came after the item was
  shown stays, and a source's next failure starts a new item. The run page acknowledges that run
  only, and its item counts one less. Its person may acknowledge it, or, for a Job they may read
  (`readableRun`, so never another person's private conversation), a manager of its workspace; another person's workflow run, never (`mayAcknowledge`),
  checked at use on the locked run, in the run's own workspace whichever one the request names.
  The run page (`components/runs/RunFailure.tsx`) offers Acknowledge to them, and says who
  acknowledged it and when, to them only; `runs.access`, which the page polls, gives both, so one
  made elsewhere shows there. A chat that shows its run failed, in a visible tab, acknowledges it
  as seen (`lib/seen-failure.ts`, `runs.acknowledge` with `seen`): only for the run's own person,
  so a manager opening it leaves it to them. A chat that reopens clears its acknowledgement, so a later
  failure needs its person again. Migration `0140` acknowledged, by nobody, the failures stored
  before. A failure, its acknowledgement, and a failed chat reopened (`reopen`, which pushes an
  `attention` event) wake only its person's `questions.stream` (`Engine.attentionChanged`, keyed by
  workspace and person), after the transaction commits, so every tab of theirs counts it at once and
  another member's stream learns nothing of it. Nothing answers on the platform's behalf. An agent asks for an approval
  in its own words with the tool `request_approval({ message })` (1 to 4000 characters): the
  call is a permission question whose tool is `request_approval` and whose input is the
  message, so it is an Approval like any other, answered "Approved." or with the denial and
  the owner's reason. A cloud session has it as a built-in next to `ask_user`
  (`cloud/builtins.ts`); on a runner it is a tool of the runner's own `dispand` server (Claude
  Code) or a dynamic tool (Codex), which asks the owner itself (`requestApproval` in
  `apps/runner/src/outcome.ts`) in every permission mode, bypass included, and is never
  allowed for the session. The call waits for the answer however long it takes: Codex puts no
  timeout on a dynamic tool, and the `dispand` server's tools have Claude Code's longest one
  (`DISPAND_TOOL_TIMEOUT_MS`, about 24 days) instead of its default of about 28 hours or a
  lower `MCP_TOOL_TIMEOUT` from the user's environment (checked on Claude Code 2.1.311 and
  Codex 0.167). While a dynamic tool waits, the runner pauses the Codex thread as Codex does for
  its own approvals (`thread/increment_elicitation`, undone once the call returns): in code mode
  (the model writes a script that calls the tools), the script's results are held, so the model
  doesn't keep polling with `wait` while the person decides, each poll a request on the whole
  context, nor end its turn, which drops the call and the person's later answer (once answered,
  it sees the script still running and waits once more). A turn that ends anyway withdraws the
  questions of the thread's waiting calls, whatever turn they came in. We decided a subagent asks the agent that started it, which decides
  whether to ask the person: on Codex, a `request_approval` call from a subagent's thread asks
  nobody and fails with a text telling it to return its question to that agent. On Claude Code, the other tool calls of a turn that asks for an
  approval wait for the answer (from the moment the CLI is about to call the tool), and aren't
  run after a "no"; a cloud session refuses them the same way.
- **Push notifications:** what agents wait on (new pending Inbox items: Questions and Approvals,
  never consults) reaches every browser or device the owner allowed, even with no Dispand tab open,
  through Web Push and the `web-push` library (`packages/domain/src/push/`). The VAPID key pair is
  made on first need and kept in `push_keys`, the private key sealed (`push/keys.ts`). The Inbox's
  opt-in registers the service worker (`apps/web/public/sw.js`), subscribes the browser and calls
  `push.subscribe` with its endpoint, keys (sealed, bound to the endpoint), a label from its user
  agent and the language it shows; subscribing again refreshes those, not its `created_at`.
  `push.list` gives the public key and the owner's devices; signing out calls `push.unsubscribe`
  and drops the browser's subscription. `PushSender` (`push/sender.ts`, started in
  `apps/web/src/server/app.ts`) is woken by `engine.questionChanges` and once at start, and sends,
  10 seconds after the first wake (what comes within the window goes together), every pending item
  to every subscription made before it was asked with no `push_deliveries` row for it: one push per
  subscription, `{ text, count, itemId, waiting }`, `itemId` the newest item, `waiting` how many items wait (the badge), `text` rendered on the server
  from the domain messages (`push.question`, `push.approval`, plural by `count`) in the user's
  Settings language, else the subscription's. A success records a row per item, so a delivered
  item is never pushed again and a restart inside the window loses nothing; a failure is tried
  again a minute later, then twice as late each time up to an hour (only that device: the others
  have their rows); a 404 or 410 deletes the
  subscription. Pushes go through `pushVia(fetch)`: `web-push` encrypts and signs, the tools'
  address-guarded fetch posts (production), within 15 seconds. The service worker shows every push
  under the tag `dispand-inbox`, a failure under `dispand-failed` and a note under `dispand-note`, so neither replaces an Approval's alert (Safari revokes a subscription whose push shows nothing, so a
  focused window gets it too), and a click opens `/inbox?item=<id>`, which scrolls to that item. An
  open tab's own notification says the same sentence, only while its browser has no push
  subscription, so an item alerts once. Telemetry:
  a `push.flush` span, a `push.send` span per device, `dispand.push.sent` by `dispand.result`
  (`sent`, `gone`, `failed`), never the payload.
- **The morning summary:** off by default, at the hour (5 to 11) and in the IANA zone the person chose
  (`notification_settings.summary_hour`, `summary_time_zone`). `PushSender` sweeps every minute
  (`summarize`, `notifications/summary.ts`): for each workspace a person may open where it is past
  their hour and before 11:00 there (noon for 11:00) and no summary was claimed that day, it claims
  the day, then reads `questions.away`'s function from the later of the last summary and seven days ago (24 hours the first time).
  A sweep sends to 5 people at once and reads the clock again before each claim: past the cutoff, or
  once the sender stops, it claims no one more. A minute that comes while one still runs is skipped.
  Nothing to say keeps the claim and sends nothing; else a push of kind `summary` goes to each
  device, and an e-mail where that is on. Reaching them once is enough. A definite refusal (a push
  service's error status, or a mailer's error with `refused: true`) gives the claim back, for the
  next sweep, and keeps where its period starts, so one skipped that day is covered by the next.
  A push service and the mailer have 15 seconds each to answer. After a timeout or an unclear error,
  which may have gone, or with no device left and no e-mail, the day stays claimed and the last
  period is put back, so the next summary covers this one's too. The claim and the last period are a row of
  `morning_summaries` per workspace and person, not of `workspace_members`, which an organization's
  owner may have no row in. The push opens `/summary` (`routes/_app.summary.tsx`), which reads that
  period (`questions.summary`), then `questions.away` over it: up to now on the day it went, up to
  its end on a later one.
- **Stopping a run:** `runs.stop` (`Engine.stopRun`) fails every step of the run still open
  with "Stopped" (a step that never started too), expires its pending questions and fails the
  run, in one transaction, then cuts what the run was doing: a Tool step's call under way is
  aborted (each call has its own signal), and each session's harness is told to end it
  (`HarnessAdapter.stop`). A CLI session gets `session.stop` (protocol 4; the runner stops its
  CLI and says nothing for a session it doesn't run); a cloud session is marked done and its
  tool call under way aborted, and a call being prepared re-reads the session under its lock
  before it runs. Events a stopped session still sends find their step closed and change
  nothing, and a session being resumed re-reads its step right before its start is sent, so a
  stopped run never starts again. A stop that didn't reach its runner is sent when the runner
  comes back: `reconcile` ends every session the runner still runs that no step still going is
  waiting on, whether its rows are still there or went with a deleted workflow or agent. The run page
  has the Stop button (`components/runs/StopRun.tsx`), behind a confirmation.
- **Pages and widgets:** a page is of one workspace: its owner's, holding widgets, or the workspace's (no owner), built by an
  agent: `pages.get` answers the code of its latest version (`page_versions`: one row per approval, with the agent and who approved it), which the page
  runs in a frame (`BuiltPage`, `ArtifactFrame`). An agent with `configure` proposes one with `pages_build` (`pages/build.ts`), which
  names an HTML artifact of its own Job: the proposal's card gets that artifact's code for the person deciding, and once approved the page
  is a copy of it. With `changes` (a page and the version the agent read) it is that page's next version, proposed and approved the same way (`pages_list` and `pages_get` give an agent the one it has):
  refused if the page changed since it was read, and the last 20 versions are kept (`pages/versions.ts`). Any member goes back to one from its Versions, without running the page
  (`pages.versions`, `pages.restore`): a dialog says what that version may do, and a copy of it becomes the next one, approved by them, unless another came in meanwhile. A page that fails,
  or names a table that is gone (`tableGone`), offers a conversation about it and, when it has an earlier version, that. An open page keeps its version until its reader chooses Reload in the notice a newer one brings (going back to a version is their choice too),
  but its calls are refused once there is a newer one. What its code may do is declared with it (`powers`, kept on the version) and said on the card: each power is an entry of
  `PAGE_POWERS` (`pages/powers.ts`), which names the platform tools it gives, whether it can lose data and which changes of rows it makes:
  the card also names the agents whose triggers wait for those, read when it is proposed (`PageShown`). An agent's button and a
  workflow are started by calls no agent has (`START_CALLS`), for the person who has the page open; the Job's cause is the page (`JobCause`), so it has none of their rights. The code calls them with `genframe.callTool`; an open page sends
  each call to `pages.use` (`pages/use.ts`), at most 60 a minute (`lib/page-calls.ts`), and a frame nobody approved gets the examples its own
  code holds. Every member opens, renames and deletes it (at most 50 per workspace). A widget only shows a table of its page's
  workspace. Pages (`pages.create`, `rename`, `delete`; at most 50 per owner and workspace, titles 1-100 characters, duplicates allowed) are listed in Settings › Pages (`/settings/pages`) and shown at `/p/<id>` by the same `PageView`; deleting one deletes its widgets, versions and pins (cascade). The sidebar lists the ones each person pinned (`page_pins`, `pages.setPinned`), in the order they pinned them; a new page is pinned for who made it. A
  widget is a workflow form (`type: "workflow-form"`) with a layout per breakpoint (`lg`, `md`,
  `sm`: grid and columns in `packages/domain/src/pages/layout.ts`, shared with the web
  dashboard, which uses react-grid-layout). A Chat field's widget follows the latest run of its
  workflow through `runs.stream` and shows the chat's questions inline; they are counted in
  the Inbox too, and answering in either place updates both. Widgets showing one run share
  its watch (`apps/web/src/lib/run-watch.ts`); at most 3 run streams are open at once and other
  runs are polled. A watch that only refers to its run (`useRunWatch(id, { background: true })`)
  never takes the last free stream, so the conversation or page a person works in keeps one. An
  interrupted watch keeps its last snapshot and `syncedAt`, when the server last sent it. The
  chat shows a reconnecting notice until a stream event or successful poll arrives. A quiet open
  stream leaves the notice hidden. A run the server refuses to its reader (`NOT_FOUND`, the one
  answer for a run gone, never there or not theirs, learned by any of its reads) is
  `unavailable`: its watch drops the snapshot and ends, and a chat on it says so and takes no
  more messages. A run left to references when its last foreground view closes gives its stream
  back and is polled.
  The cap is per tab: the reverse proxy serves HTTP/2 (`docs/user/self-hosting/reverse-proxy.md`), so several tabs
  don't exhaust the browser's connections.
  Grid and Table widgets (`type: "grid" | "table"`, `table_id` and a `config` of 1-20 field ids, plus a cover
  for a Grid and a default sort for a Table; a database check keeps each type's columns exactly)
  show a table's rows read-only: cards (100 at most, "Open in Data") or a table (50 at a time,
  "Load more"; header clicks sort for the viewer only; a row click opens `/settings/data/<table>?row=<id>`). `widgets.create` and `update` check the fields (and that the cover is a files field and the
  sort field sortable) against the owner's table; a field deleted since is skipped, a deleted table takes
  its widgets with it (cascade). A Number widget (`type: "number"`, its own `filters` and a `measure`,
  checked by the same `summaryProblem` as `rows.summary`) shows one figure of `rows.summary`, read again
  at most every 10 seconds on changes from elsewhere; it says when its field or a filter's was deleted.
  A Chart widget (`type: "chart"`) adds a `groupBy`, checked there too, and `showAs`, `bars` or `line`
  (a line only by a date or the creation time). It is drawn in SVG by `charts/SummaryChart.tsx`, placed by
  `charts/plot.ts` with `d3-scale` (band and linear scales, round ticks); both load with the first chart
  (`React.lazy`), and nothing else imports them. A figure becomes a JavaScript number only to place its
  mark: every figure read is formatted from the decimal text. The widgets and the Data grid refresh from `rows.stream` through one
  `useTableWatch` per tab (`apps/web/src/lib/table-watch.ts`): one stream over the union of the watched tables (20
  at most, the others polled every 10 s), re-opened 300 ms after the set changes, reconnecting with
  backoff and reading everything again after a drop; events are debounced 300 ms. The Data grid
  doesn't refresh while a cell is active, so rows don't move under the cursor; it reads what came
  once the cell is left.
