# Telemetry and Audit

- **Telemetry** (`packages/domain/src/telemetry/`): OpenTelemetry's trace, log and metric
  providers, started once by the app (`startTelemetry`, guarded on `globalThis` for dev
  reloads) and stopped on shutdown. OTLP/HTTP exporters exist only when
  `OTEL_EXPORTER_OTLP_ENDPOINT` (or a signal's own endpoint) is set; log records always also
  go to the process's output (the SDK's console exporter, each as it is emitted, even with
  `OTEL_SDK_DISABLED`). Each exporter sits behind `redact.ts`. Modules take `tracer(name)` and `meter(name)` (resolved at each use, so ones
  taken at load time follow the provider) and record errors with `recordError`. `logError`
  emits a log record (printed once, by telemetry) with the trace, span and Job ids
  (`withJob`). Every procedure runs in a span named after it (`rpc/context.ts`: `rpc.method`,
  `dispand.owner.id`, `dispand.result`) and records `dispand.rpc.duration`; a Job's tool call
  passes the procedure's path. Metric instruments and their allowed attributes are listed in
  `telemetry/metrics.ts`. A cloud model call's span carries the provider's token counts, and
  `dispand.model.tokens` counts them by direction (`input` includes cached input; a provider that
  sends none adds none). They also add up on the call's step (see Cloud sessions in
  `runners-and-harnesses.md`). A plugin's install, update and uninstall each make a `plugins.<action>`
  span (the plugin's id, `dispand.result`) and count in `dispand.plugins.actions`, never a name or
  a value. Better Auth's own spans go through the same pipeline.
  `apps/web/telemetry-preload.mjs`, loaded with `node --import` by `pnpm start`, the image and
  the dev server (`NODE_OPTIONS`), registers the HTTP, PostgreSQL and undici instrumentations
  before anything loads; the import hook wraps only `pg` and `http(s)` (wrapping every module
  breaks the router's import cycles), and `pg` is kept out of the server bundle so it can be
  hooked. `telemetry-requests.mjs` lists the requests that make no span. PGlite has no
  instrumentation: installs on it get no database spans. Each scheduler tick is the root of its own trace
  (`scheduler.tick`, one `scheduler.fire` per due schedule or trigger with its kind, result
  and lag, and a `scheduler.poll` per poll it claimed, which ends with its walk and may outlive the tick);
  a run stores the trace it was created in (`runs.trace_id`, migration 0036). A Job is
  one trace: creating it starts and ends an `engine.job` span in the trigger's or the request's
  trace and stores its id (`runs.span_id`, migration 0077), and `inJobTrace` makes every later
  span of the Job its child, linked to the span that was active (a runner message, a request, a
  restart): its session starts, its runner events, its end, its cloud sessions' model turns and
  tool calls, and its CLI sessions' calls to the Job and tools endpoints. We decided on a parent
  rather than links alone because what a Job did, from its trigger to its tool calls, is then
  read as one trace, and the Audit rows written in that work carry its id. The
  engine traces each session start (`engine.session.start`, inside the Job for a Job), each
  pass of a step's sender (`engine.deliver`, inside the Job too) and each runner event but text
  deltas (`engine.event`, which are only counted), and counts runs
  created and finished (with their duration), questions opened and answered (with their
  wait) and sessions started. The runner hub counts connection attempts by outcome,
  disconnects and messages by type, and traces each message but streamed words
  (`runner.message`, the engine's work inside it). A tool action call is a `tool.call` span
  (the tool's id, the action, how it ended, and `dispand.tool.sign_in`: `shared`, `own`, or why there was none, `missing` or
  `refused`) with its count and duration; a cloud session's
  model call is a `model.turn` span (the harness's kind, how the turn ended, how many tools it
  asked for) with its count and duration. A runner session's token counts are not read yet: they
  need a protocol change. The browser tests run the app instrumented and exporting to a stand-in collector
  (`apps/web/e2e/collector.mjs`); the last spec, `zzz-telemetry.spec.ts`, adds sentinel
  secrets and content and checks none appears in anything exported during the whole suite.
  The standard `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BLRP_SCHEDULE_DELAY` and
  `OTEL_METRIC_EXPORT_INTERVAL` are read by `startTelemetry` (the SDK no longer reads them).
  `deploy/otel/` is an example stack that receives it all (a collector, Prometheus with alerts,
  Tempo, Grafana with a dashboard); `telemetry/examples.test.ts` fails when a metric, label or span
  it names is no longer one Dispand exports.
- **Audit** (`packages/domain/src/audit/`): one table, `audit` (migration 0059), and one writer,
  `recordAudit` (`record.ts`). A row holds its workspace (`workspace_id`, migration 0103: given
  by the writer, or its Job's run's), the person it is filed under (`owner_id`, set to null when
  that person is deleted: the row stays), who (`actor`: a person, a Job, an agent
  acting unattended outside a Job (a trigger's firing or poll, and the Job it makes; migration
  0104 turned earlier scheduler rows for an agent into the agent's), the scheduler (work no
  person, Job or agent did: retention's, a budget's, and rows written before 0104 for no agent), or
  Stem for a call of before migration 0184 (`stem`, below), plus `actor_agent_id` for the agent filter), the Job, the action (a closed list, `AuditAction` in
  `model.ts`), the resource (type and id), the result (`ok`, `refused`, `failed`), details and
  the trace id (`currentTraceId()` when written). Details are a strict Zod object of ids, names,
  counts and kinds, and a budget's amounts (an unknown key, or a kind or id that isn't shaped as one, throws), each
  string cut at 200 characters and the whole at 2,000, any value equal to a secret the process
  opened dropped (`isOpenedSecret`, the check `telemetry/redact.ts` makes): the structure is the
  redaction. `recordAudit` writes in the transaction of the change it records, so a rolled-back
  change leaves no row; `recordAuditAfter` writes after a call outside the database and only
  logs and counts a failure. Only Jobs (`runs.source = "agent"`) have rows. Written today: the
  engine's `createJob` (`job.created`, its actor whoever called it: the person, the asking Job of
  a consult, else the scheduler), `openSession` (`job.queued` when the start waits for a slot,
  `job.started` with the harness and runner) and `resume` (`job.started`, `status: resumed`),
  `syncWaiting` (`job.waiting`, once per change of the run into `waiting`) and `finishRun`
  (`job.finished`, or `job.failed` with `reason` `stopped`, `stopped-checkpoint`, `stopped-left`,
  `stopped-move`, `consult-revoked` or `failed`, threaded from `stopIn`, never the error's words; a Job
  with a runner check adds how it ended, `check` `passed`, `failed`, `timed_out`, `not_run`, `lost`, `cut`,
  `stopped` or `running`, and its `runnerId`, so a check that ran on past a stop shows); the
  scheduler's firings that end with no Job for good (`job.skipped`, on the trigger, with the fire
  status; `deferred` and `stopped` write nothing, but a Take next row stopped by a declined chain: `firing` `take`,
  `reason` `stopped`, with the change's id, the Job whose checkpoint it was as its Job and the Job whose write it was
  as `writerJobId`: a Job reads it only if it may read both); `recordInteraction`, in the transaction of the
  question it records (`question.asked`, `question.answered`, `question.expired`, on the question,
  with its kind and, for an answer, the decision as a kind and who answered: a person or an
  agent's Job, the actor), so a checkpoint's Approval and a consult are Questions' rows too;
  `pause` (`checkpoint.reached`, on the root, by the Job that reached it, with the count of Jobs)
  and `settleRoot` (`checkpoint.answered`, `approve`, `dont-ask` or `decline`, or `no-jobs` by the scheduler for a root with no Job left to ask on, and on these last two the
  count of held events marked processed and of Jobs stopped: one row, the events keep their own
  record); a consult asked (`consult.asked`, by the asking Job, naming the consulted agent) and
  each way it ends (`consult.ended`, `outcome` `answered`, `refused`, `failed` or `stopped`, the
  consulted Job named, by that Job when it answered, else the asker's; and again, `stopped`, when a
  right taken back replaces a consulted Job's answer recorded and not delivered yet, a failure or
  refusal replaced so writing no second row); and every platform call
  (`callPlatformTool`, `platform.call` with `recordAuditAfter` in a `finally`, or in the transaction of a table's, a field's or a row's change through `auditCall`, reads, refusals and
  each item of `proposal_apply` included, so a write leaves its call's row and the row of what it
  changed): by the Job, `details.tool`, `reason` for a refusal (`unknown-tool`, `over`, `bundle`,
  `invalid`, `not-found`, `needs-proposal`, `item-used`, `refused` from a Job's own tool, or the
  procedure's `ORPCError` code in lower case), `tableId` only for a table of the owner's within
  the Job's, `proposalId` and `item` for a proposal's item; the resource from `auditResource`
  (`audit/resource.ts`: its type from the tool, its id only from what the call created or
  returned, never from a refused call's input); a Job's call of one of its agent's tools
  (`tool.call`, `audit/tool-call.ts`, written after the call by `tools/cloud.ts` for a cloud
  session and `platform/tools-mcp.ts` for a runner session, where the Job is known, not by
  `InstalledTools`, which serves Tool steps too): on the tool, by the Job, with the tool's name
  and the action, `ok`, `failed` (`reason` `tool-error` when the tool reported an error,
  `call-failed` when it couldn't be reached) or `refused` (`not-approved`, a runner call with no
  approval of its own); a Job's git push Dispand staged for `publish_branch` (`tool.pushStaged`, `git/push.ts`, in the
  transaction that keeps it: on the tool, by the Job, with the staging's id, the one it replaced and its counts of
  commits and files, never the repository, the branch or what the commits hold); and each poll that ends (`poll.run`, on the trigger, by the scheduler for
  the trigger's agent, with the tool, the action, `status` `baseline`, `polled`, `skipped` or
  `failed`, and `found`, the new items it recorded; in the claim's transaction for a poll skipped
  before its call, after the call otherwise); and each event of a primitive table, when
  `recordEvents` appends it, in the write's transaction (`event.recorded`, on the row, by the
  person or the Job that wrote it, with the table's id and name, the event's id, the operation
  and how many fields changed; never a value, and nothing for a workflow step's write); and
  each memory write (`memory.written`, see Memory): a Job's
  write leaves its call's row and this one, whose event id is the one the Jobs it fires name in
  their `job.created`. A runner session's calls of the runner's own MCP
  servers never reach the server: their permission prompts are its Approvals' rows. A trigger's
  life, in its change's transaction (`triggers/procedures.ts`): `trigger.created`, `trigger.updated`
  (with `fields`, how many settings the call gave, and `owner` `changed` or `workspaceKey` `on`/`off` when a take-over
  or the schedule's key changed them; none for a call that changed only who opens it), `trigger.accessChanged` (who opens it changed, from its
  form or `access.set`, with its setting, `access`; none when it stays as it was), `trigger.held`, `trigger.released`, `trigger.dropped` (with `items`, how many), `trigger.takenAgain` (a failed or stopped row of a Take next list put back on it, `items` 1) and `trigger.deleted`, by the person or the Job; `trigger.workflowSchedule` for the
  same change of a workflow's schedule, about the workflow;
  with the agent's id, the trigger's name ("Private trigger" for a private one, here and in every row that names it, each left out of the list of whoever may not open it) and its kind (`triggerKind`), never its config or
  instructions, and `instructions` `changed` when a manual trigger's
  own did or, with `scope` `agent`, when the chat its agent opens on now has others; `trigger.deleted` only
  for the row the call's delete removed, or one a plugin no longer has while its agent stays; and the "Chat" trigger `agents.chat` makes for an agent that has none
  (`ensureChat`), by the person who opened it. An edit of an agent, in its transaction
  (`agents/audit.ts`): `agent.updated`, with the agent's id, for its page's save, a tool's
  permission, a command rule removed, an answer remembered for its next Jobs and a table its Job made, and for what a removal takes
  from it (a table, an agent it may consult, a plugin's tools and skills). It says which kinds of settings changed, each as `changed`, never
  what they were or became: `instructions`, `access` (its skills, tools, tables and bundles, whom it may consult, its escalation mode and whether it asks agents first) and `permissions` (with the
  tool's id or the CLI's kind, one more row for each further tool); a new name or model writes a row with none. An edit of a harness:
  `harness.updated`, with its kind, `address` `changed` when its provider or address did, `instructions` when its own did, `permissions` when its permission mode did, and the runner it
  moved to; never the address. A harness made or removed: `harness.created` and `harness.deleted`, with its name and kind, and a new limit of sessions working at once (`harnesses.setLimit`): `harness.updated` with `maxWorking`, the new count, and none when it is the same. A tool made (by hand, from the catalog or a plugin's server) or removed: `tool.created` and `tool.deleted`, with its name (`toolName`), never its address; a skill made or removed: `skill.created` and `skill.deleted`, with the package's name (`skillName`). Each is written in the transaction of the change. A plugin's install and uninstall make and remove their tools, skills, agents, tables and triggers together, so each writes one row on the plugin, in its transaction, instead: `plugin.installed` (`pluginName` and the counts it made: `skills`, `tools`, `agents`) and `plugin.uninstalled` (`pluginName` and the counts that left, by kind, with `kept` for the elements that stayed as the owner's own; `triggers` counts the plugin's own, and the triggers of agents that went leave their own rows with them); the agents an uninstall removes also leave theirs. A plugin's update writes `plugin.updated` the same way, with `pluginName`, `added` (the definitions the new version offers, made afterwards from Set up, so not made by the update), `dropped` (the elements it removed) and `kept` (those dropped it left as the owner's own); the elements it removes leave their own rows too. A save of a skill, a plugin's update and a decided conflict included: `skill.updated`, with the package's id,
  `content` (its text) and `access` (the tools it brings). A tool pointed elsewhere, or one of its actions turned off or on for the workspace:
  `tool.updated`, with its id, `address` or `permissions`; `content` when it is a plugin's own server and the plugin's update brought another
  version of it, or it was kept without its plugin, which starts it. A choice of whether polls may read one of its actions (`tools.setPollable`): `tool.updated`
  with `polls` `changed`, the action's name (`action`) and the choice (`status` `on` or `off`), in the transaction of the choice; none when the stored choice is already the same (the first choice for a tool still on the server's own defaults is a change). A tool's new name, or fewer headers or another way to sign in with no sign-in or move to say it,
  leaves one with no detail. A tool signed in through OAuth, or given other credentials where it is:
  `tool.signedIn`, with its id and nothing of the account. One whose OAuth sign-in ends without another (a client entered or removed, OAuth left
  for no sign-in, or its account disconnected by who connected it): `tool.updated` with `operation` `signed-out`, written with that change, as the next sign-in may never be made.
  For a private account, both name whose it is (`userId`), but for a change of the tool that ends everyone's, which leaves one `signed-out` with none.
  `tool.accessChanged` (`access.set`): who may use a tool's shared account changed, by the person, with its setting (`access`) and, when they took it over, its new owner (`userId`).
  A private account made shared: `tool.updated` on the private tool with `operation` `shared`, whose it was (`userId`) and the new tool (`toolId`), beside that tool's own `tool.created` and `tool.signedIn`. A native plugin's grant, its end with the plugin included, says whether the agent's set changed (`access`), and its
  approved version, by itself or with the plugin's update, whether it is another one (`content`). A native plugin's preference per runner and CLI
  (`runners/workspace-plugin.ts`): `plugin.nativeDeclined` when a person removes it there, so later
  reviews there leave it unticked, and `plugin.nativeDeclineCleared` when they install it there
  again, one row per harness whose preference changed (`runnerId`, `harnessId`), none when it
  didn't or when an update's move removes it. Strict permissions (`workspace.setStrictPermissions`): `workspace.strictPermissionsSwitched`, on the
  workspace, by the person who switched them, with `status` `on` or `off`, and none when they were so already.
  The checkpoint (`workspace.setCheckpoint`): `workspace.checkpointChanged`, on the workspace, by the person or the Job that applied an approved item, with
  `checkpointBefore` and `checkpointAfter`. The organization's files limit (`workspace.setFilesLimit`): `workspace.filesLimitChanged`, one row in each of its
  workspaces, by its owner, with `filesLimitMibBefore` (absent for no limit) and `filesLimitMibAfter`. Each is written in the change's transaction, and none when the value is the same. A workspace team (`workspace/teams.ts`): `team.created`,
  `team.updated` and `team.deleted`, with its name (`teamName`), its former one on a rename (`previousName`), and how many people were added and
  removed (`peopleAdded`, `peopleRemoved`) with their ids, never its description; a change that changes nothing, and a person's leaving with their access, write none. A table marked for managers only, or opened again (`tables.setManagersOnly`): `table.updated`, on the table, with `managersOnly` true or false, and none when it was so already. A run that first uses such a table, gets a consult's answer from one that did, or is started by one (`engine/managers-mark.ts`): `job.managersOnly`, on the run, with the table's id, the consult's and the answering Job's, or the id of the consult or event that started it, counted by `dispand.runs.for_managers`. A page the workspace has (`pages/procedures.ts`):
  `page.renamed`, `page.deleted` and `page.restored` (an earlier version made the page again, `pages/versions.ts`), by the person, with its id; a person's own page writes none, and making or changing one is its call's row. `page.accessChanged` (`access.set`): who opens a page, any page, changed, by the person, with its setting (`access`) and, when they took it over, its new owner (`userId`); a refused save writes none, nor one that changed nothing. `agent.accessChanged` is the same row for an agent, and `skill.accessChanged` for a skill; a skill's rows name it as a restricted item to whoever can't open it, and `skill.deleted` says who it was open to (`access`). `page.used` (`pages/use.ts`): a change the code of a built page
  made, or tried and was refused or failed, by the person who had it open, with the call's name and, once made, the table, the row or how many rows, or the Job or workflow run it started; a change's row in the transaction that makes it (`auditCall`), a refused or failed call's after it. **Budgets** (migration 0147): the `budget` family records a budget's life, on the `budget` resource
  (a limit per Job's rows on its Job): `budget.set` (a person sets, changes or removes a budget, a
  limit per Job, the budget time zone or a model's prices; when an agent applied a proposal, the
  person who approved it is the actor and the trace is that of the Job that applied it; a person's limit on their own
  subscription, `setting` `plan-limit`, with its CLI, `window` and `percent`, absent once removed, is in that person's own list alone; a manager's on a runner's own login, with `scope` `runner` and
  `runnerId`, is in the workspace's),
  `budget.warned` (80% of the workspace budget), `budget.reached`, `budget.answered`,
  `budget.stopped` (Jobs stopped, items dropped), `budget.resumed` (`why`: a reset, a top-up, a raise
  or a removal), `budget.jobLimitReached` and `budget.jobLimitAnswered`; and `job.paused` takes the
  reasons `budget` and `jobLimit`. At a person's own plan limit it takes `planLimit`, with the `window` that holds the Job; their going on
  past it is a `budget.answered` (`answer` `continue`) and the work let go a `budget.resumed` (`why` `continue` then), both with
  `setting` `plan-limit`, so in their own list alone. A hold at a runner's login's limit and what lets it go carry `scope` `runner` and `runnerId`. We decided amounts go in the Audit, since spending more is a grant
  that must be traceable: they are a person's own settings, never content, so details hold amounts in
  cents (`limit`, `spent`, of which `subscriptionUse`, `before`, `after`, `topUp`, `reserve`), a model's
  four rates in millionths of a dollar (after, and `…Before`), the budget time zone (an IANA name
  `Intl` knows), the period (`day`, `month`), the budget's `scope` (`workspace`, `agent`, `trigger`,
  `job`), and fixed words (`setting`, `why`, `answer`); the page shows amounts as
  money, and subscription use apart. Stem's rows are written as any agent's, with their Job, agent
  and amounts; the ones written before migration 0184 had none of these, and still name no one. A change to an agent's budget or limit per Job is filed under that agent (`agentId`), with its name then
  (`agentName`), and one to a trigger's under its agent, with the trigger's id and name then
  (`triggerId`, `triggerName`). **Connected apps**: `connector.granted` (`connector/connect.ts`), written with the grant at the Connect press, with
  the client's label; and `connector.revoked` (`connector/grants.ts`), each on the `connector`
  resource (the grant's id), filed under the grant's person in its workspace; `connector.revoked` is written only by the one end path
  (`endGrant`), in the transaction that ends the grant, with the client's label (`clientLabel`, never its URL) and why
  (`reason`: `person`, `manager`, `reuse`, `expired`, `client`, `never-exchanged`, `access-lost`); a person or the
  scheduler (an end found at use: refresh tokens gone, access lost) is the actor. **Access tokens** (`tokens/`):
  `token.created`, `token.revoked` (`by`: `self` or `manager`) and `token.ended` (`reason`: `accessLost`), on the `token`
  resource (the token's id), filed under its person in its workspace, with its name (`tokenName`) and read groups (`groups`),
  never the token or its digest; both ends are written only by `endTokens`, in the transaction that deletes the token. One
  past its end date writes none.
  What a person does to their own account through Better Auth is written through one callback (`AuthOptions.audit`, built by the
  app on the domain database with `auditPerson`), one row per workspace they can open, on the `user` resource: `profile.signedIn`
  for a completed sign-in only (an email and password that made a session, or the two-factor sign-in code or backup code that did;
  never the password step before a code, nor any other session the server makes, as a password change that signs out the
  other devices does), `profile.signedOut`, `profile.passwordChanged` (Your profile's form; the setup code's reset writes
  `profile.passwordReset`), and `profile.twoFactorEnabled` and `profile.twoFactorDisabled`. None holds an IP address, a device or a
  user agent, and a row that can't be written is logged and stops none of them. `audit.download` (a manager's, never a Job's) gives the
  10,000 newest rows the page's filter keeps, with the page's columns only and whether more matched, and writes
  `audit.downloaded` on the workspace with the count (`items`), never the filter, when it gave at least one row; if that row can't be written, nothing is given.
  `audit.list` (the workspace's rows, each person actor named, "you" for the reader; owner, or a `configure` Job as
  `audit_list`, which gets only rows naming no table or one of its own, no run it can't read and none of a person's account rows (`ACCOUNT_ACTIONS`: every `profile.*` action but `profile.updated`); each row says which of the Jobs it names its reader can open (`openable`), and the page links those alone, and which of the others are in a private conversation (`inPrivate`), which the page says beside the id; keyset pages of 50 on
  `(at, id)`, the cursor carrying `at` to the microsecond) filters by actor type, agent, Job,
  action or family, resource, result and dates, and by the person who acted (`userId`, which `audit_list`'s schema leaves out); `audit.traceUrl` gives the page
  `DISPAND_TRACE_URL`. Each row counts in `dispand.audit.rows` (by action, and `failed` for a
  write that didn't go through). Retention: `sweepAudit` (`sweep.ts`, span `audit.sweep`,
  counted in `dispand.audit.swept`) runs beside `sweepAttachments`, on boot and hourly, and
  deletes each workspace's rows older than its organization's `organizations.audit_retention_days` (1 to
  3650, 730 by default), per workspace (`eachScope` over `auditSweepScopes`), in batches of 1,000 until none is left; events and memory are not
  swept. `organization.retention` and `organization.setRetention` (which also set how long an archived person is kept, and
  how long run content is: [Retention](retention.md)) are the organization owner's only, in `NOT_TOOLS`.
