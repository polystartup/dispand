# Workflows, the engine and Jobs

- **Workflows and the engine:** a workflow (`packages/domain/src/workflows`) is a manual
  trigger (Button or Chat) or a schedule trigger (a 5-field cron read in an IANA timezone,
  a new one's the workspace's budget time zone, or the browser's until one is set, that gives `scheduled_for`; `schedule.ts` checks it, finds its fires
  with `croner`, and maps it to the editor's presets. Across a DST change, a time the cron names
  (a 02:30, or one in a list or range) fires once: on its first pass when the hour comes twice,
  at the end of the gap (03:00 in Paris) when it never comes, unless the gap runs to midnight
  (Nuuk's, from 23:00), which skips it that day as cron-parser did; a cron with `*` or a step in its
  minute or hour fires in real time, on both passes of a repeated hour and never in a skipped
  one. `asSaved` reads the forms cron-parser, used before, accepted as it did: names as its
  numbers (`SUN` is 0), `5/15` runs to the field's end, and a step longer than its field keeps
  only its start, and `*#2` is `0-6#2`; `cronProblem` refuses a colon, which croner reads as a
  one-time date. croner looks 50 years ahead, or back, at most: past the longest gap between two
  fires (40 years, a 29 February on a given weekday), and a bound on the CPU a cron whose times
  all fall in DST gaps costs) and steps (agent, condition, data) joined by edges; edges out of a condition carry
  its `branch` (`then` or `else`) and it gives `matched`, from `evaluateCondition` (`condition.ts`) on an
  upstream value. `workflows.delete` (the editor's menu, behind a confirmation) archives it
  (`archived_at`), refused while one of its runs is going: it no longer lists, opens or runs, its
  schedule and widgets go, and its runs stay as history (`workflows.get` with a run's `version`
  still reads it, and `runs.list` names it). Each save that changes it is a new
  row of `workflow_versions`, and a run keeps the version it started on. Prompts reference
  upstream outputs as `{{key.field}}` (`template.ts`), filled by `renderPrompt`
  (`engine/prompt-data.ts`), which puts each value someone else wrote in a data block; an agent-driven node's expected outputs are derived
  from those references and the values conditions compare (`derive.ts`; other nodes give a fixed list, `sourceFields`), and `validateWorkflow` refuses unknown or non-upstream
  references and cycles before a run starts. A for-each loop step (`loop.ts`) runs its body, the
  steps whose `loopId` is its id, once per item of a list from upstream (`parseList`: a JSON array
  only; a list wired to an agent asks it for one), one iteration after another, at most
  `maxIterations` (1-100, default 20) times; loops don't nest, and no link crosses a loop's edge
  (a body's entry steps have no incoming link). A body step waits for its loop, so it may read
  what the loop's upstream gives, and from its loop `item`, `index` (from 1) and an object item's
  fields (`itemValues`); after the loop, steps read only its `count` and `results` (one object per
  iteration, its body steps' outputs by key), never a body step. A data step (`data-steps.ts`) creates a row, updates one or finds rows of
  one table; each input (one per selected field, files excluded), update-row's row id and each
  filter's value is a `Source`: a literal, or a `Ref` to an upstream node's output by node id (so renaming keeps it). A new
  input is wired to the nearest chat or agent step upstream (`setDataFields`), whose expected
  outputs then carry it with the field's name, table and type as description. A data step gives
  a fixed list (`DATA_OUTPUTS`): `row_id` (create and update); `count`, `row_id` (the
  first match, `""` if none) and `rows` (JSON, one object per row: `id` and each field's name
  and value as text) for find-rows. `validateDataSteps` checks them against the tables as they
  are (table and fields still there, no file field, literals that fit, filter ops of the
  field's type); `workflows.update` refuses a table that isn't the owner's, `runs.start` a step
  `validateDataSteps` flags, and `tables.delete` (`CONFLICT`) a table a workflow's current
  version or an active run uses (`tableInUse`). The engine runs a ready data step inside the
  server (`engine/data-step.ts`, `runDataStep`) in one transaction: it claims the step (pending →
  running, so a replayed event or a second advance does nothing), parses every value with its
  field as the field is now (the table locked `FOR SHARE`), writes through `writeRow` or finds rows
  in creation order, then completes or fails the step with the owner-facing reason (naming the
  field and value), so a step never writes part of a row and writes it once; the rows it wrote
  are published on `DataEvents` after the commit. A Tool step (`ToolStep`, `tool-steps.ts`)
  calls one action of an installed HTTP tool:
  `toolId`, `action` and `inputs`, one `{ param, source }` per wired top-level parameter of the
  action's `inputSchema` (an array, so a parameter named `__proto__` is just a name). Picking an
  action (`pickAction`) drops inputs it doesn't have and wires each required parameter to the
  nearest chat or agent step upstream, which is asked for a value named after the parameter
  (`outputNameFor`, shared with data steps), with the parameter's description and type as the
  expected output's description; optional ones start unwired. It gives `result` (the call's
  text) and each top-level field of its structured result, or, without one, of its text when
  that is a JSON object (text as is, anything else as JSON, so a list feeds a loop; names a
  value can't take are dropped). Those fields are known only once it answers, so `sourceFields`
  is `open` for it; `validateToolSteps` checks a reference against the action's `outputSchema`
  when it has one, and checks the steps against the owner's tools as they are (tool and action
  still there, an HTTP tool: "Tool steps run HTTP tools; use an agent for runner tools",
  required parameters wired, no unknown or doubled one, literals that fit their type).
  `workflows.update` refuses a tool that isn't the owner's, `runs.start` (and the scheduler,
  through `runIssues`) a step it flags, as does a stopped workflow chat going on with later steps (`reopen`, which checks their agents too), and `tools.delete` (`CONFLICT`, `toolHolder`) a tool a
  workflow's current version uses. At run time the engine resolves each input (`toolValues`: a
  literal; an upstream value, `""` when that node didn't give the field; or the skipped node's
  name) and `coerceArguments` (`tools/arguments.ts`) turns it into the parameter's JSON type
  (`"3"` → 3, `"TRUE"` → true, JSON for arrays and objects); a value that doesn't fit, or a
  required parameter without one ("“name” has no value (“Brief” was skipped)"), fails the step
  without calling the tool, and an optional one without a value is left out. A ready Tool step
  is claimed (pending → running) and its call goes out detached (`track("tool:<step run id>")`):
  nothing in `advance` or `onHarnessEvent` waits on a tool. When it settles the step completes
  (and the run goes on) or fails with the run; an `isError` result fails it with its first 500
  characters. The connector's 5-minute deadline bounds a call. A call is never made twice
  (product rule): `stop()` aborts the calls under way and writes nothing, and `recover()` fails
  every Tool step left `running` with no call under way in this process with "Dispand
  restarted during this tool call: check the tool before running again"; a call that settles
  after that changes nothing (`complete` and `fail` only touch open steps). The call itself goes
  through `InstalledTools` (`tools/executor.ts`), the one way Dispand calls an installed
  tool: the owner's row (by id and owner), `toolTarget` opening the headers for that call only,
  `ToolConnector.callAction`, and a short reason on failure; `connectorToolExecutor` (the
  engine's `ToolExecutor`, built by `createEngine` from `deps.connector`, the app's guarded
  connector) adds the step's coercion and outputs on top. The `mcpToolCaller`
  (cloud agents' tool calls) is meant to call `InstalledTools.find` and `.call` too. A chat or agent step's session gets the
  descriptions from the tables as they are when it starts. The editor's canvas (`apps/web/src/components/workflow`) lays the graph out top to bottom with dagre (`layout.ts`) and changes it only through the model's operations (`addStep` after a node or on a link, `connect`, which refuses loops and links into the trigger, `disconnect`, `removeStep`); a condition's card has a Then and an Else handle and "+", its links show their branch, and a condition added on a link continues to the link's end on Then, so the workflow stays saveable; its panel (`panels/ConditionPanel.tsx`) picks an upstream value, the operator and what it compares with; a loop is one node drawn as a dashed box around its body (`layout.ts` lays the body out first, then the box as one node of the top-level graph, since dagre can't link to a group), the body's cards are its children (`parentId`), its first step comes from the "+" inside the empty box, no "+" inside a loop offers "For each" (`addStep` refuses nesting), and its panel (`panels/LoopPanel.tsx`) picks the list and the cap; every node's size is declared to React Flow (`width`, `height`, `measured`): the editor builds new node objects on every edit, and without it each stays `visibility: hidden` until the ResizeObserver reports again, which sometimes never came; the run page (`components/runs/RunSteps.tsx`) groups a loop's body steps by iteration ("Iteration 2 of 5"), only the latest open; a data step's panel (`panels/DataPanel.tsx`) picks the action and the table (loaded with `tables.get` for the derived descriptions and `validateDataSteps`, whose issues show with `validateWorkflow`'s once every table has answered), then the fields it sets (ticking one wires it by `setDataFields`) or its filters; every value either panel takes from upstream goes through one picker (`SourcePicker.tsx`: an upstream step, the name a chat or agent step is asked for, or a typed value fitted to the field), and rewiring keeps the name, so the value moves from one agent's expected outputs to the other's; a schedule trigger's panel (`panels/ScheduleTriggerPanel.tsx`) offers presets (`toCron` / `fromCron`; any other cron opens on Custom, where a cron `cronProblem` refuses is shown and never saved), a timezone `knownTimezone` accepts (any zone `Intl.DateTimeFormat` takes, `UTC` included; `Intl.supportedValuesOf("timeZone")` only suggests), the next three runs in that timezone, a Paused switch (`workflows.setScheduleEnabled`) and the latest fires; runs lists say what started each run: "Manual", "Scheduled for <time>" (the reader's time), "Table change", "Poll", "Webhook", "Consulted by another agent" or "Plugin changes"; what runs next is decided by one pure function, `nextActions` (`engine/next-actions.ts`), that `Engine.advance` only applies: a pending node whose incoming links are all decided runs when one of them is live (its source succeeded, on the branch a condition took) and is `skipped` when none is, so a join waits for all its branches and runs once; a button or a condition completes there (a condition that can't compare fails its step and the run); every top-level node succeeded or skipped finishes the run. A skipped node's fields that a prompt references are filled in as empty text (`valuesFor`). Each step run has an `iteration` (0 outside loops): a run starts with a row per top-level node; a ready loop fails when its list isn't a JSON array or is longer than its cap (before any iteration), completes with `count` "0" when it is empty, and otherwise goes `running` (no session) and opens iteration 1, a `pending` row per body step with that iteration (`open-iteration`, inserted once); its body then follows the same rules within the iteration, reading that iteration's rows and the item (re-read from the list's stored value), and once every body row is succeeded or skipped the next iteration opens, or the loop completes with `count` and `results` (over 1,000,000 characters of `results`, it fails instead; a failed body step fails its loop and the run). So each iteration's session has its own row and folder, and a run in the middle of a loop recovers like any other. Deleting a workflow locks it, so no run starts meanwhile. `Engine` (`packages/domain/src/engine`) keeps runs,
  step runs, `messages` and `questions` in PostgreSQL and drives sessions through a
  `HarnessAdapter` (`CliHarnessAdapter` over the hub; `createEngine` wires the hub to it).
  Every transaction that ends a run's steps or changes its row locks the run first (`lockRun`,
  `FOR NO KEY UPDATE`): its root's key share, a consulted Job's asker, the run, then its steps
  and questions, then their harness, so two paths on one run (a stop and a step's end, an
  answer and a stop) wait for each other instead of deadlocking. One that locks several runs (an
  agent deleted, consults revoked, a checkpoint declined) takes them and their askers by consult
  depth, then id (`lockRuns`). Agents come before their triggers and runs, by id (`lockAgents`):
  an agent's deletion and a plugin's removal take their agents, then their triggers; an edit,
  an answer that remembers and a consult's ask take the agent before the run; a table's deletion
  locks no agent: it deletes its `agent_tables` rows first, as a plugin's removal takes them
  (with its agents), before its files' organization row. Tables come before agents, by id
  (`lockTables`): an agent's save key-shares the tables it lists after the consult lock and
  before its row, so a table's deletion waits for the save or the save no longer finds the
  table (a plugin's agent holds its plugin first, as the plugin's removal, its update and a
  Stem decision on its table do: a plugin's row comes before its tables, and its own writes take
  it for no key update, so a new row naming the plugin never waits on them). A field naming
  another table, or a primitive table's parent, locks its own table and key-shares the other,
  in id order. A held agent stops new triggers and Jobs
  of it (their insert waits for its lock), so its holder sees them all. `endStep`, `reopen`, `finishRun` and `syncWaiting` throw in a
  transaction that didn't lock the run (`expectRunLocked`). What counts a root's Jobs, pauses or
  settles it, opens a consult in it or moves a chat out of it holds the root (`lockRoot`,
  `FOR NO KEY UPDATE`, taken before any run, or it throws; `lockRootOf` follows a chat that moved
  meanwhile), never `FOR UPDATE`: a run's root key share never waits on it, so a consulted Job
  still in the root its chat moved out of and that chat are locked in either order. Only
  `lockRoot` and `lockRun` lock a root (`root-locks.test.ts`).
  `onHarnessEvent` only writes and returns; replays are dropped per step run by `event_seq`
  (the highest runner seq handled, raised in the same transaction as the event's effects), and
  only the session's own runner may report on it. Starts, answers and chat messages
  carry `delivered_at` (`start_delivered_at`): for a runner's session, set by the runner's
  receipt of the input's number (protocol 43, [acknowledged delivery](runner.md)); for a cloud
  session, once the cloud runner took it. A chat message also
  keeps `written_at`, its first write, when a lost session's delivery is forgotten, so a chat that
  starts fresh elsewhere is told only the messages written before the agent's last answer began
  (`retell`) and is sent the others again. A session's chat messages, steers and answers have one
  sender, its step's (`Engine.deliver`): every other path writes rows and asks it for a pass
  (`ask`), never awaiting it. One pass runs at a time; a call made while one runs makes it run once
  more, and a caller awaiting `deliver` waits for at most the pass under way and the next. A pass
  runs in its run's scope, as its own span (`engine.deliver`). Its input section decides at use:
  it waits (asking again later, never blocking) while its runner's catch-up hasn't decided the
  session; it sends only to a step on a slot whose start was written, and only what each kind's
  gate admits (refused, nothing is written, not even a hold); its root must go on (else the step is
  held, once). Then each row, in its runner's order (numbered rows by number, then answers, then
  messages), is read anew and written in the session's write turn (`inTurn`): one write of a
  session at a time, in the order decided. Every start of the session is decided there too, then
  written and recorded, so a row goes wholly before a start (a resume then reads it as written) or
  wholly after it (it is then carried by it, or numbered after it). Once a start is written, the
  turn asks the session's sender, so what waited for it goes. To a runner's session, the number
  decides (protocol 43): the adapter numbers a row only while it is neither received nor carried by
  a start, no resume of the session is owed (`carry_from`), and an answer is owed as its pass read
  it (as words or not); a number already on the runner's connection is written once. A cloud
  session's rows have no number: what a cloud resume carries is marked delivered in the turn that
  wrote its start, before any row's write that comes after it. On boot `recover()`
  continues active runs; on every runner `hello`, once caught up (a session that ended meanwhile
  is closed by then), `reconcile` handles each open session on it. A runner's session (protocol 43) is decided from the input numbers its runner's `hello` lists and the receipts: listed → what
  it hasn't taken goes now, in number order; absent with its start received → resumed from its CLI
  session id, under a new number, with a prompt carrying again what the lost session's start
  carried and every input numbered after it (the CLI may have read some of them, so it may get
  them twice; pending questions become `orphaned`: their answer goes as a message); absent with its
  start never received → that start goes again under its number. A cloud session keeps the
  rules below: lost after its start was written → resumed; start never written → sent once. A session of a run that has ended
  goes on only while live with its turn under way (its permissions narrowed, what it missed sent),
  and its step closes otherwise (see Harness slots). It decides on each step in the session's
  write turn, on the step read again there: after a start of it under way, whose record it then
  sees. A cloud start records the connection it was written on (`start_connection`, the cloud
  runner's own, one per process), and the engine reconciles its cloud sessions once, at boot: one
  missing from the cloud runner's list whose start was written on that very connection came after
  the list and is left alone (a reopened chat's resume still being decided then). No clock is
  compared. Every start is decided once: by whichever path in the session's write turn, on its step
  read again there (`launch`, `resume`), so one decided on a row read before another start of it
  was written or numbered sends nothing, and a personal step's grant is issued only for the start
  that goes. Across processes, a resume's new number is given only while the session's start is
  still the one it replaces (`Renumber.expect`); a second one is refused where it would be numbered.
  A resume clears the slot handed for it in the transaction that numbers its start (a cloud one:
  where it records its start), so a hand-over that reads after it finds nothing to do. A
  connection's catch-up marks each session it reads decided, in
  the hub, whatever came of it (`RunnerHub.decide`); until then (or until the catch-up ends) the
  session's answers and chat messages wait, unless the runner holds the session there, and the
  hub writes no such input to it (`undecided`). Other sessions' deliveries never wait for it. A
  runner's "session is not running" reply resumes a numbered session only once its current start
  was received and no resume is owed; before, it answers an input written ahead of that start, and
  is counted (`dispand.engine.stale_not_running`) and ignored. A completed step's
  pending questions expire, and a resumed session's new question expires the orphaned ones.
  Events for closed steps are ignored. `runs.stream` is an oRPC event iterator: a snapshot,
  then every changed row. Every stream (`runs.stream`, `questions.stream`) sends an SSE comment
  after 25 s without an event (`STREAM_HEARTBEAT_MS` in `apps/web/src/server/rpc.ts`), so no
  proxy idle timeout cuts it; the oRPC client ignores comments.
- **Schedules:** saving a workflow whose trigger is a schedule keeps its `schedules` row in the
  same transaction (`next_fire_at`, `last_checked_at` reset only when the cron or timezone
  changed; a cron `cronProblem` refuses is a `BAD_REQUEST`); a manual trigger deletes it.
  `workflows.setScheduleEnabled` pauses it, and resuming fires from then on, without catching up
  the pause. `Scheduler` (`engine/scheduler.ts`, one per app, started after
  `engine.recover()`, stopped before the database closes, once its tick and its poll walks under
  way have ended) ticks at once, then every 15 s (`SCHEDULER_TICK_MS`), never two at once and
  never waiting for a poll's walk (poll triggers, below) or for the files it has read for search (`readNewTexts`, [Data](data.md)), whose
  pass a stop ends early. Each tick claims, in one transaction, up to 20 due enabled rows
  `FOR UPDATE SKIP LOCKED`, takes the latest fire in `(last_checked_at, now]` (missed fires
  coalesce into one), and records it in `schedule_fires`, unique on `(workflow_id,
scheduled_for)`, so a time never fires twice: `skipped-overlap` while a run of the workflow is
  going, `refused` with `validateWorkflow`'s issue, otherwise `started`, with the run and its
  steps created in the same transaction (`Engine.createRun`, with `runs.trigger` `{ type:
"schedule", scheduledFor }`). Each fire has its own savepoint: one that fails leaves its
  schedule due, and the next tick tries the same time again; otherwise `next_fire_at` moves past
  now. A row keeps the `next_fire_at` it was stored with: one stored by cron-parser, before
  croner read schedules, waits for that time, which differs from croner's only on a DST change
  (a Paris 02:30 skipped in spring then fires at 03:30, for 03:00, once). After the commit each started run goes on (`continueRun`, retried every tick until it
  succeeds), without waiting for the tick's polls; if the process stops first, the next boot's `recover()` does. The schedule trigger completes with `scheduled_for` (ISO 8601
  with the schedule's offset; the run's start time for a manual start). Sessions of runs fired at
  boot start when their runner says hello.
- **Who a trigger is open to** (`triggers.access`): `workspace`, everyone who may open the workspace, or `private`, its owner alone. One condition
  decides, `openTrigger` (`triggers/access.ts`), and every procedure, list and tool that tells of a trigger goes through it; any other value would be
  open to nobody, and one the check doesn't hold for is closed (`closedTriggers`), one whose owner was deleted included. A Job reads its person's private ones only as their own unshared conversation, and an item it applies there counts as whoever approved it.
  A person who manages the workspace is told that others exist, on which agent and whose (`triggers.closed`), and what each costs (`spending.month`, by its id), and
  may delete them, from their row on the agent's page. Wherever others read a name, a private trigger is "Private trigger" (`recordedName`): the Audit, the name its Jobs and its budget keep,
  the spending views. The spending views give its owner the name back, and leave it out for a member, its spend in the rest of its agent's work; once it is deleted,
  for everyone but whose it was. The Audit's list leaves out the rows about it (`listAudit`), a page's versions and Approval say only that one may start (`privateStarts`),
  and a plugin's removal says, to who manages the workspace, that its agent has one or that one uses something it removes, never which tool or table (`plugins/closure.ts`).
  Its conflicts with its plugin are its owner's to see, and those an update left are forgotten as who may open it changes (`forgetConflicts`, `plugins/conflicts.ts`), in that write, which closes an Approval left with none.
  As it is opened to the workspace (or to a new owner), what it took in while private goes, in that write (`leavePrivatePeriod`, `triggers/procedures.ts`), so no reader has anything to hide: its ended polls are deleted, and
  its items and deliveries, those that wait included, become `baseline` rows with no content, message or budget: only their key and time stay, for dedup and `{{lastPoll}}`, and a delivery so left is not listed. It runs with the trigger held `for update`, and whatever
  records on a trigger holds it too (a tick's claim, a poll's page, `endPoll`, a delivery, `retryPollItem`), so each comes before it, and goes, or after, and is the workspace's: a call under way then included. A poll opened between two of its pages gets its row back, which counts from the next page on (`keepPoll`, `engine/scheduler.ts`). The Jobs it ran stay its owner's conversations, the changes of a table that wait stay,
  and so do the Audit's rows, which hold ids, kinds, counts and sizes; those name it `PRIVATE_NAME` (`recordedPrivate`), which keeps them its owner's if it is deleted while private. The form says first that all it collected goes, what of it is there now, and how many table changes wait (`drops`, `dropsOf`, `triggers/drops.ts`), and so does the card of a proposal that opens it or takes it over (`itemDrops`), to a person alone. The kinds the card named (`dropKinds`: what waits, its polls, table changes) come back with the answer (`questions.answer`) and are kept with the item. `triggers.update` refuses the item, the trigger held, when a kind they don't name would go (`dropsUnnamed`), never for a count; table changes stay, so they refuse nothing. `triggers/private-period.test.ts` asks every reader. It follows no update of its plugin, one that drops it included. The chat a person opens on an agent is never a private trigger (`firstChatTrigger`).
- **Who an agent is open to** (`agents.access`): the same condition, `openAgent` (`triggers/access.ts`), which asks the shared check `accessible` (`access/check.ts`; a Custom item's list is `access_grants`, and a run's first use of a restricted item is kept in `run_limits`), and a trigger is open only to who may open its agent too. `access/readers.test.ts` lists every other file that reads the column. Its owner is `agents.owner_id`; a
  private agent whose owner's account is deleted is open to nobody. A removal that ends a person's access may hand what they own (agents, triggers, schedules) to someone who keeps a role other than Read-only, themselves included, or delete their private agents and triggers and give the rest to whoever removes them (`items`, `workspace/hand-over.ts`); without it, owners stay as they were. Private ones are touched only by someone who oversees private items, each deleted only as its own delete would be; an item is handed over only as the remover may change it (`refuseChange`), and a trigger as a take-over gives it (`handTrigger`): the others stay with the person, the private ones closed and stopped, and the removal says how many, never refused for them. Before the question, `workspace.ownedBy` and `organization.ownedBy` count what the person owns by kind (private ones, triggers waiting for their connection and conversations nobody else reads included), never which, and say whether the caller oversees private items. `agents/private.test.ts` lists every procedure and tool, and asks each about one. Its Jobs are its owner's private conversations, made by them alone (`createJob`);
  no workflow uses it (`presentAgents`), and only its owner's own unshared conversation consults it (`consultRights`), which then can't be shared (`workflows/sharing.ts`). Others read "Private agent" (`recordedAgentName`): spending views, a deleted one's runs; in the workspace's use, a member reads "Other" (`workspaceUsage`).
  Whoever manages its access changes it through `access.set`, to Private or Workspace (`agentAccessChanged`, `agents/access.ts`). A private copy of one is another agent, made whole in one transaction (`copyAgent`, `agents/copy.ts`; [its rules](../security/workspaces.md)).
  Its deletion's Audit row records its `access`, which `listAudit` goes by. Opened, only the agent is: triggers, past Jobs and what those wait for stay as they are, so no reader filters by date. What it names stays named: opening is refused, and nothing saved, when people it lets in can't open an item it names (`refusalOf`, `access/procedures.ts`). In that write goes what its memory held before (removed entries, earlier versions: `forgetPast`). It touches no `private_opened_for` and no `tool_sign_in_agents`.
- **A trigger that uses a private account** (`triggers/private-use.ts`): it polls a tool of private accounts, or its agent has one; a chat never does, as each
  person's chat uses their own. It is made `private`, and becomes so as its owner's save has it use one, unless they ask for `workspace`. That save opens the use in their name
  (`triggers.private_opened_by`), and so does asking for either access, the one it has too. An agent's first private tool makes the triggers of who gave it private and opens none (`closeTheirs`). Only its owner changes its
  access or points it at a private account (`FORBIDDEN` for anyone else); any other edit of a workspace one is accepted and changes neither, and its owner alone is told
  so (`information`, `triggers.sharedUse`). The use ends as the owner changes, as it polls another account, never as its agent changes; its owner opens it again (`triggers.allowAccount`). It is read at each use
  (`ownTrigger`, `runners/grants.ts`): who opened it is its owner still. It is for the private accounts
  their page showed alone, whatever opened it: `accounts`, of `triggers.create`, `update` and `allowAccount`, each tool with the id of the sign-in shown (`tools.list`'s `mine.id`); a proposal's card shows them too, and `questions.answer` keeps them with the item. Stored, with the trigger locked, are those that are still the person's connected sign-in on a tool it uses then (`usedNow`), and nothing it was for before: none when none was shown
  (`triggers.private_opened_for`, the ids of both): at each use, a sign-in is used only if it is named there with its tool, a first one too (`covers`). A trigger's Job, or one it consults, uses a tool's only while the trigger's agent has that tool, read with what it was opened for in one statement (`lost`, `ownTrigger`). The owner alone is told the tools it runs without (`withoutAccount`). So nothing looks for triggers as a sign-in ends (disconnected, shared,
  another address or client, another account in its place); who leaves the workspace ends the use they opened on their triggers there, connected or not (`endPersonSignIns`). Its agent's own calls with the account need its owner's answer for that agent too, asked apart
  from the Job ([tools-skills-plugins.md](tools-skills-plugins.md)).
- **A private trigger's Job is its owner's private conversation** (`runs.conversation_id` is its own id, written as it is made), so `readableRun` and all that rests on it
  keep it theirs: it asks them alone, reads and writes their private memory with the agent, fires no trigger on Jobs, and goes with them if they are deleted. It is no
  chat (`ofChat`): it is listed under its trigger, not among the chats, and can't be shared. Jobs made before the trigger was private stay the
  workspace's to read, and use no private account from then on. `triggers/private-job-readers.test.ts` asks every reader of Jobs about one.
- **A private trigger whose owner left** the workspace stops (`standing`, read by the claims, the deliveries and `createJob`): it fires nothing, refuses what waited, and stays until
  they are back or a manager deletes it.
- **Jobs and triggers:** an agent owns `triggers` rows (`triggers/`): `manual` (a chat or a
  button) or `schedule` (cron and timezone, checked by `cronProblem`), each with a name,
  instructions added to the prompt, a concurrency (`parallel` or `one-at-a-time`) and, for a
  schedule, `next_fire_at` and `last_checked_at` with the meaning they have on `schedules`
  (reset only when the cron or timezone changed or the trigger is enabled again; a trigger keeps
  its kind). Each firing creates a Job: a row of `runs` with `source: "agent"`, no workflow, its
  `agent_id` and `trigger_id`, a `cause` (who or what made it, and its depth in a chain of Jobs,
  for information: there is no limit of depth), its root cause (`root_id`, below) and its own definition in `def`, built by the pure `jobDef`
  (`engine/job-def.ts`): the trigger as the firing, then one agent step whose prompt is the
  trigger's instructions (a chat trigger has no step: the conversation is the Job; its session's
  prompt is the instructions, and with none every harness starts it waiting between turns, so the
  owner's first message is its first turn). The engine's
  `defOf` returns `run.def` when it is set and the workflow version otherwise, so sessions,
  questions, recovery and reconcile are the same code for both. A Job also keeps a `snapshot`
  of its agent (system prompt, model, harness, skills, tools, the agents it may consult) taken in `Engine.createJob`; its
  sessions read the snapshot, so editing the agent or the trigger never changes a Job already
  created. An agent's `description` says what it is for, its `consult_mode` which agents it may
  consult (`consultRights` in `agents/consults.ts`): none, every agent the pair rule allows in its
  workspace (auto, at most 50 by name), or those `agent_consults` lists (whitelist; the list is
  kept in every mode). An entry never names
  an agent with `configure` for one without it (`pairProblem`), and goes with
  either agent; one a later bundle change makes so is kept and shown inactive.
  A Job's session gets an `ask` tool listing them (`StartParams.askTargets`, kind `agent`; a runner
  session's start carries at most 50, by name; since protocol 35 the one tool for agents and
  people, made once in `packages/runner-protocol/src/ask.ts` and offered as a tool of the runner's
  `dispand` server on Claude Code, a dynamic tool on Codex and a built-in of the cloud loop, which
  asks only those listed). An ask to an agent sends the questions as one text (`renderAskText`);
  an ask to a person is a `choice` question whose `to` names them, which the server never stores
  (outside a chat it is routed by `firstHop` in `engine/routing.ts`, which writes the question's
  `addressee_id` and its hop in `route`):
  an ask to an agent is a `questions` row of kind `consult` (protocol 11) that `Consulting.openConsult` checks
  (`consultProblem`) and answers at once when refused, or turns into a Job of the consulted agent
  with no trigger (`RunTrigger` `consult`, `cause` the asking Job, the asking Job's root; its
  prompt is `CONSULT_PROMPT`). It inherits its asker's conversation (`runs.conversation_id`): in one, its person reads it and
  nobody else does, and its questions go to that person alone (`routing.ts`). Asked by a Job in no conversation (an event's,
  a schedule's), it is in none either: it is the workspace's to read as any of its agent's Jobs, and its questions follow its own agent's rules. It inherits nothing from its root, whose other
  Jobs (an event's) may be the workspace's. A consult asked while its root is paused waits with no Job until the
  root goes on (or `recover()`). When that Job ends, `finishRun` answers the row in the same
  transaction (`answerConsult`); every read of answers to send checks the rights again
  (`deliveryProblem`), the asking Job's snapshot against the consulted agent's `configure` too. A consult row that expires (its asker stopped, failed, or a resumed session
  asked again) stops its consulted run, recursively. `agents.update`
  calls `Engine.endConsults` in its transaction: the consults on either side of the agent that its
  pair no longer allows end there, with the reason, each decided as it is under its runs' locks;
  an answer recorded and not delivered is replaced, and audited when the consulted Job answered (`takeBackAnswer`, as `checkedAnswer` does). The owner sees consults, read-only
  (`jobs/consults.ts`): `jobs.consults` gives a Job's page the consults it asked (the agent, the state, the
  consulted Job to open, the question and the answer or why there is none) and the one that made it;
  `runs.list` gives each Job `waitingOn` (the agent its pending consult asks) and `consultedBy`;
  in a chat a consult is one line naming the agent, not a question to answer; while its Job, or one that
  works for it, waits for the reader's answer, the line says so and opens that question in the Inbox.
  `jobs.start` starts a manual trigger's Job (with the browser's `timezone` when it has one, kept in the run's `{ type: "manual", timezone }` firing and put in the Job's system prompt by `timezonePrompt`, so its agent gives the person times in their zone), `jobs.def` gives a Job's definition, `jobs.list`
  the latest 50 Jobs (no workflow run) with their cause and the ids of their pending Questions,
  `jobs.get` one Job with a page of its transcript (`offset`, `limit` up to 200, and
  `totalMessages`) and its Questions; these three and `workflows.list` are `configure` reads, so
  an agent that has it answers from them. A transcript or a definition holds whatever its Job read,
  so only a Job on every table reads one (its tool names the table `*`, which no list holds); a
  poll item's id stays out of `cause`; what `runs.*` change stays the run's person's.
  `runs.list` takes an `agentId`, a `triggerId`, `kind: "chat"` (the Jobs whose own definition opens with a chat), a `status` (`finished`, `failed` or `stopped`, as `jobs/counts.ts` counts them) and the instants `from` and `to`, and gives each run a `title`: its first message's first 80 characters, whitespace folded, null before one. It lists the runs of the workspace it is called in that the caller may read (`readableRun`), each that isn't theirs with who started it (`startedBy`, null once they may no longer open the workspace), or, with `mine`, the caller's own, which is what a widget, an agent's chat or Your work asks for, as they reopen a run; newest first, `RUNS_PAGE` (50) at a time, keyed on `(created_at, id)`: when more follow, the last run carries `next`, the `cursor` of the next page, which keeps `created_at` as PostgreSQL prints it (to the microsecond), so no run of the boundary's millisecond is skipped. The runs lists read on with "Load more". Your work (`/work`, `routes/_app.work.tsx`, in the sidebar under Stem) is that list with `mine` alone: every run of the person's in the workspace, of every kind (workflow runs, an archived workflow's included, the Jobs they or their triggers started, their chats named by their first message), with its state in words; the All runs tab, which lists everyone's, links to it. Deleting an agent keeps its Jobs (`Engine.deleteAgents`, the one
  path for `agents.delete` and agents selected in `plugins.uninstall`): in the deleting transaction it takes the consult
  lock, then locks the agent's triggers and the agent (`createJob` and the scheduler take them in
  the same order, so a Job being created at that moment is seen or then finds no agent), stops
  each of its Jobs still going as `runs.stop` does, copies the agent's name as it is then into
  `runs.agent_name`, deletes the agent (`runs.agent_id` is `ON DELETE SET NULL`), and ends the
  consults in flight that lost their entry (`endConsults`). The name is copied at the delete,
  not at the Job's creation, so a rename in between shows; every path that deletes agents with
  Jobs goes through it. Everything hanging off `runs` (steps, messages, Questions and Approvals,
  proposals, consult rows, interaction events, attachments' `job_id`) stays with the Job; only the
  agent's configuration goes with it (cascade): its triggers (their fires, polls and poll items,
  and widgets on them), skills, tools, consult entries on either side and its memory. A Job whose agent is
  gone never starts a session (`openSession` fails its step) and has no tooling; its Job token is
  refused (`jobOfToken`). Its views name the agent with `jobs/agent-name.ts`: `jobs.list` and
  `jobs.get` (`agentName`), `runs.*` (`deletedAgentName`), the Inbox (`agent.name`, `agent.id`
  null), consult lines and the checkpoint's agents, all as "<name> (Deleted)". `plugins.uninstall` uses the same deletion path for selected agents; unticked agents and their Jobs stay. The scheduler's tick makes a second claim, for up to
  20 due enabled schedule triggers, each in a transaction of its own, with the rules of workflow schedules: one
  fire per due time in `trigger_fires` (unique on `(trigger_id, scheduled_for)`),
  `skipped-overlap` when the trigger is one at a time and one of its Jobs is going, `refused`
  with the engine's message, otherwise `started` with the Job. A third claim takes the
  outbox: first, for each trigger with `deferred` fires in `event_fires`, as many of its
  oldest as it has room for (so one trigger's backlog never holds up another's), then the
  unprocessed `events` (`FOR UPDATE SKIP LOCKED`), up to 100 of each workspace, oldest first (so one
  workspace's backlog never holds up another's), then, once the Jobs started so far went on, the rest
  of those that waited as the claim began, 100 of each workspace in turn, until none is left or
  10 s are spent (`drainEvents`; the workspaces left with some are the tick's
  `dispand.scheduler.backlogs`). A batch that leaves an event due (its claim failed, or another
  transaction holds its root) is its workspace's last of the tick, so the next tick tries that event
  before the later batches. A batch marks the events no trigger watches processed in one
  statement; each other one is matched against its workspace's enabled
  `primitive` triggers (`{ tableId, operations, fields? }`: an update fires only when one of
  `fields` changed). Each match is one `event_fires` row (unique on `(trigger_id, event_id)`)
  and the event is marked processed in the same transaction, so two schedulers never make an
  event's Job twice. Each trigger's deferred fires, and each event with its matches, commit in a
  transaction of their own, which locks the event's matching triggers together, by id
  (`lockTriggers`, `FOR NO KEY UPDATE`), after sharing their agents together, by id
  (`lockAgents`), so a claim never waits for a trigger while it holds another, nor for an agent
  while it holds a trigger or a fire (a claim that never waits on its trigger skips one whose
  agent is held, as it skips a held trigger), and one that fails (rolled back, tried again on the next tick)
  leaves the others' Jobs. Each fire reads its trigger again under that lock, so no two
  schedulers check its limits at once, and is `stopped` when its root cause was declined at a
  checkpoint, `refused` when the trigger is off or no longer
  watches the change, `skipped-same-agent` when the write was by a Job of the trigger's own
  agent, `out-of-scope` when the agent no longer has `data` on the event's table (a
  table that stopped being primitive, or was deleted, makes no more events), `deferred`
  while the trigger's fire for an earlier change of the same row is, while the trigger has started `rate_cap` Jobs in the last hour (default 60, set on the
  trigger) or, one at a time, has a Job going, and otherwise `started`. The Job's cause is
  `event` with its depth (the writing Job's plus one, 0 for a person or a workflow) and the
  chain's first Job (`rootJobId`). The trigger node's outputs are the change (`operation`, `table_id`,
  `row_id`, `changed_field_ids`, `before`, `after`, JSON for the last three), carried in the
  run's firing and written after the trigger's instructions (`CHANGE_PROMPT`); every start of
  such a Job's session (the first, a resend once its runner is back, a resume) first checks
  that its agent still has `data` on the table that changed, and fails the step otherwise, so a
  revoked table's values are never sent; a row's
  values never reach telemetry, whose `scheduler.fire` span has kind `event`. Creating or
  changing a primitive trigger checks that the table is the owner's and primitive, the fields
  are its own, and the agent has `data` on it whenever the trigger is on (an off trigger is
  checked when it is turned on again), by the rule (`configChecked`, `needsPrimitive`) a proposal of
  one is checked by when proposed, its table as the items before it leave it, so a person isn't asked to
  approve a trigger its call would refuse then (a table changed after still can be: its call checks again); the trigger
  tools declare the watched table (and, on a change, the one watched before), so a Job limited
  to some tables can't propose a trigger on another. The trigger sheet's "Table change" kind
  (`PrimitiveTriggerPanel`) picks a primitive table (`tables.list` gives `primitive`), the
  changes, for a changed row any field or some, the hour's cap, and lists the latest events
  with what each did. A `poll` trigger (`{ toolId, action, arguments, itemsPath, idPath,
interval }`, interval in seconds, 60 to a day, default 300; migration 0045) makes a tool's
  list or search action an event source. Creating or changing one, while it is on, checks
  `pollProblem` (`tools/pollable.ts`): the tool is the owner's, its agent has it, the action is
  `isPollable`. Its `next_fire_at` is when it is due (now when it is made, changed or turned on
  again), its `last_checked_at` when its baseline was recorded (null again when its tool,
  action, arguments or paths change, it is turned on again, or it gets another owner). A sign-in made on
  its tool since that time (`tools.signed_in_at`) does the same at its next claim, its cursor cleared and its waiting
  items refused: it starts from the present, with nothing of the last account's. The scheduler's tick, after its
  transaction, claims due polls in one transaction of its own (`FOR UPDATE SKIP LOCKED`, the
  next time moved an interval on, a `polls` row each, the latest 20 kept): `pollProblem` runs
  again first, and a poll that fails it is recorded `skipped` with why and calls nothing. Once
  that commits, each poll's call runs outside any transaction, for 60 s at most, without holding
  up the tick (it goes on with the runs it fired and ends; `Scheduler.tick` waits for the calls),
  all of them at once but those of one runner's tool, one after the other (the runner calls each of its tools
  once at a time), each checked again right before its call (the trigger unchanged, its tool
  there, `pollProblem`), as it may have waited for another (`tools/poll.ts`: an HTTP tool through `InstalledTools` and the connector, a runner tool
  through `hub.call`), with `{{lastPoll}}` in its arguments' strings filled with the newest
  `first_seen` of the trigger's items (the trigger's creation before any), never a call's time
  (`{{lastPollEpoch}}`: the same time in seconds since 1970, rounded down, for Gmail's `after:`; `{{lastPollDay}}`: the UTC day before it, for GitHub's
  `created:>=`, whose search index lists issues late),
  so a poll that recorded nothing never moves it. Its data is the result's structured content,
  else its text as JSON; its items are the list at `itemsPath` (keys between dots, empty: the
  result), each identified by a string or a number at `idPath` (items without one are counted
  and left out; all the others kept, however many: one left for later could fall before the next
  `{{lastPoll}}`). A poll may declare its `continuation` (`{ path, query?, argument }`, migration
  0046): where a result names its next page (the token at `path`, or with `query`, that query
  parameter of the link there, as Graph's `@odata.nextLink` and its `$skiptoken`; a key holding
  dots is read whole first) and the argument that takes it. It then walks one fixed query: the
  trigger's `poll_cursor` keeps the walk's `{{lastPoll}}`, when it began and the next page's
  token; each later call passes the token, a page naming the next is followed at once, one that
  doesn't ends the walk (the cursor cleared: only then does `{{lastPoll}}` move), at most 20 pages
  a poll (`MAX_WALK_PAGES`; past them the walk goes on from its token at the next interval, or on the
  next tick once a token it kept between two polls failed, as one that expires sooner than the
  interval does, for 20 polls a walk (`MAX_QUICK_POLLS`), as a server may name a next page forever; the poll's message says so). A walk's items are first seen when it began, so the next walk's
  `ge {{lastPoll}}` repeats its boundary items, which `poll_items`' key drops. A first walk is a
  baseline across its pages (`last_checked_at` set when it ends). A next page that can't be
  followed (not text, not a link, without the parameter, past 8 KiB) fails the poll. A page that
  fails keeps the cursor without its token, which the server may never take again: the next poll
  starts the walk's own query over from its first page. A first walk keeps a token its own poll
  got, and asks for that page again at the next poll: starting over would make a baseline of what
  arrived since. It starts over once a poll's first call fails. A token is the server's opaque string, never in a message, a log or telemetry. Changing
  what the trigger reads clears the cursor (a new baseline), and so does a new sign-in, or, on a private account, another owner or a use opened again, which a new sign-in ends;
  a new owner of a poll of a shared account goes on where it was. Changing only its continuation keeps
  the walk's query and starts it over from its first page. A poll without a continuation
  reads one call's result, as before. A result the server cut short at its own cap
  (`_meta.result_has_more`, `hasMore` over HTTP and in `tool.called`) keeps its walk (its query and,
  for a first one, its baseline) and is polled again on the next tick, its message saying so, until
  `MAX_CUT_SHORT` (3) such polls in a row found nothing new: a server that always cuts at the same items ends the walk without the rest.
  A first walk never ends without the rest, as an item it never saw would start a Job once it comes
  into view: from the third such poll in a row, whatever they found, each cut one is `failed`
  (`engine.poll.firstCutShort`: add `{{lastPoll}}` or narrow the query), its items still recorded as
  `baseline`, and the next comes at the interval, a new walk from the newest item found, until one is whole. A next link is trusted to cover what a page cut: a cut page that names a next page doesn't count as cut short (a server that flags every page would otherwise never finish a first read). While this process's walks go on, its ticks claim no poll: each stays due for the
  first tick after they end, a cut-short or bounded one included, so a walk never overlaps itself
  or another poll of its runner's tool here (across processes, the claim only keeps two from
  calling one poll for the same time). The Jobs a tick's walks start go on once they all end
  (`continueRun`, retried every tick until it succeeds), and `Scheduler.stop` waits for the walks
  under way and for their Jobs to go on. A second transaction per page, the trigger locked `FOR NO KEY
UPDATE`, records nothing when the trigger was turned off, changed or taken over meanwhile, nor when the sign-in it reads with
  (`pollSignIn`: the tool's, or on a tool of private accounts the trigger's owner's, while its private use holds) ended or was replaced, which refuses the
  trigger's waiting items too; else inserts
  each item into `poll_items` once (unique on `(trigger_id, item_id)`, with its content as JSON,
  its `first_seen` the claim's time, or its walk's start): the baseline poll as `baseline`, starting nothing, later
  ones as `deferred` (`refused` past 256 KiB), then, `pollProblem` checked again, starts a Job
  for as many as the trigger has room for (its rate cap and one at a time, as primitive
  triggers), each Job created in the same transaction as its item's `started`. A crash between
  the call and that record leaves the items unrecorded and the next poll calls again; an item
  already recorded never starts a Job again, but for one: a Job that fails on a cloud model
  provider's error that may pass (rate limited, a 408, 409 or 5xx) before calling any tool or
  asking anything hands its item back, `deferred`, in the
  transaction that ends it, with its Audit row (`poll.itemRetried`), up to 3 Jobs an item
  (`retryPollItem`, `engine/poll-retry.ts`). Only while its trigger is on and wasn't edited since
  the Job began; the trigger's key share makes an edit wait for the hand-back and then refuse the
  item, and a trigger held then (an edit, a poll's claim, a delete) keeps the item `started`. Its
  next Job starts only under the tool and action that found it, as its last Job's firing names
  them (checked when it fires). A runner session's failure is its CLI's words, so it never tells
  one that may pass: its item stays `started`. Out of scope: a handed-back item's Jobs count once
  against the rate cap (at most 3 an item); and an edit of a trigger's arguments or paths that
  lands between the clock reading it is stamped with and its lock, as a Job of the item starts,
  can let a later hand-back tell the item once more under the new arguments, of the same tool and
  action. Each tick also tries the deferred items, trigger by
  trigger and oldest first, from their rows, whatever later polls return (`out-of-scope` when
  `pollProblem` fails then, `refused` when the trigger is off, and when its tool, action,
  arguments or paths change, so an item is never told under another source than its own). The Job's cause is `poll` (the
  trigger and the item id, depth 0), each item a root cause of its own (kind `poll`, with its own checkpoints), its firing carries the tool and the action, and the
  trigger node's outputs are `item_id` and `item`, written after the instructions
  (`POLL_PROMPT`); every start of its session first checks `pollProblem` against the agent and
  the tool as they are then, and fails the step otherwise (`refusedForScope`), so the item is
  never sent once the agent lost the tool or the action stopped being pollable. A
  `scheduler.poll` span (under the `scheduler.tick` that claimed it, which it may outlive; a tick
  that claims no poll while walks go on has `dispand.scheduler.polls_held`) and `dispand.polls`, `dispand.poll.items` and `dispand.poll.duration`
  count polls, new items and durations by tool kind and outcome (`baseline`, `polled`,
  `skipped`, `failed`), `dispand.poll.walks` and `dispand.poll.walk.pages` walks and their pages
  by how they stopped (`ended`, `bounded`), with `dispand.poll.pages` on the span, never an item,
  an argument, a result or a token. `triggers.get` gives a poll trigger's `lastPolls`, each with what it found and its new items
  (their ids are what the tool read: a Job calling it gets none). The trigger sheet's "Poll" kind
  (`PollTriggerPanel`) picks one of the agent's tools, one of its actions a poll may read now (`tools.pollable`),
  the arguments as JSON, the items' and ids' paths, the interval in minutes and the hour's cap,
  and lists the latest polls with what each found. The agent's page
  (`/settings/agents/<id>`) has three tabs: Settings, Triggers (`components/agents/TriggerList`,
  `TriggerSheet`, which reuses the schedule panel) and Jobs (`JobList`). A manual trigger goes
  on a page as a `trigger-form` widget (`widgets.trigger_id`, one per trigger and page):
  `TriggerWidget` shows its button or its chat (`ChatPanel` with `jobs.start`); disabled, it keeps its last Job without the button. The
  chat's conversation is shown on assistant-ui (`@assistant-ui/react`, pinned exactly):
  `lib/assistant-runtime.ts` is the only adapter (`threadMessages` turns the chat step's
  messages and questions into thread messages, a tool's trace and a question as tool-call
  parts; `useRunThread` feeds `useExternalStoreRuntime`), and `components/chat/Thread.tsx`
  renders it over the library's unstyled primitives, a question through `QuestionForm` and
  `questions.answer`. A Job's run page shows each step's transcript on the same thread,
  read-only (`ChatTranscript` over `useTranscript`: the step's messages only, no composer;
  its questions keep their own section). An Approval of a proposal carries its `proposalView` for whoever reads the run in the run's
  snapshot and stream (`runs.get`, `runs.stream`): each proposal card shows its complete scope and answers its own Question
  through `questions.answer`. Requesting changes sends a denial with the revision feedback; in a chat, the person's next message does it for the Approvals its page showed (`QuestionFlow.reply`).
  A pending question that is not the reader's to answer carries whom it waits for (`waitsFor`, null for an agent): the composer
  then names them, from the members every member lists (`agents.people`), or says it waits for someone else. An answered one says who
  answered (`answeredBy`), and a consult the Job it made (`consultRunId`).
  The composer keeps the conversation draft separate from that decision. The agent's text goes through `components/chat/AgentText.tsx` (the library's markdown
  primitive with `remark-gfm` for tables and the like, a `urlTransform`, `img` and `a` overrides and `skipHtml`). Nothing else
  imports the library. The thread uses message copy actions and a jump-to-latest control;
  code fences have language headers and copy buttons. The panel uses the library's growing
  input but owns its controlled draft and send form: failed sends retain the draft, typing
  during delivery is kept, and messages can still be sent during a run. Messages use a wider
  reading layout and tool traces use compact cards. A working indicator is not shown because
  the run view does not distinguish an idle chat from a turn in progress. For the same reason,
  the runtime renders text snapshots as available (including copying the latest text) instead
  of marking the last message as streaming until the entire Job ends.
  Editing, regeneration, branching, uploads and cancellation are not exposed by this frontend
  integration: they need separate run semantics and API support. A Job's
  questions are listed in the Inbox with its agent.
- **When someone leaves** (`Engine.endLeft`): each tick takes the conversations, shared or not, whose person may no longer open
  the workspace (`leftConversation`, which reads the membership as `authorize` does, so archived, removed and deleted people are
  one case) and that are going or have a question pending. Each is ended in a transaction of its own: its chat's run
  locked first, then what it consulted, and all of it read again, so a second scheduler finds nothing left. Those going stop as `runs.stop`
  does, with the reason `stopped-left`; the questions that wait expire with their proposals, but a checkpoint's Approval, which
  moves on (`sweepEscalations`). The tick lists under `SYSTEM`, from ids, statuses and times alone.
- **Checkpoints** (`engine/roots.ts`, `engine/checkpoints.ts`): every Job has a root cause, a `roots` row (`kind`: `user`
  for a start by hand, `chat`, `schedule`, `event` for a person's or a workflow's write, `poll`),
  going, paused or stopped. `Engine.createJob`, the one place a Job is made, locks the root's row
  (`lockRoot`, before the agent's and the trigger's share locks), counts the Job in `jobs`, and
  when `jobs - counted_from` reaches the workspace's `checkpoint` (`workspace_settings` of the agent's workspace, default 100) pauses the root and asks one Approval: a `permission` question with no session, its
  `root_id` set and `toolName` `checkpoint` (its input: what the root is, the Jobs made, the
  agents involved and since when), on the Job that reached it, or, for a chat message, in the chat.
  A Job's write keeps its run's root on its event (`events.root_id`, in `recordEvents`); a person's
  or a workflow's write gets a root of its own when the scheduler first claims it. The scheduler
  reads each event's root once, at its claim, locked (`lockRoot`, `SKIP LOCKED`) until the
  event's claim commits (another scheduler holding it leaves the event for a later tick): a paused root's events
  and deferred fires stay unclaimed (`notPaused`), and the event that reaches the checkpoint still
  makes every Job its triggers call for. A chat's run moves to a new root (`chat`) with each
  message of the owner (`sendChat`), unless its root is paused: the message then waits under it.
  One gate, `rootGoing(runId)`, is read wherever a session would work again: a new session's start
  (`openSession`), an answer delivered once no question is pending (`answer`), a chat message
  (`sendChat`), a lost session's resume (`resume`, `reconcile`), a start never written
  (`reconcile`) and the replay of a `pending_action` (`handOver`, which `recover` goes through).
  A paused step holds no slot: it gives its slot back or leaves the queue, and keeps what it
  would do in `pending_action` (`hold`), so its answers and messages stay undelivered; only a turn
  under way finishes. The Approval's checks ignore it: a run or step "waits" only on its own
  questions, and a stop or a step's end never expires it. Answering it (`questions.answer`,
  `Engine.answer`, with the root locked): `allow` goes on to the next checkpoint (`counted_from`
  moves to `jobs`), `allow-always` ("don't ask again for this goal") sets `dont_ask`, and both
  hand back what waited (`goOn`: each held step takes a slot for its start, answers and messages,
  or resume, and the Jobs not started yet start; `recover()` does the same for the held steps of
  a going root, should the process stop first); `deny` stops the root for good, in the answer's
  transaction: its unprocessed events are marked processed, its deferred `event_fires` close as
  `stopped`, and every unfinished Job of it is stopped as `runs.stop` does (their sessions are
  told to end once it commits, or by the runner's next reconcile). A stopped root makes no Job
  (`STOPPED`), and since its steps are failed and the gate refuses it, a reconnect or a restart
  replays nothing of it. A chat message held during a turn leaves the turn its slot until
  `turn-end`; a held start queued again is launched only once handed a slot. On boot,
  `CloudRunner.recover` runs no turn of a paused root: reported not live, it is held to resume.
  The Inbox and the chat show it as a checkpoint (`QuestionForm`'s `Checkpoint`, told apart by the
  question's `rootId`, never by its tool name): the root, its Jobs, the agents and since when, with
  "Go on", "Don't ask again for this goal" and "Stop this work". The checkpoint is set on
  Settings › Spending, in This workspace (`workspace.checkpoint`, `workspace.setCheckpoint`, 1 to
  100,000) and by an agent with `configure`, through a proposal a person who manages the workspace approved
  (`workspace_set_checkpoint`, a grant whose item names the checkpoint it changes from, compared in
  the write: [Agents](../security/agents.md); `workspace_checkpoint` reads it); each root's next
  Job is counted against it as it is then.
  An Approval can also go with its person's conversation, when they are deleted (`dispand_person_deleted()`).
  Each scheduler tick takes the paused roots with no Approval pending (`unaskedRoot`, `Engine.askCheckpointsAgain`): with the root
  locked and read again, it asks on the root's latest Job still there, of whoever its questions go to now, or, with no Job left, stops
  the root as a decline does. The root's state decides, so it doesn't matter what removed the Approval.
  Migration 0044 gives every existing Job the root its chain counted it against. Telemetry:
  `dispand.checkpoints.reached`, `dispand.checkpoints.answered` (by `dispand.checkpoint.answer`:
  `approve`, `dont-ask`, `decline`), the `dispand.roots.paused` gauge, an `engine.checkpoint`
  span event (root id, kind and Jobs counted), an `engine.checkpoint.unasked` one when the scheduler asks again or ends a root, and `engine.slot` events with action `hold`.
- **Budgets:** a workspace's monthly budget (`spending/limits.ts`, $50 until a person sets or
  removes it) holds its model calls once the month's settled spend reaches it (`spending/holds.ts`,
  read at use from the month's spending row, which every recorded call moves: `spending/ledger.ts`).
  Each call also moves its agent's day and month rows (`spending.period`), and its trigger's, kept
  whether or not a budget is set; its ledger row names the step's agent (a workflow run's node names
  it) and keeps that name once the agent is gone. The same gate, asked for a step (`rootGoing(runId, refused, stepId)`), holds it at a start, a
  hand-over, a wake, a chat message and a delivery. Before each model call, a cloud session reserves
  the call's worst case (`Engine.reserveCall`, `spending/reservations.ts`): its estimated input with a
  quarter more at the dearest of the input and cache rates, plus its output cap (`outputCap`: the
  harness's, else Anthropic's 64,000 or the answer room `contextBudget` keeps, sent with every call)
  at the output rate; nothing on an endpoint that doesn't charge. Reservations are rows on the month's
  spending row, summed at use under its lock, so calls of several processes reserve in turn; each
  settles to the call's real cost as it is recorded, or is given back as its call ends (before the
  wait of a call to be made again, which reserves anew). A call that
  only other calls' reservations keep out waits a second, or until a call of its process ends, and is
  made again from the session's loop (its harness read again). One whose worst case doesn't fit after
  the settled spend is held: its turn stops before it, gives its slot back and keeps its transcript.
  A process that takes over a session gives back that step's reservations; the scheduler's tick gives
  back those older than an hour. A call can still pass what it reserved: its input is estimated, and
  a server that refuses a default cap is asked again without it (one past the model's own most, so
  the answer stays within it; one that refuses the field outright has no other bound). It then passes
  the limit by that difference only. A call whose prompt and default cap together pass the model's
  context is asked once more without the cap, for that call only: what it may write is then less
  than the cap. A step on its person's own subscription costs nothing and is
  never held, nor is a step with no harness; and no budget holds a step whose model a manager marked as not
  charging, before its first call too (`callsFree`). Each call also keeps its value at list prices
  (`value_micros`, whoever paid) and, on a person's own subscription, the subscriber and enrollment its
  step was placed on (`user_id`, `enrollment_id`): placed once, so a late report still names the one that
  served it. A call recorded before migration 0217 has no person (unknown), and a deleted person's loses
  theirs; neither is ever filled in from today's logins.
- **Agent budgets:** an agent's budget (per day or month; none until a person sets one)
  holds its Jobs, chats, the consults it answers and the workflow steps naming it. Stem's is an
  ordinary one, written as Stem is made at $5 a day (`DEFAULT_STEM_BUDGET`, `ensureAssistant`),
  set by no one: a person changes or removes it as any other. Read with
  the workspace's (`spending/scopes.ts`: `limitsFor`, `periodState`), in lock order (the workspace's
  row, then the agent's, the trigger's), each call reserves on every row in force and is
  held by the first with no room; a held step goes on once none holds it, at the latest of their
  resets, and its mark names whose budget held it (`by`), for its words and its counts
  (`waitingCounts`). A call that needs more than that budget's whole amount is never let past it
  (no cap is lowered for it): its mark says so (`never`), and its words promise no reset, only that
  it goes on once the budget is raised. A person who manages the workspace sets an agent's or a
  trigger's budget and its limit per Job (`spending.setBudget` and `spending.setJobLimit` with
  `scope: agent` or `trigger`; none, or inherited, deletes its row), Stem's and its triggers' included.
  A Chat trigger takes no new limit per Job (a chat has none); one set while it was a button holds
  the Jobs it made then, and can be taken back. A trigger is share-locked while its limits are
  written, so its deletion keeps what was set.
- **Trigger budgets:** a trigger's budget holds the Jobs made from it, which keep the trigger they
  were made from and its name then (`runs.job_trigger_id`, `job_trigger_name`, no key), so a deleted
  trigger's Jobs still count toward it in the ledger. Deleting a trigger keeps its budget holding them
  until the end of the period it was deleted in (`spending/kept.ts`: its row keeps the trigger's name
  and `ends_at`, which a time-zone change moves), and writes its limit per Job onto its running Jobs
  (`runs.job_limit_cents`). Deleting an agent stops its Jobs and drops its and its triggers' budgets;
  its spend stays.
- **A person's limit on their own subscription** (`spending/plan-holds.ts`): per window its provider reports, the share (1 to 99)
  at which Dispand is to start no new turn on it. A window's key is its length in minutes, with a model's name for one model's
  own (`300`, `10080:Opus`). It is the person's per CLI (`subscription_plan_caps`: workspace, person and CLI), whatever
  the account: it holds on every runner of theirs and after a new sign-in, and two accounts of one CLI share it. The figures are
  the account's, by the enrollments' identity digest: per window, the latest report among its enrollments. Codex's digest names
  the ChatGPT account, so its runners share their figures; Claude's names the sign-in, so each sign-in keeps its own. A window
  holds while it is at or past its share and its reset is ahead; one with no reset, or with no limit, never does.
  `enrollmentHolds` answers for an enrollment, `planHold` for a run on it. `spending.setPlanLimit` sets it, then
  releases what it no longer holds; an agent's `spending_set_plan_limit`, once its subscriber approved the proposal
  (`platform/plan-limit.ts`), sets it too, and the next scheduler pass releases. A personal step waits for it before a turn (`heldBy`; the check points are in
  [Runners and harnesses](runners-and-harnesses.md)), held as at a budget: no slot, out of the queue, `pending_action` marked
  `paused: planLimit` with `plan` (CLI, window, reset; never the figures), told once by its Job's `job.paused`, and let go by
  `releaseBudgets` at the reset. A Job or chat its person started by hand may go on past it (`jobs.continuePastPlanLimit`):
  when the limit holds it or a consult whose chain goes up to it (the chat itself may be mid-turn), `runs.plan_override_until`
  is set to the latest reset among them, and until then the check passes for that run and for those consults. Everything else
  waits. `runs.access`, which the open page polls, says what such a consult waits for (`consultPlan`: its mark, never the
  figures), since nothing of the asking run changes. What going on past it releases is told as `continue`, anything else found
  released then as `reset`. A Match tags rule passes a subscription held so over for its next candidate (`models/match.ts`,
  `planLimit`), as one waiting on a sign-in; with none free, it waits on them all and takes the first a slot, a raised budget or a reset
  frees, and pauses on the first only when plan limits hold every one. Counted by `dispand.plan_limit.holds`.
- **A manager's limit on a runner's own login** (`spending/plan-holds.ts`): the same shares per window, per runner and CLI
  (`runners.plan_caps`), on the windows the runner reports for that login (`runners.plan_limits`). `runners.setPlanLimit`, or an agent's
  `spending_set_runner_plan_limit` that a manager approved, writes it as any other spending setting (`changing`), and what it no longer
  holds goes on at once. `runnerHold` asks it for a step on the workspace's credential whose runner has no model key for the CLI's
  provider, after the budgets, and only before a turn: such a step has no grant to say that a turn is under way, so it is asked of a
  start not sent yet, of a caller about to start a turn (`starting`) and of a step it already holds. It keeps the rest for people, so it
  holds only work nobody waits for (`nobodyWaits`): neither the run nor a Job up its chain of consults is in a conversation or was
  started by hand. The mark is the personal limit's, with `runnerId`; nobody continues past it. A Match tags rule passes such a login over
  for that work (`loginHeld`), as a subscription at its person's limit.
- **Usage reads** (`spending/usage.ts`): over a range of days in the budget time zone (both ends included, at
  most 400), grouped by the day each call started on in that zone, daylight saving changes included. Days
  before the first whole day the retention keeps (`keptFrom`; the day it cuts into is partial) are
  unavailable, not zero. `spending.mine` is a person's own subscriptions (never a Job's read): each live
  enrollment with its account's plan limits (`subscription_limits`) and the person's own limits for its CLI (`caps`),
  and their calls by day, enrollment and model.
  `spending.usage` is the workspace's calls by day, harness, model and credential (`key`, `shared`,
  `personal`, `unknown`), cost toward budgets and list-price value apart. `spending.shares` is the
  subscription use (runners' plan logins and people's own subscriptions) as shares of its list-price
  value, by person then enrollment, with the shared and unknown parts in the denominator; no value at all
  leaves every share undefined. Who reads names is decided in one place (`readsEveryone`).
  `spending.periodTotals` is a budget subject's settled spend in its current day and month, from its
  `spending` rows, for a preview of a new budget or a change of period.
- **Limit per Job:** each Job, and each agent step of a workflow run on its own, may spend at most
  its own (kept from a deleted trigger), else its trigger's, its agent's, the workspace's ($5 until a person sets it); chats
  and steps on a person's own subscription have none. Counted from the ledger (`jobLimitOf`), it holds a call as
  the budget does, with `jobLimit`, and never lets go at a reset: only once the limit is raised.
  Lowered, it holds a running Job at its next call; `spending.pastJobLimit` (`jobsPast`) tells the
  form beforehand how many running Jobs have already spent the new amount.
- **Holding and releasing:** `hold` marks a step a limit holds (`pending_action.paused`, `budget` or
  `jobLimit`, with its next call's worst case as `need`), told once (`job.paused`; for the budget, the
  period's spending row's `reached_at`, claimed once, with `budget.reached`, each written once the
  hold commits, in a transaction of its own, so no spending row is locked before the step and
  harness locks its caller may still take; for the limit per Job,
  `budget.jobLimitReached`, which a workflow run's step writes no more than `job.paused`). A held step
  is compared with its own next call only, priced at each check from what it sends (`call`: its
  estimated input, output cap and model), so a model priced meanwhile lets it go: another step's call
  never holds it, a new step meets the gate with its own. The budget counts as reached, for those who
  read it, once its settled spend leaves no room for the smallest call it holds. The limit never
  fails, stops or drops work: held runs stay running. It goes on at the month's reset
  (`releaseBudgets`, from the scheduler's tick in each workspace with held work) or at once when a
  limit is raised, removed or topped up (`budgetChanged(tx, workspaceId)`, whose returned release runs
  once the write commits): each held step wakes (`wake` asks the limits again, and clears the mark as
  the step takes a slot or queues), one not started yet starts as its run advances, and a turn held
  mid-way goes on in the same turn. A provider's own limit (a 429) stays a failure. Telemetry:
  `dispand.spending.pauses`, `dispand.spending.reached`, `dispand.spending.resumed`,
  `dispand.spending.waits`, `dispand.spending.stale_reservations`.
  A spent month holds an agent's triggers' new Jobs too (`triggerHold`), as it holds their start: a poll's
  items and a table trigger's changes wait as past the rate cap (`Scheduler.room` gives none), each
  naming the first budget in lock order that holds it (`held_by`, and `spending.waitingAt.<scope>` in
  its message, written by `markWaiting` under the trigger's lock, re-marked when another budget holds
  it, cleared once none does), and a
  schedule moves to its next time, or the hold's end if sooner, and is checked again there (its work may
  cost nothing by then), then fires once for its latest time;
  `budgetChanged` brings the workspace's schedules back at once. A schedule whose Jobs run on its owner's
  own subscription is held by none, nor is any trigger whose agent's model doesn't charge
  (`spending/trigger-hold.ts` asks `placementFor`, the model's price, or a "Match tags" agent's rule, as the
  Job's start will). A button's or a person's start
  still makes its Job, held at its start, and so does a consult, whose asker waits.
  A trigger on hold (`triggers.held_at`, beside `enabled`; `triggers.hold`, `release`, `dropWaiting`) keeps what arrives the same
  way: `Scheduler.room` gives none before it asks the budgets, and the hold clears the holder its items named, so no budget counts or drops
  them. A tick doesn't visit it (`notHeld`), so however many are held, none takes a live trigger's place among the 100 it visits. Deliveries are stored up to their limit. A held poll goes
  on reading until `MAX_HELD_POLL_ITEMS` wait: past it, its walk stops after the page it recorded, its cursor kept, and it isn't due
  (`dueTrigger`), so it takes no claim until its release or a drop, and reads on from there (from the walk's first page when that
  first call fails: a page token may expire meanwhile). A held schedule isn't due (`dueTrigger`), so it takes no
  claim; its missed time stays, and it fires once, for the latest, on the tick after its release. Neither act is an edit:
  `updated_at`, `changed_by` and the owner stay, so a Job that fails in passing still hands its item back. A drop, under the
  trigger's lock, closes what waits as `stopped`. Turned off, a held trigger's items are refused at the next tick: a person's call
  gives how many they were shown (`expected`), refused when more wait, and an agent's needs an approved item on a person's hold.
  `spending/waits.ts` counts what a reached budget holds (held Jobs, chats, consults and workflow
  runs, by their steps' marks; waiting items and changes, by their `held_by`), naming none. A
  person's stop or drop of what a budget holds acts only on what it still holds when it commits:
  the stop reads each Job's hold again under its runs' locks (`stillHeld`); the drop reads the budget
  under the zone's lock and its period row's, and the clock once locked, and skips items the
  scheduler holds meanwhile. Marks say where work is listed (the first budget in lock order that
  holds it); a stop or a drop of one budget acts on what names it while that budget still holds it,
  even if another budget, spent since, would be named first at the next sweep or tick.
  Every notice about spending is the workspace's (`spending/items.ts`): it has no addressee, and whoever
  manages the workspace as it is read lists it, counts it and may answer it (`isFor`), and is pushed it when its work is held. The first
  answer, under the item's lock, closes it for all; a second is told who gave it. One of several Jobs at their limit per Job
  waits for the Jobs no answer named, and closes with the last of them.
  A reached budget opens one Inbox item. Its period's reach is
  claimed on its spending row; a top-up or a raise closes the item in its own write and lets the
  period be told reached again, so a reach after it opens a new item, pushed once. A person's own
  chat or button Job paused at it after the item closed opens it again, once per person and period,
  naming no one; to a reader who can't open that conversation, or the Job it consulted, it is a private conversation, with no more than the time it paused (`hiddenSource`, at each read).
  The budget's own heading still names its agent or trigger, since the budget is theirs, and the item's Audit row carries no
  trace, which the conversation's other rows share. "Don't tell me again this month" (an agent's or a trigger's) closes it and keeps
  that budget's later reaches to the Audit until its month ends in the budget time zone (or until
  the Audit sweep removes its period's record, under an Audit period shorter than that).
  Jobs held at their limit per Job (or running past one just lowered) sit on one Approval per
  source (`spending/job-items.ts`): the trigger they keep, a workflow run, or the Job, on that
  source's spending row. Who is on it is never stored but read at use, as the gate reads each step,
  and a hold (at the scheduler's next tick), a limit's change, an answer and an Inbox read each
  reconcile the items with it: a source with Jobs opens one, pushed once, and one with none left
  closes. A workflow run's is also its starter's, its `addressee_id`, who alone stops the run
  while they may open the workspace.
  "Let them go on, up to $X each" sets each shown Job's own limit (`runs.job_limit_cents`) and
  "Stop" stops them, each only for the Jobs it showed that are still on it, with
  `budget.jobLimitAnswered`; nothing but a person answers it. A Job a conversation consulted is
  its person's alone to stop: a manager only lets it go on, and while they can't read it, the item and
  its push say no more than that a private conversation paused (`hiddenSource`). A Job past a lowered limit that isn't held yet
  is said to wait at its next model call, not to be paused, nor, a private conversation's, what it does meanwhile; once its run is deleted, the closed item names no agent and no conversation, since nothing
  says any more whether it was private. A closed item says what happened, never that something waits.
- **CLI sessions (protocol 42):** a runner reports what its CLI's calls used once they end (`usage`),
  so a CLI session reserves nothing and can pass a limit by what it spent since its last report.
  Each report is priced at its harness's prices (a manager's, else the list's: Anthropic's for
  Claude Code, OpenAI's for Codex, a model they don't list at its provider's dearest rates, flagged)
  and recorded in the ledger in the period it arrives in, by the server's clock
  (`spending/cli.ts`): a plan login's as subscription use, an estimate (a cut Codex response) flagged,
  a step on its person's own subscription at $0, moving no budget and never held. Once a report or a
  turn start is committed, its step's limits are asked in a transaction of their own, on the totals
  every session's reports moved (`enforceCli`; a replay of the event asks them again, recording
  nothing twice): with no room left for anything more under its limit per Job or its workspace's
  budget, by what was settled (`callHeld` with 1 µ$, the question every release asks too, so a step
  released is one it wouldn't hold again; a cloud call's reservation holds no CLI session, which
  reserves nothing itself, so CLI sessions may spend the room the cloud calls in flight reserved, and
  the period end above its budget by up to what those calls cost once they settle), the step is held
  (`holdCli`: `paused` with `need` 1) and its session told (`session.interrupt` with `hold`). While
  held, each report, turn start or reconnect tells it again (a runner may have missed it), and marks
  it at its Job's limit once that is spent too, so a raised budget doesn't let it go. The session cuts
  its turns and says so with a `held` turn-end once nothing of it runs (a subagent's last calls reported): it is stopped then, never mid-call (a
  held runner ends it quietly), and its transcript resumes in a new turn once the limit lets it
  (`resumeAfterSession`: `retired`, then `resume`, which asks the limits again). A release before that
  end (`wake`) clears its mark once, under its run's lock, unless a limit holds it again, and tells
  the session to end: a held runner ends it quietly, and one whose CLI already exited answers with its
  end. A Codex subagent still draining then ends with it, and its last calls go uncounted. A
  reconnect tells a released session to end, a held one to hold. A held session's
  error fails nothing. A chat message, a steer the hold cut or a Codex input it may not have read goes
  again in the resume's prompt (`heldInputsBack`, at its held turn-end and again at its end, which may
  come without one: its CLI exited, a release or a reconnect stopped it); one it ran is in its
  transcript as well, so the agent may see it twice. A turn its CLI
  started by itself after the hold (a background agent ending) is cut as it starts and ends held
  again. A CLI killed without a clean exit restores older totals when it resumes, so its first calls
  then go uncounted (the runner subtracts what it reported). A report that sums several calls (a
  Claude Code turn's subagent calls, which come only in its totals) says how many (`calls`,
  protocol 50, those its runner saw): it takes a model's long-context rates only when its prompt
  per call is above the threshold (`costOf`), and then all at them. An older runner's report is
  priced as one call, as are the rows recorded before, which keep their cost: the ledger is never
  priced again. The average can under-count a report whose calls straddle the threshold (a
  subagent whose context grows past it, its calls then mostly below): we accept that, as the
  runner reports a subagent's calls only in their sum, and its count of them only errs low, so a
  report of calls each above the threshold is never priced below it.
  Telemetry: `dispand.spending.cli_holds`, `engine.cli` span events.
- **Harness slots:** each harness runs at most `harnesses.max_working` sessions on a turn at
  once (default 5, 1 to 100), counting every Job and workflow agent step on it. A slot is a
  step run with `working` set (`engine/slots.ts`). `SessionStarts.openSession` takes one before it
  writes a start: `take` locks the step's row, then its harness's (`FOR NO KEY UPDATE`: a step
  written with its harness holds the harness's key share, which `FOR UPDATE` would wait on), counts the
  working steps and marks the step working, or queues it (`queued_at`, `queue_class`: `person`
  for a manual run's start or a chat message, `resume` for an answer or a lost session's
  resume, `new` otherwise). A step's
  `harness_id` is set when its row is made (a Job's from its snapshot, a workflow step's from
  its agent) and again when it becomes ready, from the agent row read once for both the slot and
  the start, so an agent moved meanwhile is charged to its new harness. A step whose session
  stops working gives its slot back (`give`): it closes (`complete`, `fail`), asks a question
  (`syncWaiting`), or, in a chat, ends its turn (`turn-end`). Work coming back takes one first:
  an answer once no question of the step is pending (`answer`), a chat message (`sendChat`), a
  lost session's resume (`resume`). What can't go yet stays undelivered (`delivered_at` null)
  and the step queues once, with what it will do in `pending_action` (`start`, `deliver` or
  `resume`); a reconcile or a held delivery sends answers and messages only to a step holding a slot (`holdsSlot`).
  `give` hands the free slots, in the same transaction, to the next queued steps of the harness
  (class, then oldest first), marked working; once that commits, `handOver` does what each
  waited for: its run advances (a start), or its undelivered answers and messages go, or its
  session resumes. A run that fails takes its queued steps out of the queue before its slot is
  handed on. Once a run has ended nothing hands its steps a slot again, so a step of it goes on
  only while its turn is under way: a session running on its slot with nothing handed to it still
  to do (`turnUnderWay`), or a Tool step's call. Every other step of it still running or waiting
  closes in the failure's transaction (`closeEnded`), failed with `RUN_ENDED` ("Its run ended
  before this step could go on"), giving back its slot or its place in the queue, its session told
  to end: a branch waiting on a question (expired with the run), one queued for its answer or a
  message, one handed a slot it can no longer use, a loop. A step left pending never starts and
  stays pending. A branch that goes on closes as it ends (its result, its error), or as soon as it
  would need more: it asks a question (nobody is asked), its session is lost (it doesn't resume),
  a reconcile finds its session gone or not on a turn (a live one is told to end), or a restart
  finds it with no session (a Tool step the restart cut fails as any, then what else can't go on
  closes, in `recover()`). A stop fails every step itself. A Job has one step, so none of a Job's
  steps closes so but in the transaction that records its end (`job.failed`), and a workflow's
  steps write no Audit row. Each close is counted in `dispand.engine.ended_steps` and is an `engine.ended` span event (run and step ids). The cloud harness goes through the same paths: it emits `turn-end` only once no
  message waits in its turn. `recover()` hands the free slots to the queued steps first, then
  advances every active run, which starts the steps handed a slot before the process stopped,
  and hands over again those handed one to deliver or resume. Migration 0041 charges the open agent steps and marks working those with a
  session running. `runs.list` says which runs have a step `queued`; the run page shows it on
  the step. Telemetry: `dispand.harness.working` and `dispand.harness.queued` gauges by harness
  id and kind, `dispand.harness.queue_wait` (ms, by class), an `engine.slot` span event on each
  take, give and hand-over. The limits are set on the Harnesses page (`HarnessLimits`:
  `harnesses.limits` gives each harness's limit with its sessions working and steps queued,
  its type, kind and model, and its runner's name and whether it is connected (never a key or
  a base URL: agents read it to pick a harness),
  `harnesses.setLimit` changes it) and by an agent through an approved proposal
  (`harnesses_set_limit`, a grant; `harnesses_limits` reads them). Raising a limit hands the
  freed slots out at once, in the same transaction (`Engine.setLimit`); lowering it stops nothing, and new turns wait
  until fewer work.
- **Engine's parts:** `Engine` (`engine/engine.ts`) keeps a run's progression and its event
  pipeline, and hands whole concerns to classes of their own, each built in its constructor and
  holding its concern's state. A part's file sits directly in `engine/`, never in a folder of its
  own: the engine's source guards (`engine/place-sites.test.ts`, `db/launch-sites.test.ts`,
  `spending/holds.test.ts`) read that folder's files, not its subfolders. `Checkpoints` (`checkpoints.ts`) keeps the checkpoint Approvals
  `createJob` asks until their transaction is known to have committed (`announceCheckpoints`), and
  settles a person's answer to one (`settleRoot`, from `QuestionFlow.answer`). `BudgetHolds`
  (`budget-holds.ts`) holds a step where a budget or a limit per Job has no room, or at a plan limit (`hold`),
  reserves a cloud session's model call at its gate or holds its step (`reserveCall`), and lets
  what they held go on once none holds it (`releaseBudgets`, at once after a budget's change:
  `budgetChanged`) or their person lets them past a plan limit (`continuePastPlanLimit`). `PersonalGrants` (`personal-grants.ts`) pauses a personal action that can't
  spend its subscription now (`pausePersonal`), checks it again before it takes an input or an
  answer (`personalUse`, `personalAnswer`), keeps another person's answer waiting for its
  subscriber's consent (`consent`), and writes its Audit rows (`auditPersonal`). `ToolCalls`
  (`tool-calls.ts`) starts a ready Tool step's call without awaiting it (`startTool`), cuts it when
  its step stops (`cut`) or the engine does (the `stop()` signal it is handed), and fails those a
  restart left running (`failInterruptedTools`). `Chats` (`chats.ts`) sends the owner's message to
  the run's chat (`chatInput`), or queues it while the chat is busy, sends the queue's oldest once
  the chat is idle (`drainQueue`), steers a queued one into the turn under way, edits or takes one
  back, and takes the slot a chat's next turn needs (`takeChatSlot`, and `claimCloudTurn` for a
  cloud session's); it also interrupts a chat's turn through the engine's harness adapter
  (`interruptChat`), withdraws the turn interrupted (`withdrawTurn`), and completes a chat quiet
  long enough (`settleIdleChats`). `QuestionFlow` (`question-flow.ts`) checks an escalation at use
  and moves it on past an addressee who may no longer answer it (`checkEscalation`,
  `sweepEscalations`, `moveOn`), moves an item a person passes or takes over (`reassign`), and records a person's answer once, while the question is still
  theirs, and sends it to its session (`answer`, `toSession`). `Consulting` (`consulting.ts`) opens an ask to another agent as a Job of
  that agent (`recordAsk`, `openConsult`, and `openWaitingConsults` once its root goes on), answers
  it from that Job's end or its inbox (`answerConsult`, `answerFromInbox`), expires it with its
  asker's questions (`expire`), and ends it when a right is taken back (`endConsults`).
  `Delivery` (`delivery.ts`) is a step's sender: one pass at a time per step (`sender`, for
  `ask` and `deliver`), which sends what the session is owed in its runner's order (`inputs`),
  each row read anew and written in the session's write turn (`inTurn`). Every start, stop and
  input of a session goes through that one turn, the engine's own included. It also records what
  reached a session (a runner's receipt, `receipt`, or its `hello`, `receivedAtHello`) and owes
  again what may not have: a lost session's inputs (`unconfirm`, `unconfirmNow`, `dropSteers`),
  what a resume's start doesn't carry (`oweAgain`) and what a held session gives back
  (`heldInputsBack`). `SessionStarts` (`session-starts.ts`) starts a step's session (`startSession`,
  `openSession`) and sends every start of it, first or sent again (`launch`, `launchHere`,
  `startAgain`), each decided in the session's write turn on its step read again there (`still`), its
  scope checked right before it goes (`refusedForScope`), and written to the harness without waiting
  for it to arrive (`dispatch`); it holds the step sender, whose write turn every start goes through.
  `SessionResumes` (`session-resumes.ts`) resumes a step's session once a session it replaces has
  ended (`retired`) or once it was lost (`resume`), decided in the session's write turn on its step
  read again there (`resumeHere`), with what the session missed in its start's prompt (`toCarry`)
  and its Audit row (`auditResume`); it also decides each session still open on a runner that is
  back (`reconcile`), and opens a session whose start its runner never got again on its moved
  harness's runner (`followMoved`). It holds the engine's harness adapter, the step sender and the
  session starts, which send its start. A part calls back into the engine only through the functions its constructor hands it (`publish`,
  `settled`, `stopIn`, `wake`, `advance`, `goOn`, `createJob`, `announceCheckpoints`,
  `questionChanged`, `narrowSessions`, `ask`, `stopSession`, `sendHold`, `holdNow`, `turn`, `complete`,
  `fail`, `failNow`, `finishRun`, `endSessions`, `syncWaiting`, `runTx`, `workerSpent`, and another part's
  `hold`, `resume`, `settleRoot`, `toSession`, `expire`, `personalAnswer`, `personalUse`, `pausePersonal` or
  `auditPersonal`), which look the method up when called, so a test's spy on it still sees the call. The
  engine, or a part holding another (`SessionStarts` holds `Delivery`, `SessionResumes` both), calls a part's holder (a
  function that runs only where the step's place is held, such as `delivered`) through the field
  holding that part (`this.delivery.delivered(`, `this.starts.launchHere(`, `this.resumes.resumeHere(`), where
  `engine/place-sites.test.ts` finds each call. A part that sends work on a step's
  place holds the engine's gate and asks it with its own `admits` (`admitted`, `places.ts`), and
  one that starts work it doesn't await hands it to the engine's `keep`, so `stop()` waits for it. The engine's public methods
  stay on it and call the part. Code moved into a part keeps its telemetry exactly as it was (the
  `engine` tracer and meter, the same span events, metrics and logs), and a part records nothing
  of its own: splitting the engine changes nothing it records.
- **Why the engine is not built on a durable-execution library.** Its state is rows in the
  app's own database, advanced in transactions, and none of the libraries that do this fits
  that (checked against their docs on 2026-11-28):
  - DBOS keeps its state in a PostgreSQL system database, and its docs name no embedded option:
    Dispand also runs on PGlite (`DATABASE_URL=pglite:///<directory>`), and its tests run on both.
  - Temporal and Restate each need a server of their own beside the app; Dispand deploys the app and its database
    (`deploy/compose.yaml`) and nothing else.
  - Recovery is tied to the code that started the work. DBOS resumes a workflow only on a
    process running the same application version, Temporal replays deterministic workflow code
    (changing it needs patching or worker versioning), and Restate keeps a call on the
    deployment it began on. A Job that waits days for an answer outlives several deploys.
  - Steps are at least once by default in DBOS and Temporal: after a crash a step may run
    again, and the libraries ask for idempotent steps. The engine's rule is the other way: a Tool
    step cut by a restart fails and is never called again (`docs/PRODUCT.md`), so each step would
    need its retries turned off, which is the recovery these libraries are for.
  - graphile-worker doesn't backfill missed cron fires unless asked; with `fill` it backfills a
    time window, only for tasks it already knew, and can't limit it otherwise. The engine fires a
    schedule once, for the latest time missed.

  pg-boss needs no server of its own beyond PostgreSQL, and its docs say it runs on PGlite. It is
  the one slice worth reconsidering: timers, cron, sweeps and the daily purge, if the scheduler
  is reworked anyway. Not before, and not for the engine's steps.
