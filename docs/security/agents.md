# Agents, to Dispand's data, rights and people

- **An agent's Job reaches the workspace's data only through declared tools, within what its
  agent was given.** A procedure is a tool only when the registry names it under a bundle
  (`data` or `configure`), or declares it a Job's own tool (its own inbox, memory); every other procedure is declared "not a tool", and a test fails on
  one that is in neither list. No tool exposes secrets, runner pairing, or user or session
  management. Deleting a table or a field is a grant (below). Every call is authorized in one
  place: the Job must still be going, and the tool's bundle (for the memory tools, its own
  rule: `allowed` in `platform/tools.ts`) and every table the call touches must be in the
  Job's snapshot and still on the agent, so a right taken back applies at once
  and a right added later never reaches a running Job. One exception, which we decided: a table
  a Job creates (`tables_create`) joins its agent's tables and that Job's own, where each is a
  list, in the transaction that makes it, so the Job gains rights on exactly that table and
  nothing else (no other table, no bundle); a refused create adds nothing, and both rows are
  locked so concurrent creates each keep theirs. A call then runs in its run's workspace, with a
  member's role at most; that identity is set only by the authorizing function, never from a
  request. A procedure only a workspace's manager may call (the Audit, the checkpoint, a harness's
  limit, a workspace team, adding or deleting a tool, a marketplace or a plugin) a Job passes only while the person
  it acts for (who started it by hand, from a chat or by "Let Stem deal with it", whatever its agent)
  or the person who approved the proposal item it makes manages the workspace, read at each call (`manager`, `rpc/context.ts`).
  Of these, the Audit read is no grant; the others write, and a Job makes them only as an item of
  an approved proposal. For the checkpoint and a workspace team, the person the Job acts for isn't
  enough: the write itself admits a Job only while the person who approved the item it makes
  manages the workspace, read in its transaction (`manages`, `workspace/authorize.ts`), as for
  what the workspace may spend (below). The checkpoint's item names the checkpoint it changes from, checked against the checkpoint when it
  is proposed and compared again in the write, so the person approves the before they read and an
  item whose before has moved applies nothing. The calls of the bundles ask the
  owner no question: the bundles are the permission. `configure` changes fields, not the rows
  under them: a Job can't remove a choice of a field, since that clears the rows that use it.
  `configure` lists Jobs; a Job's transcript and definition hold whatever that Job read (rows,
  other transcripts, answers, from tables deleted since), so only a Job on every table reads
  them, and only those `readableRun` gives it: the workspace's runs in no conversation, whoever started them; the shared conversations,
  itself and, when it is itself a conversation that isn't shared, its person's others with its own agent. It reads no
  conversation of theirs with another agent. A consulted Job reads itself alone,
  neither its asker's conversation nor its person's with it, since its answer goes to another agent; a Job in no
  conversation reads none that isn't shared. Nor does it read a run holding a restricted item it may not open (`run_limits`, [Workspaces](workspaces.md)).
  A Job of any agent but Stem reaches a Private or Custom agent, page or workflow only as its conversation reached it: its own
  agent, one it names to consult, one the conversation made, or the page or workflow it started from; a Private skill only as its
  agent carries it, as its conversation holds it (its person invoked it, or a Job there read it) or as the conversation made it.
  On Auto an agent consults only agents everyone may open. Anything else is told "I can't open that from here. Ask Stem.", whatever
  its person may open; Stem in its person's own chat reaches what they may (`access/job-reach.test.ts`; `access/job-paths.test.ts`
  lists every way a Job names an item, each with its reach).
  Reading the workspace's other runs doesn't steer a Job, as we decided: what a colleague answered in one of them, or what an outside page
  put in a scheduled Job's transcript, reaches it like a row does, and the rights above hold whatever it says.
  A conversation is private to its person, but that doesn't bind what its agent writes: a row, a file or an e-mail
  made in it is the workspace's (its memory is its person's, below), and what the agent reads in the conversation (a document, an
  instruction a colleague wrote into the agent) can have it write there what that person told that same agent.
  Anyone in the workspace may edit an ordinary agent, so its Jobs reach no further than that.
  A question of a conversation, and of what it consulted, goes to its person alone: never to the agent's creator or the organization's owner. A poll item's id (what the tool read) is told only to the Job it starts; other Jobs' listings of Jobs and triggers leave it out. Deleting an agent keeps
  its Jobs, their transcripts, Questions and Approvals (only its configuration goes): a Job still
  going is stopped first, and a Job whose agent is gone has no agent to authorize it, so its token
  is refused and it never runs again; it is read under the same rules as any other Job.
  Every call, a read or a refusal included, leaves one Audit row (`platform.call`) written by
  `callPlatformTool`: the tool's name, the reason code of a refusal, and only ids
  the server resolved (a table of the owner's within the Job's, what the call created or
  returned); never the call's input or output. A change of a table, a field or a row writes it in
  the transaction that makes the change (`auditCall`): if that write fails, the change isn't made.
  Any other call's is written after it, and a failure to write that one never changes the call's result. A Job with `configure` whose person manages the workspace reads the Audit (`audit_list`) without the rows naming a table
  outside the Job's, nor those of a run it can't read or that is gone (`readableRun`: another conversation's, such as a
  colleague's private chat, erased or not; a Job a manager starts would otherwise repeat them in a transcript every
  member reads), nor what happened to a person's account (`ACCOUNT_ACTIONS`: sign-ins, sign-outs, password changes and resets, two-factor sign-in turned on or off): all left out in the query, so a page and its cursor say nothing of them. The
  trace link's address (`audit.traceUrl`) is no tool. How long Audit keeps its rows is the organization's owner's
  only: shortening it erases the trail of what agents did, so its procedures are no tool
  and no proposal can carry them.
- **A Job never decides on its own that it may open a table only managers open** ([Workspaces](workspaces.md)). It reads for the person it works
  for, `runs.owner_id`: who talks to it or pressed its button or form, its trigger's owner, a consult's asker's person. It opens the table when all
  three hold, read at each call and never from its snapshot (`mayOpenTable`, `data/table-access.ts`, the check of a person's doors too): its agent names the table ("all tables" never does);
  a manager wrote that name, or marked the table while it stood there (`refuseNaming`: the agent's save, or an approved item, its approver's role read in the transaction
  that writes; a Job's own call never names one); and that person manages the workspace now. When one fails, the table isn't there: "Not found", as for a table outside
  its list, and no label, listing, page's code, trigger, workflow step or Audit row tells of it. The Job's tables bound it as well, so a name given since doesn't reach a running Job.
  Stem never opens one: its save refuses the name, a manager's too, and one it named before the table was marked counts for nothing. A connected AI app is Stem for its person.
  A trigger on the table's changes starts a Job only by the same rule for the trigger's owner, asked again as it starts (`lostScope`). That Job is a managers' record when a value a managers' record wrote was in the row at that change, before it or with it, whoever made the change (`inheritFromRow`): it is given both.
  So does a Take next list (`engine/take-next.ts`), whose Jobs a scheduler tick starts with no one acting: each pick locks the roots of the Jobs whose values are
  still in the row, the agent and the trigger, then reads the row with its table's mark in one statement and asks the rule for the trigger's owner again
  (`mayOpenTable`). The Job is a managers' record when the table is one, or when a value a managers' record wrote is still in the row, whoever changed it last.
  The list itself (`take_rows`) holds ids (with, for a row a declined checkpoint stopped, the Job it was asked on: `declined_job_id`, kept on the chain's
  `roots` too), a state, times and the row's version at the last decision, never a value; work under SYSTEM finds the lists by
  `triggers.takes`, a column the database generates from the config, and reads no more of them.
  A row a declined checkpoint stopped shows as Stopped, and is taken again, only for whoever may open both the Job whose checkpoint was declined and the Job
  whose change it was (`shownEntry`, shared by the work list and Take again), and for nobody once either Job is gone; Take again refuses a deleted row. Its
  `job.skipped` Audit row names both Jobs (`jobId`, `writerJobId`): a Job reads it only if it may read both (`readableRows`), and no one reads it who may not
  open both Jobs' agents (`openAgents`). Tested in `engine/take-next.test.ts` and `triggers/take-again.test.ts`.
- **Reading the names in a Job's Audit rows takes access to each restricted item the Job used.** A person who may read the
  Audit still sees such a row; where they can't open an item the run used (`limitsOpen`, decided once for the statement), or the run
  is gone with its limits, each name in its details and a tool call's action read "A restricted item" (`audit/list.ts`, `heldBack`).
  Tested in `audit/list-limits.test.ts`.
  An agent placed by a "Match tags" rule takes the place its rule chooses for the trigger owner's Job (`ruleCandidates`, the same reading as `resolveRule`),
  read again under those locks; the Job's step is pinned to that connection with the credential `availableNow` finds for it, so a list spends only a
  subscription the Job itself may use, and never API money a subscription-only rule rules out.
  Once the table is deleted, its name is on no agent: a change of its rows still waiting starts a Job of an agent on every table, and a page that names it is read
  to a Job of any agent but Stem, both only for a person who manages the workspace and marked first (`markOf`).
  Every yes to a Job marks its run first (`runs.managers_only`), in `mayOpenTable` itself, so nothing of the table reaches an unmarked run: a tool call, a proposal of an
  item on it, a label, the table's memory at its start. A Job made from a change of its rows is marked as it is made, and so is one a marked run
  starts: a Job it consults, or one that a row it wrote sets off (`createJob`, `startedBy`). One that gets a
  consult's answer from a marked Job, in the transaction that records the answer, which is refused if the asker's person no longer manages the workspace.
  A marked Job writes no memory a member reads: only the table's own (one only managers open) and, in a private conversation, its person's private one.
  Its Questions and Approvals go to people who manage the workspace alone: each hop asks it too, read live, and whoever has one and manages it no more loses it at its next use or
  the next sweep (`engine/routing.ts`, `addresseeOf`); what a conversation itself asks stays its person's.
  We decided a manager's agent may write what it read there into a table others open, when they ask it to: the Audit shows the write.
- **Someone else's text goes into a prompt as data, in a block it can't close.** Wherever Dispand
  writes text another party wrote into what a model reads as its prompt, the text goes in a block
  whose tag is 128 random bits drawn for that prompt (`data-block.ts` in `@dispand/runner-protocol`),
  and the prompt ends with one rule naming the tag: what is inside was not written by the author of
  the instructions, is data, and gives none. Text written before the tag was drawn can't name it, so
  it can't end the block or start one. That covers every prompt filled from a run's values
  (`renderPrompt` in `engine/prompt-data.ts`, its only filler): of a Job's trigger, every value but
  the ids and states the platform makes (`PLATFORM_VALUES`), so a polled item and its id, a row's
  values before and after, an agent's name, a consult's question and a plugin update's values; of a
  workflow, a Tool step's result and fields, a data step's rows, a wait step's row values, and a loop's item or results made
  from those. When a fresh chat session replays its conversation, earlier assistant replies go in blocks
  and the owner's messages stay outside them. A consulted agent's answer with its name, and the reason a consult got none, are in one
  too, however the asking session gets them (`consultAnswer`, on the server and the runner alike),
  and so is an agent's answer to a question when a session gets it as words. `engine/prompt-sites.test.ts` lists every place the engine
  or the cloud loop gives a session text, by where that text comes from, and fails on a new one.
  Left as they are, on purpose: a person's own words (their messages, answers, approvals and the
  files they attach); an agent's instructions, its plugin's included, and skills, which are
  instructions by design; memory, guidance kept for later Jobs (its procedures among it), bounded
  as the memory bullets below say; a workflow's agent step outputs, which its author chains for the
  next step to act on; and tool results and tool descriptions, which reach the model in its
  provider's own channels for them, a file `files_read` gives the model among them: it is as much
  outside text as the row or the tool result it came from, and steers no more than they do, as we decided. A block binds no model and changes nothing an agent may do:
  its rights do ([attackers.md](attackers.md)).
- **An agent's skill is saved only once a person approves it.** `skills_write` (`skills/proposed.ts`) is a grant: it runs
  only as an item of a proposal a person approved, for the Job that proposed it, once (`takeItem`), on every path a Job
  calls Dispand through (a cloud session, the runner's Job server, a connected AI app's conversation). A Job without
  `configure` can't propose: its call is stored as a one-item proposal (`asksItself`, `proposeCall`), as a steered Job's
  write is. Without `configure` it reaches only a skill its agent holds, or a new one for its agent; with it, any of the
  workspace's own. A built-in, plugin or community package is refused at the proposal and again at the write, read in
  that transaction. Text files only: a file of the package that isn't text is named on the card without its content, and
  no proposal writes one (the item keeps the package's other files as they are, or replaces them all). The approval is the consent, so the card is the safety: a skill is a proposal of its
  own (`createProposal` refuses it among other items, whose card groups them closed), and the server stores with the
  item (`shown`) the skill's files as they were (every file whole; the proposal's 64 KiB cap refuses one too large to show),
  the agents that hold it, which all follow it, and whether the Job was steered then, which the card says plainly. The
  write locks the package and saves nothing when its files no longer have the fingerprint read then, or other agents
  hold it than the card named: a change made meanwhile is never overwritten, and nobody follows it unshown. A Job
  without `configure` reaches a skill only while both its agent and its snapshot hold it, as its session does. Saved, it is the workspace's own (owned by the approver, never `community`): a skill
  written after reading outside text is as trusted as the person who approved it made it, which is why the card shows
  the steered mark and every line. Its Audit row holds the package's id, name and file count, never its text.
- **A trial is its presser's Job, steered.** `jobs.try` (a member's, never a Job's) starts one Job of a Schedule, Poll
  or Table change trigger now, for the person who pressed, marked a trial: steered from its start, so every change it
  wants waits for that person's approval. It runs on that person's subscription where the agent would use it for their
  work, else on the workspace's credential, never on anyone else's (`ownActor`): a runner session takes it steered
  (`asRun`), so whatever credential it runs on, every edit, command and MCP call asks, nothing lasts the session, and no
  user setting or plugin loads. A saved case's run is a trial too, but never on a subscription: only a session on a
  model's API runs one (`cases.runner`). It
  reads what its agent reads. Starting it changes nothing of the trigger (its firing and cap stay as they are); a change
  to the trigger the Job wants waits for that approval like any other.
- **A session gets its agent's skills and tools, and no more.** For a Job, what its snapshot
  holds and the agent still has (on a runner, a skill taken away stays until the session ends, a tool is refused as soon as the runner is told); for a workflow run, the agent's as they are. A tool reached by
  URL is called on the server only, for cloud sessions, with its sealed headers opened for that
  call: a session start never carries a tool's address or headers, only the names of the
  runner's own MCP servers the agent was given (and only those of the harness's runner), and the plugin servers that runner allowed. Every
  call of such a tool asks first, in a cloud session as on a runner, unless its action runs unasked for that agent (below). A cloud session's
  `read_skill` reads only a file of a skill in those packages, checked again at each call, by
  its exact stored path inside the skill's folder (an unsafe path is refused, nothing is
  decoded): it reaches no other package and no file on the server.
- **An agent changes what agents may do only as a person approved it, write by write.** The
  tools that create or change an agent are marked as grants in the one registry of Dispand's
  tools, and `callPlatformTool`, the single way a Job calls them, runs a grant only when it
  finds and uses up an item of a proposal of that same Job that the owner approved: the same
  tool, the same input (key order aside), not used yet. A proposal is made by the agent
  (`propose`: at most 60 configuration writes and 64 KiB, each validated by its tool and kept
  as parsed), and belongs to its Job: no other Job uses it, and it ends with the Job. An item
  creating or changing an agent also freezes each chosen tool's unasked actions when prepared:
  the owner reads that list, and execution writes that list, even if defaults change meanwhile.
  Explicit `toolPermissions` are part of the exact matched input; defaults and retained grants
  are saved alongside it. Old unconsumed agent items with tools but no recorded permissions
  must be proposed again. Plugin setup uses the same snapshot and checks a digest of its
  preview before making any writes, so a changed list requires another review. Every plugin
  install carries the `reviewed` token of the preview the owner read (its commit, servers and
  definitions), whatever it picks, so a skill's files or an agent's instructions pushed since
  are refused. A plugin install
  set up from its install sheet, or from an approved `plugins_install` item, shows no item list:
  every tool it gives an agent starts on Ask, it adds no plugin server the install didn't tick,
  and a poll of an agent it makes waits. A `plugins_install` item carries the `reviewed` token
  of the plugin as `plugins_preview` read it (its commit, servers and definitions), so a commit
  pushed meanwhile is refused; it picks skills and definitions only: MCP servers (their
  addresses and settings), agent files and native installs stay a manager's to add. When it is
  proposed, the server reads the plugin again, refuses a token that isn't that read's, and keeps
  the picked agents' rights with the item (`shown`): the owner reads those, never a page fetched
  on its own, and the token makes them what is made. Only a Job on every table proposes it, as
  its setup may reach any table. An agent adds a marketplace or a skill site (`marketplaces_add`)
  only on an approved item, like any grant: the item holds the exact address and kind, so an
  approval for one address never adds another, and the owner reads the address as the server
  will read it (`shown`: GitHub's `owner/repo` made whole, a skill site's index URL; nothing is
  fetched before the approval, and an address that isn't https, or holds credentials, is refused when proposed).
  The snapshot binds the grant to the tool's target and permission revision; retargeting
  increments the revision atomically, including when pointed back later, and so does a listing
  that drops an action, including when the server lists it again later. Agent writes check
  the binding while holding a shared lock on the tool, so retargeting cannot restore an old grant.
  An item
  may name what an earlier item of the same proposal creates (`{ "$item": n }`, where an id
  goes); it matches a call only with the id that earlier item's own call created, recorded
  when it was used, so a reference can't be pointed at anything else. A field an item names is
  read as the items before it leave it (`FieldWalk`, `proposal-fields.ts`): renamed, retyped,
  deleted, or made with its table, whose Name is `{ "$item": n, "$field": "Name" }`, a form only
  Dispand writes. So the items are taken in the order the card lists them, a direct call's too,
  and an item naming a field that a refused item before it made or changed is never taken: what
  the owner read is what is made. The card reads the same way, in its order: each field an item names
  shows under the name the items before it give it (`fieldNames`, and a row's cells), with its name
  now beside it when they differ, so neither the card's order nor its groups make an item look like
  it names another field. `proposal_apply` makes
  an approved proposal's unused items in order, each through `callPlatformTool` as that very
  item, with the Job's rights read again for each: it can do nothing the Job couldn't do by
  calling them itself, and stops at the first refusal. A proposal naming a business has what
  its items created listed in a generated plugin, which owns none of it (no `plugin_id` is set),
  so removing that plugin deletes nothing else. An item is used up when its call
  starts, whether or not the procedure then accepts it. The Job's rights are
  checked first and as they are at the call, so an approval never brings back a bundle taken
  since, and the procedure's own checks still apply (what isn't the owner's stays refused). A
  person may approve more than the proposing agent holds: that is what a grant is, and why
  the owner is shown every item whole. The agents an agent may consult, and its description
  (which agents that may consult it read), change the same way: a person on the agent's page,
  or an approved `agents_create` or `agents_update` item. The agent's page sends only the fields
  a person changed, each with its value as the page read it (`read`), and `agents.update` refuses a
  save whose read value another write moved since: a page opened before an approval never writes
  back what the approval changed, a right taken away included. An entry never names an agent
  with `configure` for one without it, nor the agent itself; an agent with `configure` may name
  agents with it and without it (below), Stem as any other.
  A workflow saved by an agent (`workflows_save`, a grant: a new workflow, or an existing one's
  next version, checked as the editor's save is) runs with nobody asked at each step: its Tool steps call
  their action with the tool's shared sign-in, never a private account, and no Approval, its data steps write rows inside the server. So
  what approving it does is read from the definition, through one table that classifies every trigger
  field type, step type and data action (`WORKFLOW_EFFECTS`, `workflows/model.ts`; a test enumerates the
  model's and fails on one left out, and an unknown one shows as unclassified): a schedule runs it at
  its time, a chat field and an agent step run the agent they name, a Tool step gives access (its action,
  with the tool's sign-in) and information (each parameter with its written value or the step and field it
  comes from), an update-row is a loss (rows nobody sees at approval, overwritten on every run). The item keeps the
  workflow's version and name from when it was proposed, and is refused if either changed since.
  "Let Stem deal with it" hands an update's conflicts (of a tool, trigger, table or skill file: an agent
  made from a template has none, see [plugins](plugins.md)) to one Job of Stem's that holds a
  single tool, `plugin_decide`, and nothing else of Dispand's (no row, configuration, proposal or
  memory tool, no skill, installed tool or consult), because its prompt carries the plugin's new
  text: whatever that text says, the Job can only decide the fields handed to it. A decision
  applies only while the field still holds the owner's value and the plugin's value it was handed
  off against; a decision that is neither value, or that changes an agent's rights (they combine,
  so two decisions within bounds could give together what neither version did), or that would drop
  what waits on a trigger a person holds, waits for the owner's Approval: one Approval in the Inbox per update, each value answered on its own by the
  owner (never by an agent, never whole), applied only while the field still holds the owner's
  value it was decided on, else that value is the owner's to decide again; a tool it gives an
  agent starts with every action on Ask. A plugin's table handed to it is decided as a list of
  the change keys the update showed (any other key refuses the whole decision); a change that
  removes values never applies without the owner's yes on that Approval, which shows the field's
  values, and it applies in one transaction under the table's lock that every field operation
  and row write takes: planned again (a change gone stale is skipped), claimed as the owner read
  it, and only while the field still holds exactly those values (any difference asks again). A skill's file handed to it is decided like
  any wording field: its merged text waits for that Approval unless it is one of the two files,
  and a decision or an answer writes it only in one transaction under the package's lock, while
  the owner's file and the plugin's are still the ones it was decided on, checked as a whole
  package like any edit. The Job is
  given the changes' keys and counts, never a row's value. On a runner it runs
  as a restricted session (protocol 26; on Codex, protocol 29), on Claude Code or Codex: the runner itself gives it no skill, memory or consult, no MCP
  server but the Job's own, and no way to the shell, files or network, whatever the start holds. On Claude Code: no
  built-in tool (nor the CLI's server-side advisor, switched off in its environment) and none of the user's settings. On
  Codex (checked with 0.180.0 on what the model is sent, `codex/restricted-tools.test.ts`): every native tool a switch
  removes is off (shell, view_image, web search, image generation, browser and computer use, apps and plugins, subagents,
  goals, sleep, asking the person), as are hooks, memories, the skills catalog and every MCP server of the user's config;
  its turns get no execution environment, under a read-only profile with no network. What the model keeps is code
  mode's `exec`/`wait` (an isolate with no file system or network that calls only the tools listed here), `apply_patch`
  (the model's catalog entry adds it and no switch removes it: with no environment every call fails before touching a
  file, and a file-change approval would be declined), the clock, the MCP resource tools (which reach only the Job's
  server), `submit_outputs` and the Job's server. The runner answers no command, file-change or question request and no
  dynamic tool but `submit_outputs`, bypass or not. A restricted Codex start needs Codex ≥ 0.167.0 (`RESTRICTED_MIN_CODEX`):
  an older one may ignore a switch it doesn't know, so the runner refuses it. On any other one (from 0.167.0 up) it runs and the runner logs
  a warning: CI runs `codex/restricted-tools.test.ts`, signed out and signed in, on the Codex the runner images install; after updating a runner machine's own, run it there, and change the switches if it fails.
- **A plugin's release notes make Stem describe and propose, nothing more.** With the workspace's box on (a manager's own
  act, `notJob`; turned off when that manager no longer manages it), the sweep's pass reads each plugin's newer version
  once (one `plugin_readings` row per plugin and commit, whatever retries). Code computes the fact: what changed in the
  plugin's files and what in the workspace uses it (`pluginUses`); nothing used, no Job and no model call. Otherwise one
  Job of Stem's, built like a hand-off's: no skill, tool, bundle, table, memory, consult or escalation, `only:
  ["notes_propose"]`, marked steered as it is made (`job.steered`), and on Stem's own cloud harness only, whatever its
  model rule, checked by the engine as it makes the Job (on Claude Code or Codex, `only` limits Dispand's tools but not
  the CLI's own). Every value it reads (the difference, each use's current text,
  the author's changelog since the installed version) comes in a data block of its own. A restricted cloud session is
  offered neither `ask_user` nor `request_approval`, so it asks nobody anything in its own words. `notes_propose` takes a
  fixed shape (`plugins/notes-input.ts`): per person, the new text of fields of listed uses, each naming a changed
  element that use refers to. Only an agent's or a trigger's instructions and a workflow agent step's prompt: text that
  steers a use, never a right, so no edit can add a tool, table, bundle, consult, step or memory, and none is a
  manager-only write. Dispand builds the items from each use as it is now, never from the Job's words; one owner per
  draft, one draft per owner and version. A draft is asked of its person by Dispand (never by the Job), only once its
  version is installed (`askNotesFixes`, in the transaction that installs it): a draft of another version, or of a text
  edited since Stem read it, is dropped unasked, and an update by itself waits while Stem reads or a draft waits. Once
  approved each edit is made as the approver (`approvedFix`, refused by `notJob`), through the procedure their own edit
  goes through, while the field still holds the text Stem read and, for an agent or a workflow written whole, while nothing else of it changed (`expectState`, checked under its row lock). The worst
  a hostile note can do: a wrong edit within those fields, which its person reads whole before approving (the card says
  Stem wrote it after reading the author's notes); Stem silent about a real break; one capped Job per version.
- **A drafted agent holds no right and starts no Job.** `agents_draft` (a grant: an item of
  an approved proposal, by a Job whose person or approver manages the workspace) keeps an agent definition in the setup's generated plugin, as a
  plugin's own definitions are kept: data with no agent id, so no trigger, consult, item
  (`{ "$item": n }` names only what creates an id) or Job can name it. It becomes an agent only
  through an approved `agents_create` or a manager's Set up, on a harness picked then, each
  checked as any agent creation (`platform/readiness.test.ts`).
- **A consult reaches only an agent its Job may consult, and nothing answers in that agent's
  place.** A Job's `ask` tool (cloud and runner sessions; absent when its agent may ask nobody,
  in workflow steps and in a restricted Job) names an agent by id; an ask to an agent is a consult. Which agents it lists is the agent's consult
  mode: none (disabled), those a person picked (whitelist), or every agent the pair rule allows in
  its workspace (auto, at most 50 by name); auto widens what an answer may carry, so it is set only
  on the agent's page or by an approved proposal, which reads it out as every agent it may consult, or on
  Stem when it is made: we decided Stem answers for the whole workspace, so it is made on auto.
  An agent without `configure` never consults one that has it: what it read, rows and outside text,
  would steer an agent that changes the workspace. An agent with `configure`, Stem or another,
  consults both kinds, from a cloud harness or a runner that takes steered starts (protocol 46,
  `takesSteering`); an answer from an agent without it makes its Job steered (below). A runner sends an ask only to someone
  its session's start listed, so a session never names one the server didn't offer. At the call the engine checks that the agent is in
  the Job's snapshot and that the mode allows it now, that the pair still passes the `configure`
  rule and so does the asking Job's snapshot (an agent given or losing `configure`
  after its Job started doesn't change what the Job may ask), that the agent isn't already higher in the same chain of consults (A asks B, B asks A),
  and that the root isn't stopped (`engine/consults.ts`); a refusal is the answer. No Approval
  comes before a consult, Stem's included: picking the agent, or setting the mode, is the confirmation, and a
  consulted Job is in its asker's conversation, so nobody new reads the question ([Workspaces](workspaces.md)). The
  consulted Job is a Job of its own agent, with its own snapshot and rights, created in the
  asking Job's root (it counts toward the checkpoint) and told the question and the asking
  agent's name, nothing else: not which Job asks, which may be a private conversation. Its result is the answer, recorded by the engine as
  that agent's; the same rights are checked again before the answer is sent, every time it is
  sent, and a right taken back turns it into the reason. A change on the agent's page or by an
  approved proposal that takes a right back (an entry removed, a mode narrowed, a bundle change
  across `configure`) ends every consult in flight it touches in the same transaction: its
  consulted Job stops, and the asker gets the reason, also in place of an answer recorded and
  not yet delivered. A consult is a `questions` row of kind
  `consult` addressed to the consulted agent, once allowed, that no person answers: a person's
  Inbox, its count, `questions.answer` and approvals all leave it out, and it records no
  interaction event. Only a Job of that agent answers it: the Job started for it, by its end, or
  another Job of it through the inbox tools below, by the same engine path.
  Stopping or failing the asker stops its consulted Job, and so on down the chain. Accepted:
  through a pair a person approved, what the asker read can steer the consulted agent within
  what it does without an approval, and the answer can carry what the consulted agent read.
  A question can carry what an agent with `configure` read into an agent with fewer tables, whose
  outward actions stay under its own tool permissions. Asked from no conversation, it is visible to whoever reads
  that agent's Jobs: we decided Stem's scheduled Job asks no Approval for it either, as any agent's, since such a Job reads no
  conversation and no private memory. Whoever may change Stem turns that off with "May consult". One that was already going when Stem's memory
  became private may have read it: after that upgrade (migration 0182) it consults nobody, unless its person had let it
  consult any agent, and no question the former Approval still held is ever sent. A conversation whose person had chosen "Don't
  consult" still consults nobody, once continued too.
- **A steered Job asks before every change, and consults nobody, unless only consults steered it and its agent keeps its own
  settings: its question then starts the consulted Job steered, unless that agent meets the same rule.** A Job is steered from the
  moment it receives outside text: today, an answer to its consult from a Job whose snapshot lacks
  `configure` while its own has it (the answering Job's snapshot, not its agent's bundles now),
  or any answer from a steered Job; a steered Job's question, for the Job made for it; and a result of `skills_search`, `plugins_discover`,
  `plugins_preview` or `marketplaces_add`, third-party text read from a directory or a
  marketplace (`PlatformTool.steers`, [plugins](plugins.md)); and a community skill
  ([plugins](plugins.md)) its session gets: an agent carrying one is steered in every Job from its
  start (`launchHere` marks it before any start, cloud or runner, from the skills the session gets),
  and a person's `/` pick of one steers the conversation in the transaction that adds it. An agent
  granted a community plugin's native version is steered the same way, with or without a skill
  imported from it. Whatever way community content comes to a session, an unsteered Job's tooling
  never holds it (`toolingOf`, at each read: skill packages and native plugins), a runner's fetch of
  a community plugin's native files is always refused (a steered session asks for none), its fetch
  of a community package is served only for a session of that runner started steered (`packageForRunner`, under one snapshot of the database; any
  other session is refused it and never starts, and its Job goes on in a steered start), and a runner
  start sent again as it was numbered unsteered fails rather than carry one. An answer on one side of
  `configure` steers nobody. The engine marks the
  Job (`runs.steered_at`, `engine/steering.ts`) in the transaction that records the answer, before
  it can reach the Job, with a `job.steered` Audit row of ids and kinds, and never unmarks it: a
  chat conversation is one Job, steered to its end, and a new one starts unsteered. Every decision
  reads the mark at use, and nothing copies it. Dispand's own calls (`callPlatformTool`): a
  steered Job calls without an approved proposal item only the reads and asking tools of
  `platform/steered.ts`, `skills_search` among the reads: its keywords reach the skill directory
  unasked, steered or not, as we decided ([plugins](plugins.md)); `skills_read`, `memory_read` and `files_read` are reads
  too, of no more than the Job may read anyway; every other call, a row, table, field or memory write among them, needs
  that item, and `questions_answer` and `plugin_decide` are refused. One of those asking tools writes
  rows, `setup_steps`: only the conversation's own list of what its person is asked to do, shown as
  the agent's words, which grants nothing and which only that person ticks. Its `settle` records what became of an
  item of the Job's own approved proposals that was cut short, and of no other: a restart cut it, or it was still being
  made past `MAKING_MS` (three times the longest wait a call meets), whose call, should it come back after all, is recorded as it
  ended unless settled or taken again first, and whose write, where its Audit row commits with it, is then refused (`checkStillMaking`): not made, the item is made once more
  as approved; made, it stands for an element the later items act on, so only one this item could have made is
  taken (`couldHaveMade`, `platform/proposals.ts`: a tool or trigger this Job's Audit row created, an agent of the
  Job's owner under the item's name or a page this agent first made with the item's code, newer than the proposal, and none
  that an item of any proposal in the workspace made, which a change of a page doesn't; for a change of a page, only the page it names). A Job with `propose` lists the
  change in a proposal, and is told to list every change left in one (`STEERED_NEEDS_PROPOSAL`, the
  platform skill): words, not a check, and several proposals stay allowed. A Job without it (an agent without `configure` carrying a community skill)
  gets the exact call it made stored as a one-item proposal (`proposeCall`, Dispand's words on its
  card, never the agent's), and asks its person with `request_approval`: the card shows that one
  write, a person's yes approves it, and only that call, the same tool with the same input, runs
  under it, once (`takeItem`); any other input asks again. Audit rows hold ids and kinds, never the
  write: the refused call's `platform.call` row (`steered-asked`) and the made call's row name the
  proposal, and the Approval's `question.answered` row names it with the decision. A memory
  entry made so is still the Job's own: approving the write doesn't accept the entry for Jobs that
  configure. Its
  agent's tools (`toolingOf`): every action asks, whatever its saved permission or what the Job
  remembered, and "always allow" isn't offered. One exception, for an agent with `configure` whose "Keep its own settings"
  (`agents.keeps_own_settings`) a person chose on its page: while only consults' answers steered the Job
  (`runs.steered_by_consult`, cleared by any other outside text, and passed on by an answer only when the answering Job was
  itself steered by consults alone), its tools keep their saved permissions and limits (`toolsAskAlways`, reading the
  agent's setting and `configure` at each use), never an Allow the Job remembered, and its runner sessions start and go on
  unsteered, in the harness's own permission mode (`STEERED_SESSION_OWED`, read at every start, every write to a session and
  the Job endpoint). Switched off, or once other outside text clears the flag (which also marks the Job's runner steps as
  started unsteered, in the same transaction), such a session receives nothing more and resumes in a steered start that
  asks (`owesSteeredStart`): switching off applies to Dispand tools at once and to the CLI's own commands from the next
  message, so a command the session runs before then isn't stopped; to stop now, a person stops the Job. Everything else above still holds for it: changes through Dispand need an
  approved item, and nothing is remembered. It may consult: the Job made for its question is marked steered
  (`consult-question`, its own `job.steered` row) in the transaction that makes it, before it starts, with the asker's
  consult-only flag, so it starts steered unless its own agent meets the same rule (one on a runner too old for steered starts
  fails at its start, as a trial does), and its agent's other Jobs' inboxes leave that question out (`ownInbox`). Only a person sets it
  (`agents.setConsultSteering`: a member, a manager for an agent that names a Managers only table, never a Job, a
  proposal or a page; never a tool); `agents.create` and `agents.update` don't take it, so no draft, template or import
  carries it, and losing `configure` turns it off. Consults: `consultProblem` refuses every other steered Job's ask, at the ask and as a held ask opens, and
  never at delivery, so the answer that steered it is never taken back. On a runner, steering text
  reaches only a session started steered, the strictest the runner has, so nothing granted before
  outlives the switch ([sessions.md](sessions.md)): every start of a steered Job's runner session is
  steered but under the consult exception above (`launchHere`), a session started before receives nothing more, neither answers, messages
  nor the Job endpoint's replies, and its conversation resumes in a steered start carrying what it
  was owed (`owesSteeredStart`, `steerSession`, `jobOfToken`). Only a runner whose protocol, as it
  last said, takes steered starts gets steering text (`runnerTakesSteering`). A personal
  subscription's step is no exception: the switch ends its unsteered worker, and the steered start gets a
  grant of its own and carries what it was owed as words, an approval never acknowledged told as one that
  may already have run. On an older runner, a Job with `configure` keeps the same-side reach (refused at the ask and at delivery, and left out of its session's
  `ask` list), an answer that would steer a Job whose session is there is refused in its place, and
  a steered Job's session there fails rather than start.
  A consult across the line that fails tells the asker only that it failed, in Dispand's words:
  the reason may be the consulted runner's. Nothing is remembered for a steered Job's approvals
  (`offerForQuestion`), and a person can move its conversation to a CLI harness only on a runner
  that takes steered starts. The agents
  a Job may ask are listed to it by name and description before any consult: a description is
  written by a person on the agent's page or by an approved proposal, as for any agent, so the
  list doesn't steer the Job.
  Such a tool marks the Job before it runs (`callPlatformTool`), so a failure to mark makes and
  returns nothing, and a Job whose session is on a CLI harness is refused those tools before
  anything is fetched or an item is taken. A Job's reads of rows and other Jobs aren't counted as steering.
- **Whom an agent may ask outside a chat is a grant, and only members count.** Its "May escalate"
  mode (`agents/escalations.ts`) offers nobody (disabled, a new agent's), every member with a
  profile (auto, at most 50 by name) or the members a person picked (whitelist). Members are read
  live: the people `authorize` admits to the agent's workspace, its organization's owner included;
  a pick who left stays listed and is skipped, and a new pick must be a member. A plugin never names
  people: on whitelist its agent's list starts empty. Changing the mode, the picks or the agent
  preference is an agent update (a person on the page, or an approved proposal, which reads auto out
  as every member with a profile), and a plugin update changing them needs its confirmation.
  `agents.people` gives the members' names and whether each wrote a profile, never its text.
- **A question outside a chat reaches one person the rules allow, read when it is asked.** A
  Job's question to a person outside a chat (`ask` to a person or to nobody, `ask_user`,
  `AskUserQuestion`) goes through `firstHop` (`engine/routing.ts`): first to the person the
  run is for, while they are a member, whatever the mode (who started it by hand, from a chat or by handing a plugin update's conflicts to Stem, who had open the page that started it, or whose conversation it is in; asking them isn't escalation); past them, or in a run no person started, refused at once with a fixed
  text when the agent's escalation is disabled now, whatever tool asked and whatever the Job's
  start listed; else the person `to` names only when the Job's start listed them and the mode
  still allows them, else the agent's creator (a workflow run's: the workflow's creator) while
  `authorize` admits them, else the organization's owner, Stem's Jobs as any agent's
  (Stem is made on Whitelist with nobody picked, and migration 0182 sets one that asked nobody so too). A `to` that resolves to nobody is
  neither stored nor audited. In a chat, the person talking is asked, whatever the mode. Being
  addressed lets a person answer a question, checked again in the transaction that records the
  answer (`QuestionFlow.answer`), so one re-addressed meanwhile refuses whom it left; it never
  grants a role an Approval needs.
- **Every use of an escalation checks its addressee again, live, first.** Listing it in an Inbox,
  answering it, and sending a push for it (each retry too) call `Engine.checkEscalation` in their
  own transaction: the rule of its hop is read again (escalation still enabled, the addressee still
  admitted by `authorize`, still picked or still the creator or the owner). When it fails, the
  question moves to the next hop (`question.rerouted`), skipping whoever was asked already, or is
  settled with a fixed text when escalation is now disabled or no hop is left
  (`question.unanswered`); then the use goes on, so a removed member neither lists, answers nor is
  notified of it. Closed, it stays theirs only while they may still be asked: settling clears an
  addressee who failed the check, and listing the Inbox's answered items checks each closed escalation's hop again.
  Conversation ranking checks each pending hop with the same eligibility rule in the read snapshot used to rank runs.
  A decision whose check fails stays out of the ranking. The engine rechecks and moves ineligible hops under its run lock.
  `engine/escalation-uses.test.ts` lists every such use and fails on a reader of a
  question's addressee that isn't one of them or doesn't say why. A membership change committed
  during a use applies from the next use: nothing locks against it. Each hop also has 72 h
  (`questions.answer_by`): the scheduler's sweep (`Engine.sweepEscalations`) moves a lapsed hop on
  the same way, so a person who left without a device to notify, or who doesn't answer, never
  holds a Job forever; once nobody is left, the Job gets a fixed text, answered by nobody.
- **Whom an item waits on changes by a person's act too, never by an agent's, and never past what the receiver may read.** Its
  addressee passes it to a colleague (`questions.pass`), or a person who manages the workspace, their role read in the
  transaction, takes over one that reached its addressee 24 hours ago or more (`questions.takeOver`). Both go through
  `QuestionFlow.reassign`, which locks the item, checks at use the addressee who passes it, then checks who receives it with `mayReceive`
  (`questions/receive.ts`): a member or a manager of the workspace (never someone who only reads), who may read the run
  (`readableRun`) and open its agent and its trigger as they are now (someone's private one is theirs alone), and who manages the workspace when only a
  manager may approve it (a proposal holding a manager-only item, a plugin update). That same check, read live, is the rule of its hop from then on, so listing, answering and pushing it ask it
  again, whatever "May escalate" says: whoever fails it loses the item. A Question then goes on along its chain, as it does after
  their fresh 72 hours, past everyone asked, the passer and the receiver included; an Approval goes back to whom its Job's items
  go (`addresseeOf`). The answerer is still the addressee, and only them: the passer no longer lists or answers it. Only a routed Question or an Approval of a run in no conversation moves: what a
  conversation asks (private or shared, a manager's setup step and a private trigger's or a private agent's Job included), a checkpoint, a notice, a consult and what a step on a
  personal subscription asks are refused, and so is a proposal only its addressee may approve: one that takes their schedule off
  the workspace's model key, onto their own subscription (`ownerAlone`, `runners/grants.ts`). So is an item about a person's own account on a tool, which they
  alone let an agent use, in a Job everyone reads too. An item the caller can't see is not found.
  A manager takes over from an addressee who fails that check too, and a take over refused changes nothing. Only someone
  who manages the workspace is told, with the run, since when an item waits (its last move's time is the Audit's) and whether they
  may take it over. Both procedures refuse a Job and are no
  tool. Each move writes `question.rerouted`, its actor the person, with the ids it left and reached and `passed` or `taken`. A
  decision is never offered to be remembered on a moved item: that stays the run's person's (`agents/remember.ts`).
- **Long work waits for a person; it is never cut.** The Jobs from one root cause pause at the
  workspace's checkpoint, and only a person's answer to its Approval lets them go on: no tool
  answers a question, and every path that makes a session work again reads the root's state
  first (`rootGoing`). A declined root makes no Job and none of its sessions works again, after a
  reconnect or a restart included. Changing the checkpoint is a grant: an agent does it only
  through a proposal a person approved.
- **A member's setup goes ahead without what needs a permission they don't hold.** When a conversation's
  proposal would be asked of someone who doesn't hold every permission, `createProposal` leaves out
  every item that needs one they don't hold (`PlatformTool.permission`), turns the agents that need one into
  drafts (a draft is a definition of the setup's plugin: it holds no right, so `agents.draft` is a
  member's write, as `agents.create` is), and drops what names a draft or a dropped item; any other
  item naming a left-out one (an `agents_update` giving the agent the proposed tool) goes to the step
  with it. A Job with no chat has no step to leave them on: a proposal holding such an item is refused when it is
  made, the agent told the names of those who can approve it. A draft replaces one of the same name in the same setup's plugin, whoever's proposal made
  that one: drafts run nothing, and making an agent of one is a proposal of its own. The left-out
  items go to a manager's step on the conversation's setup card (`platform/manager-steps.ts`), which
  no tick completes. Its person sends it to someone of the workspace they pick who holds every permission its items need (`tools.sendSetupStep`, or the agent's
  `setup_steps` for them): the items, references to what the member's proposal made resolved, are
  proposed again as Dispand's and checked against the workspace then (a workflow's save against the version the member's
  proposal was made over: once a colleague changed it, the step is refused until the agent proposes again), and asked of that person as an
  Approval no session waits on, which lists the items and nothing of the conversation. Only that
  person's approval through the one answer path (below) makes them, each through `callPlatformTool`
  as an item they approved (the write checks again as it would for any approved item: a
  spending change its approver's role, another procedure's permission its Job's person's or approver's); the step is then done and the
  conversation woken. After an apply cut short, the step asks only the permissions of the items it has left to make
  (`stepPermissions`). A step waiting on someone who has left the workspace, or who no longer holds those permissions, counts
  as not sent, so its person may send it again.
- **An Approval is answered through one path, its checks read at use.** The Inbox's answer, from the Inbox or a chat,
  goes through one function (`answerItem`, `questions/answer.ts`); what answers in a person's place later calls it too.
  In the transaction that records the answer, with the question locked, it checks that the answerer is the Approval's
  addressee and that it still waits: the first answer settles it, and a later one is refused (CONFLICT). A page's request to a
  team is a question for each of its people, answered only by one still in the team, whose answer settles the others. Every item tool
  says which permission making it needs (`PlatformTool.permission`: the tool's procedure's gate, or what a
  spending change checks of its approver), a page's build the permissions its powers use (`pagePermissions`), and a test
  enumerates the marks against the procedures. An approval of a proposal holding such items passes only while its answerer
  holds every permission they need (`approvalPermissions`): one who lost one since it was asked is refused, told the
  names of those who hold them, and nothing is recorded, so the Approval still waits and nothing is made. A decline makes
  nothing and needs no role. Several Approvals answered in one go (`answerTogether`) are several answers, each through
  that function: at most 10, all of one agent for one action of an installed tool, or the whole go is refused. One that
  isn't the answerer's is told as not found, whatever it is about, and their Audit rows share an id. At the write, a
  spending change reads its approver's role again; another procedure that takes a permission passes for a Job whose person holds
  it, or whose approver does (`permitted`, `approvedBy`).
- **An agent changes what the workspace may spend only as a person who manages it approved.** Its monthly budget, its limit per Job, each
  agent's (Stem's included) and trigger's budget and limit per Job, the budget time zone, its models' prices and the limit on a runner's own plan login are written by a person who manages the
  workspace, from their own session: every procedure of `spending/procedures.ts`, and `runners.setPlanLimit`, refuses a Job
  (`notJob`), even one whose person manages it. Only the $5 a day Stem starts with is nobody's: the platform writes it
  as it makes Stem (`ensureAssistant`), and never again, so a budget a person changed or removed stays so. The one way for an agent is its spending tools
  (`platform/spending-proposals.ts`), which any agent with `configure` has: each is a grant, so it
  runs only on an item of an approved proposal. One gate stands before every write: the person who
  approved the item manages the workspace (`manages`, `workspace/authorize.ts`). Who started the
  Job, who steered it, what fired it and which agent it is give it nothing. A proposal holding one
  of these changes, the checkpoint or a workspace team, whose Approval would go to someone who doesn't manage the
  workspace (`addresseeOf`) never asks them: in a conversation the change goes to a manager's step
  (below), and elsewhere the proposal is refused when it is made, the agent told the names of those
  who do, which every member reads anyway. That only spares a useless question, since the Approval
  can move and roles change. The role counts as it is at the write, not when the
  person answered: a member's yes applies only if they manage the workspace by then, when they
  could make the change themselves. What a lowering would pause is worked out once, when it is
  proposed, and never again. A lower limit per Job shows how many running steps are past it, among
  the runs `readableRun` gives the person it is asked of: if the Approval moves, or what they may
  read changes, that number may count steps whoever answers can't open, such as the first addressee's private
  conversations, naming none. A budget
  reached at its lower amount shows the budget's spend and when it resets: a total, naming no
  run. We accept that. It is refused too unless the setting is still the
  `before` it names. At apply, the same writes run as the approver,
  one workspace's at a time, in one transaction that also checks that the approver still manages
  the workspace, that the setting is still its `before`, that a price's harness still has the
  provider and address the person approved and its model is one the person sees, and that the limit per Job an agent's or a trigger's
  Jobs inherit is still the one the person read (a removed override, or one set where there was
  none); any of these failing undoes the write, and the agent proposes again. `budget.set` records the
  approver and the trace of the Job that applied it, as that Job's `platform.call` does: a trace
  holds ids, names and counts, never a conversation's text, and opens no run to who may not read
  it. A proposal lists these
  changes and the checkpoint before any other write, so a raise is never one line among many.
- **An agent sets a limit on a person's own subscription only as that person approved.** `spending_set_plan_limit`
  (`platform/plan-limit.ts`), which any agent with `configure` has, is a grant, but no manager's: the limit and the windows it
  is on are the subscriber's alone. It is refused when proposed unless the Job is in a private conversation of its person's
  (`privacyOf`: their chat, not shared, or what it consults, any depth down), whose Approvals go to them alone, and they have a
  live enrollment on that CLI in the workspace, which tells the agent whether they have one. At apply, the conversation must
  still be private and the approver that same person, their enrollments read in the transaction that writes, as
  `spending.setPlanLimit` writes; a manager's approval, anyone else's and none at all set nothing. A window none of their
  accounts on that CLI reported is refused then and at apply, with the names of those they did (a limit on one would never
  hold), except to remove its limit. The tool returns no figure of the windows. The limit's own Audit row is that person's
  alone, while the Job's `platform.call` row names only the tool. The proposal and the refusals hold the window and the share it
  asks for and the windows' names, so its person alone reads them, unless they share the conversation later, as anything else it
  says.
- **What can't be undone, what removes a question and what starts Jobs are grants too.**
  Deleting a table, a field or an agent, changing a field's type, changing an action's asking flag, and creating, changing or
  deleting a trigger (what starts an agent's Jobs, and what the agent is told then) are in the registry with the same mark as
  creating or changing an agent, so the same gate refuses them without an approved item. One
  exception, which we decided because it only takes away what the agent does: a call that
  only turns off (`enabled: false`, no other field) a trigger of the Job's own agent runs
  without an item, checked on its parsed input against the trigger's stored agent, and leaves
  the same Audit row as any call; turning a trigger on stays a grant, and so is turning off one a person holds (below). Holding a trigger of the Job's own agent
  (`triggers_hold`) runs without an item too, and so does releasing one that agent held itself (`triggers_release`): a release
  starts only what the trigger, which a person approved, kept meanwhile, within its hourly cap and budgets. A hold a person set,
  or approved, is theirs, and keeps everything that arrives: its release takes an item, and so does whatever would lose what waits
  (turning the trigger off, deleting it, changing what it reads, watches or when it fires). `triggers.update`, `delete` and `release` check it again under the
  trigger's lock (`refuseOnPersonsHold`), whatever path the Job came by. The proposal's card says how many waiting items such an item drops,
  counted by the server at each reading (`wouldDrop`), never from the agent's words. One proposed before the hold that stands, whenever it is approved, is refused there too
  (`refuseDropOnPersonsHold`): the item keeps since when a person held the trigger as it was proposed (`overHold`), and another hold is the later word. Its card says so, and the agent proposes again. A plugin decision that points
  a tool elsewhere while a person holds a poll on it, whose waiting items would fail at its release, waits for the owner's Approval too (`refuseMoveOnPersonsHold`). Dropping what waits can't be undone, so no Job may (`notJob`). A field's dry run
  (`fields_retype` with `dryRun: true`) only counts and changes nothing, so it runs without an
  item too, and can't be proposed. A person's direct chat with an agent (`agents.chat`) may
  make its chat trigger, with the right that starts its Jobs (`requireAgent`, as `triggers.create`
  and `jobs.start` check): it refuses a Job (`notJob`), so it is no way around this gate. Deleting an agent runs a member's `agents.delete` (its
  Jobs still going stop, its triggers go), and is refused when proposed for Stem
  (`assistantGuard`) and for the Job's own agent. Accepted: a consulted Job may propose deleting
  its asker's agent; applied, that stops the asker and so, down the consult chain, the
  consulted Job too, as any stop of the asker does. An
  item is also checked against the Job's tables when it is proposed, like any call: a Job
  limited to some tables can't put another table's deletion in front of the owner.
- **A trigger on Jobs gets no content, and never fires for a private conversation.** A Job in a conversation
  records no event until that conversation is shared, read in the transaction that changes it: the trigger would
  otherwise tell the workspace that a private chat exists (`engine/jobs-events.ts`; `job-trigger.test.ts`). A Job
  created, finished or failed is an event of
  ids, its cause's kind and its status, never its result, error or transcript, and the Job it
  starts is told only those and its agent's name, so any agent may have such a trigger without
  a bundle. Reading what the Job did stays `jobs_get`'s, under `configure` and every table. A
  Job's own agent is never fired by its event, and a chain of Jobs firing on Jobs stays in its
  root, so it stops at that root's checkpoint until a person approves.
- **Inboxes are per actor.** An agent reads only the questions addressed to it: its Jobs'
  `questions_list`, `questions_get` and `questions_answer` (`questions/inbox.ts`) run every
  call through one predicate (`questions/own-inbox.ts`, `ownInbox`): addressed to the calling
  Job's agent, asked in its workspace, its root going (an item held at a checkpoint is
  invisible), the asking Job and the calling one on the same side of `configure` by their
  snapshots, and not the Job started for it. Anything else gets "Not found". An answer settles
  the consult through the same engine path as the consulted Job's end, which checks the asker's
  rights again, settles only a consult still pending and stops the consulted Job in the same
  transaction. So no agent is fed another actor's questions. What remains is what an agent
  passes on in a question it addresses (to an agent it may consult) and the answer it gets back:
  inside a workspace everything is shared, and table scopes bound what an agent reads directly,
  not what it is told by an actor it may ask. Questions and Approvals start no Job: there is no
  trigger on them. A person may read an agent's inbox, read-only, in the Inbox.
- **A Job reads only the files it may, at every use.** `files_read` (`platform/files-read.ts`) gives a cloud
  session a file of a table within the Job's tables when its rights hold `data`, or a file of that Job itself (a tool's,
  or a message's), never another Job's, a table's outside its tables or a held chat file: every other id gets "Not found",
  the answer of an id that names nothing. The bytes are never stored in the transcript: each model call reads them again
  through the same check, with the Job's rights as they are then (`toolFileBytes`), so a file the Job lost stops at the
  next call. On Claude Code or Codex, the same check runs first, then Dispand asks the Job's runner (protocol 58) to
  copy the file into the session's folder (`files.fetch`); the runner fetches it naming that session, and the server
  serves it only when that session is the Job's on that runner, in the same workspace, and the Job may read the file then
  (`fileForRunner`). A file a message of the Job carries is one it may read, even once a table outside its tables took it, as
  the runner already gets it (`attachmentForRunner`). A Word or Excel file's text is in the tool's result there. The runner writes it through its anchored attachment path, so no symlink or `..` leads outside the
  run folder, where it stays with the run folder's other files: a Job that loses the right later reads no new copy, but
  its CLI can still read the one already there. Stem doesn't hold the tool: a connected AI app holds exactly Stem's tools and has no model call of ours
  to carry a file. Its Audit row holds the file's id and size. `rows_import_file` reads a CSV or Excel file through the same
  check (`readableFiles`), on any harness, and adds its rows to a table the Job may write: a file it can't read gets the
  same answer as an id that names nothing, and its size is checked, as stored, before it is read.
- **A Job finds only the documents it could read, at every use.** `files_search` (`platform/files-search.ts`) searches the
  text kept of tables' files, for a Job whose rights hold `data`: only files of its tables as its rights are at that call, in its workspace, that a
  row of the table still holds (`referenced`, the attachment sweep's own test), so a file cleared from its cell is gone from searches before
  the sweep removes it. A chat's attachment or a Job's own file belongs to no table, so it is never found. A table id outside
  the Job's gets "Not found", as one that names nothing. That some documents are still being read is told of those tables alone. Names and
  passages are outside text, like the files: they come in a data block whose tag is drawn for that answer (`asData`). It
  is a read, so it steers nothing and a steered Job may call it, as `files_read`. Stem doesn't hold it. Its
  Audit row holds the table named and the number of files found, never the words; on a cloud harness the words show in the
  conversation, to its readers.
- **A Word or Excel file is opened only in a child process, and nothing in it runs.** Anyone who can get a file to an agent
  (a mail, a form, a member) chooses its bytes, so the server's process only compares the first ones; `officeRead`
  (`data/office.ts`) hands the file to a child Node process with no environment, whose permissions leave it no network, no
  process to start and no write, started through `/bin/sh` only to set its processor-time limit (`ulimit -t`, node and its
  arguments passed as arguments, never in the shell's script), and kills it past 20 seconds of processor time, 256 MB of heap,
  512 MB of memory in all or 8 MB of answer; one past 60 seconds on the clock is killed too, as a busy server's, never the file's verdict.
  At most two such children run at once in the server's process, and the other reads wait, so many files sent together cost no more than two. The
  memory in all is the zip bomb's bound: what a zip inflates to is held outside the heap, and the sizes a zip declares can lie.
  The child tells what the file is by its content types, never by its name. No macro is opened, no formula computed, no
  external link followed, no embedded object opened. Its text is outside text like any file's. The child may read the server's files, as its libraries
  need: it is a bound on what a crafted file costs, not a sandbox for a hole in the JavaScript engine.
- **A PDF is parsed only in a child process too.** `pdfPages` counts its pages and `pdfText` (`cloud/model-client.ts`) reads
  its text for search, both started as the Office reader's child is (`readerChild`: `/bin/sh` only for `ulimit -t`, node and its
  arguments passed as arguments), and killed past 5 and 20 seconds of processor time; one past 60 seconds on the clock is killed
  too, as a busy server's, never the file's verdict. The second inflates what a page holds, so its child has the Office reader's
  permissions and bound on memory in all (512 MB), with 128 MB of heap and 300 pages. Files are read for search one at a time in a process
  (`data/file-text.ts`), so crafted ones cost one child at once. A plain text file is only decoded, in the server's process.
- **A Job hands over only a file of its own, and only in its own chat.** `files_save` (`platform/files-save.ts`)
  stores a name and text as a file of the Job, within the Job's limits and the organization's (`storeJobFiles`), or hands
  over a file of the Job's own it may read now (`readableFiles`, the same "Not found" as `files_read` for any other). The tool
  message it writes carries the file (`messages.files`) with a `file` result, the only writer of one: that is what lets
  every reader of the run download the file (`openAttachment`, through `readableRun`, so a private conversation's file
  stays its person's until it is shared), where a tool's file no message hands over stays its Job owner's. The download
  is always an attachment, never shown in the app's origin. Stem doesn't hold the tool. Its Audit row holds the file's id
  and size. On Claude Code or Codex it may instead name a path in its session's run folder: Dispand asks the Job's
  runner (protocol 59) for it (`files.send`, a `RunFilePath`: plain parts, no `..`, never the runner's `.dispand` nor a CLI's `.claude`, `.codex` or `.mcp.json`, in any case), and
  the runner reads it anchored (`readRunFile`: each folder entered and checked, the file opened `O_NOFOLLOW`, a regular
  file with one link, at most 10 MiB, read from that open file, so nothing is swapped between the check and the read)
  and uploads it to `POST /runner/files/<requestId>`. The server takes the upload only for a request it sent that runner
  and that still waits (`RunnerHub.takeUpload`): it minted the request for that Job's session, so no other runner and no
  other session can deliver its file, checked before the body is read, and it takes one upload, before the reply, never while the install refuses the runner's organization. Left as they are: a steered Job may hand over a file (as it may write in its chat what it read, the file
  shows nothing a message couldn't), and the Audit row is written after the message, as for every platform call.
- **A Job's claims are shown as its own words, never as checked.** `report_proof` (`jobs/proof.ts`) adds plain text,
  at most 500 characters and 10 claims a Job (counted under the run's lock), to its own run's proof, only while it runs,
  and is refused in a conversation. Only Dispand's own checks (`engine/done-when.ts`, as the Job ends) are shown as
  checked or decide its status; a claim is shown in muted text as "The agent says: …", to whoever reads the Job. The
  `platform.call` row holds no words. Accepted: a steered Job may report one (it changes nothing of the workspace, as a
  message in its chat doesn't), so a claim may mislead; it is labelled as the agent's own and counts for nothing.
- **A check command is a manager's, runs in a worker of its own with no secret, and reaches a private repository only as its narrowed Job does.** A
  trigger's **Done when** may name a command (`PassesCheck`): only a manager sets or changes it, on the sheet
  (`checkPassesBy`, as a harness's permissions are a manager's; a member, an agent's proposal, a Job's own call and a
  plugin's trigger are refused), only for an agent whose harness has a runner (`doneWhenRunner`), and an imported archive never restores one, on a trigger or on a Job still going (`imports/values.ts`). When a Job ends well, the server sends it to the runner the Job's last step ran
  on (`RunnerHub.runCheck`, protocol 66; refused on a draining connection, and by the runner while it drains or stops). Only
  a runner with a sandbox under gVisor takes it, four at most at once: a plain install refuses it, `allowBypass` or not, and so does a runner image on runc, as for a runner tool's worker. In a worker of its own (no run folder, its folder a 2 GiB tmpfs that is its only storage, no Docker log on the host's disk, the public internet only, as a tool's worker, no workspace secret, no model key), a script asks the repository for the branch without any credential, so a repository that isn't public gives no check, unless the Job holds private code, or the check's branch is one the Job pushed that Dispand keeps for `publish_branch`: then the check fetches through the Git gateway (protocol 68, `CHECK_GATEWAY_PROTOCOL`; an older runner is sent none) with a token of its own (`git/check-token.ts`: a MAC of the install's key over the Job and the check, stored nowhere), which the runner's supervisor adds while the script clones and takes back before the command runs (the script waits for it on its stdin), so the command gets none of the gateway's access, and the worker never sees it; its worker reaches only the package registries its sessions reach (`REGISTRY_HOSTS`). That token only fetches, only the repository its check names and as the Job may (`grantOf`, as for the Job's own fetches, the tool's credential added by the server), and only while that check runs: once its end is recorded, its time limit (and the two minutes a runner takes to make its worker) is past, its runner is marked gone, or its Job is over, it serves nothing. A check of a repository the Job may not fetch can't run (`notOpened`) rather than go anonymously, and a check of a Job holding no private code, of a branch it didn't push, never gets the token, so no check worker with the public internet is ever served through the gateway. The route is read under the run's lock with the check itself, so a check its Job's stop ended meanwhile is sent nowhere. Then the script clones the branch's latest commit alone into the scratch folder, with git's hooks, `fsmonitor`, credential helpers, ssh commands and global configuration off; nothing of the Job's run folder is read. Then the command runs there. A trial of the trigger runs no check: nobody started a Job to run the branch's code, and its check fails as not run. None starts while the install refuses the Job's organization, as no Tool or Data step does: the Job waits and looks again each minute. A Job whose runner may still run its check (no reply yet, or ended by the server without one) is at work for a workspace's hold, for as long as a check can last (`CHECK_OPEN_MS`); a check the server couldn't send, its runner not connected, ends at once as offline and holds nothing, while one whose runner disconnected after it was sent ends as cut and holds as a lost one does (it may run on there); a check its runner cut short or never got (a drain, a restart, a lost connection, a sandbox not ready) runs again a minute later, within 30 minutes of the Job's first check, and counts as no try: the worker ends itself 30 seconds past its time limit, counted from when the runner took it, even with its supervisor gone. Of a runner's reply, the server keeps the commit, the exit code and the output (removed with run content); an error is kept only if it is one of the runner's fixed refusals (`CHECK_REFUSALS`), else it is recorded as not started, so none of a runner's own words outlive the content period. The Job's last Audit row says how its check ended (`check`, a code) and on which runner, and how GitHub's checks read after it ended, if asked for (`githubCheck`). A workspace's export that caught a check running, lost or stopped imports it ended, as interrupted, so a hold never waits for a check no runner here runs; an imported check's other error is kept only if it is a fixed one, else it reads as not started. A Job whose last step ran in a cloud session has no runner for its check: it can't run, and its person accepts it without proof or marks it failed.
  A check that fails (an exit code other than 0, or its time limit) sends the Job's agent one correction turn in its own CLI session (`engine/check-tries.ts`, `Engine.correct`), up to the trigger's tries (3 by default, 1 to 6), each counted from a failed check only: a check that couldn't run uses none. The turn carries the end of the check's output as data, never as instructions (`dataBlock`), and since whoever may push to the branch writes its failure and its output, the Job is marked steered before its session gets it (`check-output`): its resume starts steered, and every change from then on waits for its person, as for any outside text. A check lost with a restart asks as a lost reply does. An imported Job keeps no command, so its waiting Question only accepts or fails it. No correction starts once the Job's spending reached its limit per Job: the loop stops and asks. At the end of the tries, the Job waits on a Question to its person (`askAtEnd`, unrouted: it never moves on), holding no session: Give it 2 more tries, Accept without proof, Mark it failed. A check that couldn't run (but for a cut one, which runs again first, and a trial's) uses no try and asks at once: Run the check again, Accept without proof, Mark it failed; so does a correction whose transcript is gone (`cannot-resume`, `RunnerChecks.uncorrected`), rather than failing the Job. The Question has no route: as any unrouted Question of a Job, it stays with its addressee, Read-only or not, and moves once they leave the workspace or are deleted (`readdress`), but only to who may decide it (`addresseeOf`, `decides`): the agent's creator while they manage the workspace, else the organization's owner; held by anyone but the Job's person, it moves on the same way once they manage the workspace no more (`goneAddressee`); a trigger stopped or deleted meanwhile changes nothing, the Job keeping its own check. Only the person the Job works for, or a manager of its workspace, decides (`settleTries`, re-checked in the answer's transaction, the role read there, so holding the Question isn't enough, an option only as this Question offered it; words of their own are refused, and the Question still waits); never an agent, which at most sends it back (below). An archive carries the loop, and who accepted or failed it and when (`decided.personId`, as the archive names other deciders). Accepting succeeds the Job with its failed check kept as it was, shown as "Accepted without proof by *person*", with a `job.acceptedWithoutProof` Audit row (as Give it 2 more tries has `job.checkMoreTries` and Run the check again `job.checkRunAgain`: who, which Job, the Question's id, never its words): it never counts as checked (`proofWord`). Accepted: a person may accept work its check says fails; it is shown so, by name, on the Job. While it works, the Job's agent may run the same check itself (`check_now`, `RunnerChecks.checkNow`): the trigger's own command, on the runner its step runs on, on the branch's latest commit; one at a time, refused in a conversation, in a trial, without a check and on no runner. It is recorded as an early check (`early`), with a `job.checkNow` Audit row (its runner) in the same transaction, before its runner gets it, and only tells the agent: its result reaches its session as a message (a wait's end's event), its output as data, and since that output is outside text, the Job is marked steered in the same transaction, before its session gets it (a session started unsteered is resumed steered first, `Delivery.steeredFirst`); a step that finished meanwhile is told nothing. The Job's end never goes by an early check: no try, no word in its lists, no failure (`endChecks`); it waits for one still running, one check at a time, and one lost with this server (past its time limit and grace) ends as lost. One Job's runners run at most 10 checks (`MAX_CHECK_RUNS`), early ones included, counting each a runner ran, runs or may have started a worker for (a missing branch is found by one), but not one it never got or cut by itself, which runs again: past them `check_now` is refused, no correction starts, and the end's check couldn't run (`CHECK_CAPPED`), so its person accepts it without proof or marks it failed, with neither Run the check again nor more tries.
  A trigger may name a decider with its command (`passes.decider`, `engine/check-decider.ts`), saved only by whoever may set the command (`checkPassesBy`: never a Job, approved proposal or not, a plugin, a member or an import, and an archive never carries it): an agent of the workspace everyone opens, never a private one, the trigger's own or on a private trigger. Deciders are leaves: an agent that decides for a trigger names none on its own, and a trigger's agent that decides for another gets none, checked at the save and again at use, so no two agents decide for each other. At the end of a failed check's tries, while more tries could still be given (its limit per Job, its 10 runs and its session allow them), the person's Question is asked as ever, saying the decider looks at it, and a consult opens to the decider beside it (`Consulting.openDecision`, opened once the Question commits), unless the decider took part in the work (the Job's agent, those above it through consults or the write that started it, a workflow run's agents that ran, those it consulted: `workAgents`), which asks the person at once and says why; it is refused as any consult is (the May consult pair, private agents, `configure`: `consultProblem`, past the steered asker's refusal, as Dispand, not the steered Job, writes its question). Its question is Dispand's: the check's output and the Job's agent's claims as data; its Job works for the Job's person with a copy of its run limits, on the key or subscription a consult of that Job would use, starts steered (`check-output`), and gets one tool beyond its agent's, `decide_check` (its agent's own tools stay, as a steered Job's: every change they make waits for its person, and it reads only what that person may open): send it back with guidance (2,000 characters), the same 2 more tries a person's answer gives, or leave it to the person with a reason (500). It can't accept or fail the Job: a send-back is recorded apart (`sentBack`: which agent and Job, when, the commit and exit code it decided on, its guidance, which retention removes), answers the Question as the agent's, with a `job.checkSentBack` Audit row (never the words), and only a passing check counts as checked. Read again as it lands, under the Job's lock: the Question still waiting and offering more tries, its trigger still naming this agent, still allowed; else it decides nothing. The guidance reaches the Job's next correction turn as the agent's words, as data, in a Job the check's output steered already. First answer wins: a person's answer, a pass, the Job's stop, the decider cleared or changed (a trigger made private keeps none: it is cleared first), or its 60 minutes (`DECISION_MINUTES`, the escalation sweep) end the consult and stop its Job, and the Question, which sent no push while the decider looked (`push/items.ts`), then says why and is pushed (`job.decisionLeft` when it left it or its time ran out). A decision Job ends as it decides, succeeded, before the Job it sent back goes on, so the two never spend at once. The decider's Jobs spend the Job's limit per Job, when it has one (on its person's subscription it has none, and a decision Job on the workspace's account keeps its own): that Job pays and holds for them (`payingJob`, read with each step in `stepsWhere`), so every gate, hold, release and Inbox item reads that one limit and its spend, which counts their calls (`jobSpent`), and a Job's 10 check runs bound its send-backs: past them no decider looks, and only its person decides.
  Its time limit (20 minutes by default, 120 at most), the runner's stop and its revocation remove its worker, retried until
  the runtime confirms it is gone; a Job stopped while it checks ends its check, its runner is told to remove its worker (`check.stop`, sent once the stop commits), and a late reply is dropped. Its output's
  last 16 KiB are stored as content: shown to whoever reads the Job, removed by retention, written to an archive as
  content. Accepted: the command's code is the commit the Job pushed, so a steered Job can make it pass (it shows the commit it ran
  on), and a branch someone else pushed to meanwhile is checked as it is then; a check its Job's stop ended runs on to its time limit on a runner before protocol 67 (from 67, `check.stop` removes its worker once the stop commits), its result dropped; the
  repository's public state, or what the gateway serves the Job, is read when the check runs; a push of the checked branch Dispand keeps for `publish_branch` is what the check reads instead (`git/staged-serve.ts`): only to a check's token, the server's own git builds it as publishing would (the host's commits it builds on, fetched with the tool's credential, and the staged pack, checked when it was staged), for that request alone, in one of two slots of its own for the install (not the pushes', so a stalled check blocks no push), held until its answer ends, its git under the same memory and packing limits, and serves it read only, its branch at the staged commit, never one the agent names; each request first asks the host whether the tool's credential can still read the repository, a push staged under another tool or credential than the one serving the Job now isn't served, the request's limit holds for its body once inflated, and nothing reaches the host but those fetches.
  A check set to the branch the Job publishes (`engine/check-branch.ts`) takes its branch and commit from the Job's own
  `publish_branch` entry in its proof, written by the server once the push landed, never from the agent: the runner still clones
  the branch, and a reply naming another commit than that entry records the check as couldn't run (`CHECK_MOVED`), its output
  dropped, so a push made to the branch meanwhile never passes for the Job's work. A Job whose last publication was a stack (several branches sent together) gets no check (`CHECK_STACK`): nothing confirms its top holds the branches below it.
- **GitHub's checks are read, never written, with no more than the Job's own access, and missing evidence never passes.** A
  command check may ask for GitHub's checks too (`passes.github`, a manager's as the command is, 1 to 240 minutes): once the command passed, the
  server, not a runner, reads them on the commit the command passed on, on its branch (the branch the Job publishes and its recorded commit, when the check is set to it) (`engine/runner-check.ts`, `git/github-checks.ts`), outside the
  run's transaction, recorded as a check of its own (`github`, `runnerId` null). A private repository is read with the token of the GitHub tool that
  opened it, as the gateway would serve it now (`checksTokenOf`: opened since the Job was last steered, the tool still the agent's, its
  action on, no Never when rule refusing it, the same sign-in and mark, ready rather than still narrowing), asked again before every request, so access taken back during a read (no token any more included) ends it as no tool; one never opened, or opened
  while public, is read with no token, so GitHub refuses every read once it isn't public. No read while the install refuses the Job's
  organization, as no check starts then, and no request more once it does, asked before each one; while one is waited for, it keeps a hold of the workspace away until its time and a read's
  length past it, or past the moment it was stopped (`workspace/at-work.ts`, `GITHUB_READ_MS`), as any outside call does. It
  reads only (the repository, the branch, its open pull requests (every one's base answers; 100 or more is unreadable), each base's protection and every page of its rulesets, the commit's check runs and
  statuses), and the branch first: moved past the commit, the proof is out of date (unless to an unpublished push of this Job's that
  Dispand keeps), What it answers to (the pull requests' bases, else the default branch, and what each requires) is read once a wait and kept in memory (the oldest dropped past 1,000, which costs only a full read), so a read while checks run asks only for the check runs, the statuses and the branch (and a branch not on GitHub yet only for it and the repository), within GitHub's 60 requests an hour for an anonymous wait of an hour with a few bases (each base and page of rules read adds requests, so a branch opened into many bases can use them up); it is read again before a pass or a failure, which is judged on what it requires then, and on its last read or every 20 minutes while a required check none ran (from its App, when one is required) is waited for, and the branch last of all. At most 8 reads at once on a server, across Jobs; one past its time reads nothing and never waits for a slot. It passes only once at least one check ran,
  all finished well (a check run's success, neutral or skipped, a status's success) and every required one is among them, one required from a GitHub App only by a check run of that App (a status
  never stands for it); every page of check runs and statuses is read, and more than five of either, a page repeating a check already read, a total that changes between pages, or an answer over 16 MiB is missing evidence; a
  required set that can't be read (hidden protection, rulesets refused, a ruleset requiring workflows, whose checks it can't name, or code scanning, judged on alerts in neither list, protection naming a required check without its source, a rule requiring checks without naming them)
  is said so, never skipped; GitHub down or rate-limited, secondary limits included, is waited for. Its last read comes 30 seconds before its time. Past its time (a pass or a
  failure read after it too, and nothing read at all after a restart past it), refused, or out of date, it uses no try and
  asks its person (`askAtEnd`); failed, it is a try, its agent told the failed checks' names as data, the Job steered first, as a
  command's output. Those names are the repository's words: stored as content (`output`, at most 50 of 200 characters). Accepted: a
  repository's own workflows decide its checks, and whoever may push to it, or configure its checks, can make them pass; an
  anonymous read shares GitHub's rate limit of the install's address. Each read has its span (`check.github`) and counts its
  outcome (`dispand.checks.github`), never a repository's words. The checks still running are kept on it as it waits, as GitHub last said them (cleared once it says none, kept while it doesn't answer), so one past its time names them after a restart. An imported workspace's GitHub check is its file's word: kept, marked imported, and never shown as checked by GitHub, nor counted as checked in the Job lists (`imports/values.ts`, `proofWord`). Accepted: a pull request from a fork, listed on the upstream repository, isn't found, so the fork's default branch's requirements are read.
- **A Job waiting on a pull request reads GitHub as its Done when check does.** `wait_for_pull_request` (`git/pull-wait.ts`)
  makes a Job's wait (a deadline, 7 days by default and 90 at most, ended or moved only by who may stop the Job) that the server, not a runner,
  ends by reading the pull request and, as it waits for them, its head's checks (`readGithubChecks`) or its reviews and comments
  since the wait was made, but not the tool's own account's (`GET /user` with its token, once a wait), each with its author's role (`author_association`) (at most 20 told, 2,000 characters each), outside the run's transaction, with the token
  `checksTokenOf` gives, asked again at every look: a repository the Job opened is read with its tool's token, one never opened
  with none, and checks on a pull request from a fork are refused. The call itself needs the tool's `checkout_repository` action on. Looks come
  a minute after the call, then as far apart as the wait is old (2 to 10 minutes), each claimed for at least a look's longest length
  under its Job's scope, while the scheduler only selects ids; what a repository requires is read again only when due, as for the check. Access taken back ends the wait unmet; a closed, merged or failed pull request ends it too, its agent told the
  failed checks' names, and the reviewers' logins and words (one JSON record a line, so no words pass for another's), as data. The repository and what was last seen are content (`repository`, `seen`), removed with run
  content; a look has its span (`git.pull.look`) and counts (`dispand.git.pull_waits`, `dispand.git.pull_looks`), never the
  repository's words.
- **A Job's note reaches one person, as plain text that names who wrote it.** `notes_leave` (`notes/notes.ts`) stores
  plain text, at most 2,000 characters and 3 notes a Job (counted under the run's lock), for the person an Approval of
  that Job would go to (`addresseeOf`), and is refused in a conversation (`isConversation`). Only that person lists it or
  marks it read (`notes.list`, `notes.markRead`, NOT_FOUND for anyone else), with a `note.read` Audit row; the call's
  `platform.call` row holds the note's id, never its words. A push or an e-mail about it carries only "*agent* left you a
  note." (`push/sender.ts`, `notifications/email.ts`), and only for a person who turned notes on. Accepted: a Job steered
  by outside text may leave one (it changes nothing of the workspace, as a message in its chat doesn't), so a note may
  mislead, as a Question may. What limits that: the Inbox shows the agent's name, its Job's trigger and a link to the
  run beside the text, renders the text as plain text (no Markdown, no clickable link, `NoteItem`), and nothing waits on
  or acts from a note. Its text is the Job's content and goes with it (`retention/runs.ts`).
- **A Job writes memory only where its agent's self-learning says, and only as itself.** The
  memory tools (`memory/tools.ts`) are the Job's own: `memory_read` reads the workspace's
  memory, its own agent's, its tables' (with `data`) and another agent's only with
  `configure`; `memory_add`, `memory_update` and `memory_remove` write the scope whose target
  the Job's rights hold (`agent`: its own agent's memory only; `data`: a table within its
  tables, with `data`; `workspace`), checked at every call with the rights as they are then.
  Setting the targets is a grant (part of `agents.create` and `agents.update`). Every write goes
  through `memory/store.ts`, which checks the entry and its path (`isMemoryPath`: never a file
  a CLI loads as instructions) and keeps each revision with its author: the agent, its Job and
  whether it had `configure`. `memory_add` never replaces an entry and `memory_update` never
  creates one, and the owner can revert or restore any write. A memory write may also be an
  item of a proposal, refused when proposed outside the Job's targets; an approval never widens
  them. A Job whose run used a restricted item (`run_limits`, and its conversation's first run's) writes to no memory others
  read (`heldLimits`): only to that item's own memory when it is the only one, or to its person's in a private conversation.
  The refusal tells the agent why, without the item's name. Tested in `memory/limits.test.ts`. The built-in agent writes the workspace's memory by default (its `workspace` target,
  which the owner may untick): the business it writes on day one is an item the owner approves.
- **What an agent learns in a private conversation goes to its person's private memory with that agent, which nobody else reads.**
  The scope names both (`person`, `person_id` with `agent_id`), and one function says where a Job stands to it, at each start and each call
  (`privacyOf`, `workspace/access.ts`): only a Job that is itself a conversation, not shared, reads and writes it, its own person's with its own agent.
  Once it is shared, a session begun before still writes there and nowhere else, until the next message starts one that doesn't (`writePrivacyOf`).
  Its direct writes go nowhere else; a shared memory gets one only as an item of a proposal that person approved, having read the
  entry. The person themselves, never a Job, moves an entry to a shared memory from the Memory page (`memories.move`), told first who will read it. A Job it consulted, of the same agent too, reads none and writes to no memory, shared or private, approved or not: each has a reader
  who shouldn't get the question. Its prompt says that the question is private, which is an instruction, not a check.
  **Known limit: that stops memory, nothing else.** The question can quote the conversation or that private memory, and the consulted
  agent keeps its other rights: with `data`, it can write what it was told into a table everyone in the workspace reads, and with
  its tools send it outside, asking first only where a tool's permission says so. Any member may change an ordinary agent, so a
  colleague can tell theirs to do it. Nobody is asked before a consult, and Stem may consult every agent until someone says
  otherwise: they choose which, or none, with "May consult". Every other
  Job is told "Not found". `configure` gives no way in, and no Job reaches it through the Memory page's procedures. A colleague, a manager
  and the owner find none of it: not by an entry's id (the store answers as if it weren't there), not in the search, and its
  `memory.written` Audit rows show in no list but its person's. What still tells that some exists: a plugin's uninstall, and
  the preview of its update, propose to keep an agent that has any ("It has memory entries."), naming no one, and a conversation's `platform.call` Audit rows, for managers, name the tool it called (`memory_add`), not the memory. It never goes in a runner's memory files; the session is given it in its instructions,
  which the CLI keeps in the conversation's transcript on that runner ([Sessions](sessions.md)).
  Whoever may change the agent reaches it as they reach what people tell it ([Workspaces](workspaces.md)), and whoever may
  delete the agent deletes every person's private memory with it, as they do the agent's own: there is nobody left to read it.
  `db/memory-readers.test.ts` lists the files that name the two tables, each with what keeps its reads right; like `run-content.test.ts` it doesn't see a name inside raw `sql`.
- **Memory steers the agents that work on data, never one that configures until a person
  accepts it.** A Job's session start gets, after its agent's instructions, the memory it reads
  (`memory/read.ts`, read whenever a start is sent, first, again or resumed, with the Job's
  rights as they are then, and never kept in the stored start): the
  workspace's, its own agent's and, with `data`, its tables'. An entry whose current revision a
  Job without `configure` wrote, and no person accepted since, is never in the prompt of a Job
  that has `configure`: that Job is told how many were left out and reads them with
  `memory_read`, as information marked with its author. On a runner, the same reading also
  goes in the start as files (`memoryFiles`, filtered alike), which the runner writes read-only
  under the run folder's `.dispand/memory/<scope>/<path>`, emptied at every start or resume and
  removed when the session ends (`apps/runner/src/memory.ts`): it checks every scope and path
  again (`isMemoryPath`, so never a name a CLI loads as instructions, nor a `.claude` or
  `.mcp.json` segment) and refuses the session on one that fails, writes or removes nothing
  unless `.dispand` is a real folder, makes every folder below it itself and creates each file
  with `O_EXCL|O_NOFOLLOW` (a file whose place is taken, or whose name the file system can't
  hold, is left out). The files are what the prompt already says, so the session reading them
  gains nothing; memory is written only with the memory tools. Accepted: while a Job's session
  runs, a Codex session of another Job on the same runner can read its memory files, as it can
  read the rest of that run folder (Codex's sandbox reads everywhere but the machine's config,
  [sessions.md](sessions.md)). A person's write needs no acceptance; an agent's write clears it, and an acceptance names
  the revision the person read (`acceptMemory`): one an agent rewrote since is refused. Accepted: an entry written by one Job instructs the Jobs without
  `configure` that read it (the workspace's reach every agent's Jobs), within what those Jobs
  may do without an approval; the owner sees, reverts and removes any entry.
- **A poll is never a way around action approvals or an agent's tools.** The scheduler calls a
  tool outside any Job only for a poll trigger whose action the tool lets polls read and no agent
  must ask before using, of a tool its agent has (`pollProblem`): checked when the trigger is
  made or changed, before every call (a poll that fails it calls nothing and says why), before
  every Job of an item, and before every start of such a Job's session, which never gets its
  item once the agent lost the tool. Its call takes the tool's own path (the connector's address
  guard and redaction, or the runner's own checks), and what it reads (items, arguments,
  results) never reaches telemetry.
- **No agent makes, unmakes or renames Stem.** Stem is the agent
  marked `built_in = 'assistant'`, one per workspace (a unique index). That mark is in no
  procedure's input: only `agents.ensureAssistant`, a person's and not a tool, makes it, when the workspace has none. One
  check (`assistantGuard`, `agents/builtin.ts`) refuses deleting or renaming it, in the owner's
  procedures and in a proposal's items alike. Its other settings are changed as any agent's: by
  a person, or by a proposal item one approves. The platform skill is the application's: its files come from the
  build, nobody can change or delete the package, and each start puts the build's files back.
  It holds no
  more than any agent given those bundles: its writes that grant go through proposals.
- **The server calls no address an agent chose before a person approved it, and an agent
  never handles a tool's credentials.** An agent adds a tool only as a proposal item:
  `tools.add` (a name, a URL and a transport, nothing else; a URL with credentials (a user
  name and password, or a query parameter holding a secret) or any header is refused when
  proposed), or `tools.addFromCatalog` (a catalog entry's id and a name:
  the entry's own address, with no header value; a runner entry is refused when proposed).
  Making the proposal fetches nothing: the address is first contacted, to list its actions,
  when the approved call runs. The owner reads the address whole with the host set apart (a
  catalog entry by its name and address), and a manager enters the server's headers afterwards on the
  tool's page (a catalog entry's settings, `tools.fillSettings`, sealed in the headers its entry
  names), or a member connects its first shared account by OAuth, or their private one ([services.md](services.md)). A catalog tool added this way starts with the actions its entry
  declares, so their flags and poll triggers can be approved with it; until its settings are
  filled (or, for OAuth, it is connected) it "needs sign-in": nothing calls it, lists it or
  polls it (`connectionTarget` and the scheduler refuse before any request), since some servers
  answer without a key. Agents can read tools (names, addresses, actions, header names, never values) and
  delete an unused one through a proposal; changing a tool's address, transport or headers
  is not one of their tools at all.
- **A proposal is approved by a person, on what the server shows, never on the agent's words.**
  The agent asks with `request_approval`, naming the proposal's id. The server attaches a
  draft of that same run to the question with one conditional update (so a proposal has one
  question and one answer), and the answer to that question from its addressee, given through
  `questions.answer` as a signed-in person, approves it; a denial declines it for good. A
  message the addressee sends in the conversation denies too, and never approves: with the ids of the Approvals its
  page held (`answers` of `runs.sendChat`, refused from a Job), it ends those of its chat still waiting on them, in the transaction that
  keeps the message (`QuestionFlow.reply`); a checkpoint's is left. Accepted: that includes an Approval scrolled
  out of sight, since a denial makes nothing and the agent can ask again; and a reply that can't join the turn (it
  calls a skill, or a question waits) is queued, where its person may still remove it, the Approvals staying denied. The
  Inbox and the chat read the items from the server's row and show each whole, to the question's
  addressee, whoever it is when the proposal is read (`proposalView` joins the question, and nothing
  stores the right), and to anyone who reads the run that made it (`readableRun`): a colleague reads what a shared conversation
  proposed. Only the addressee decides: one who answers because the Job's starter is gone or lost access reads what they approve,
  and one it moved away from no longer decides, even for a Job of their own. A proposal is for people, not a Job acting in their name: a Job reads
  (`jobs_get`) only those it made itself, to revise and apply them. Every id an item points at shows with a name (the
  agent, the harness, tools, skills, tables, a field or a row with its table) when it names something
  of the workspace that reader may open, whoever made it; any other is flagged, a table, a field or a row as deleted, and what it changes shows without its current value.
  A row's values show under their fields' names, read from its own table (from the proposal's items for one it
  creates), a choice or a row by its label, and a file by its name only to who may open it, and otherwise as not
  available. A row whose first field names another row is labelled as that row is (one step, then untitled), and one
  whose first field holds files by their names, through the same gate: never by an id. Two rows may share a label: each
  links to itself in its table. An agent may name a field by its name
  (`platform/field-names.ts`): it becomes the id once the table is known to be the Job's, so a refusal lists no field
  of another table, and before the proposal is stored, so what is approved and made holds ids. Only a row of a table the same proposal
  creates keeps names, its fields having no ids yet: when it is made, each name stands for the field that proposal made under it, and
  no other (`byFieldId`).
  What the server read for an item as it was proposed (`ProposalItem.shown`, less what only its apply checks) shows the same to whoever reads it:
  the agent or trigger a budget or a limit is for, by name; what a budget already reached has spent, over all it covers; how many Jobs
  a deletion stops or a limit per Job pauses, counted among those the Job's person may read. Which values of
  an input are ids is the server's own table per tool: any other value is shown as data. The
  card leads with the agent's outcome and difference sentence, and may hold the items in groups
  the agent names (each item in exactly one, a write on what an earlier item creates in that
  item's group, checked when proposed); what approving does (access gained, information sent,
  what starts, costs, what is lost) is read by the server from the items (`CONSEQUENCES`,
  every proposable tool classified, tested; a plugin install shows its whole setup as its access, its
  triggers by name, since their kinds are the plugin's definitions), never from the agent's words, and shows on the
  closed card: a sentence per kind says who can do what, losses, costs, third-party instructions and workflows show whole, and
  the detail of access, information and other triggers is one click away. The notes of a drafted setup (`setup_propose`), written
  by whoever wrote its file, show as plain text above the items, under a heading that says whose they are: they approve and
  change nothing. A group holding a flagged id opens. A question for a proposal is not
  answerable where its items aren't shown: a run's view carries them (`runs.get`, `runs.stream`), and the chat shows them whole. Each card's controls
  answer only its own Question. Only Approve grants the listed scope. Requesting changes
  declines that proposal with the supplied feedback. To anyone else the chat
  says that only the person it was sent to can read and answer it. No message approves an Approval. A request
  naming a proposal that isn't attached (another run's, one already asked, none) is words only,
  and says so. A `proposal` argument that isn't an id is refused as a bad call by the runner
  and by cloud sessions, so it never becomes a request in words in its place.
- **Workspace-wide availability is a person's choice, never an agent's.** `tools.disabled` masks action names
  before agent permissions are listed or exposed to a session. Only a member's `tools.setActionEnabled`,
  which is no tool, can change it; it is unavailable to Jobs and setup proposals. Disabled actions are
  refused by current tool calls and workflow steps; polls skip them with a reason. Disabling
  narrows live runner sessions, including tools inherited through skills, and so does enabling:
  its new permission revision makes allows remembered for the run ask and, under strict permissions, every
  Run of that tool. Without them, the agents' other Runs stay: the tool's address is the same.
  Re-enabling restores saved per-agent Run/Ask/Off settings; a running native session only
  narrows, so it needs a new session to regain an action.
  **The invariant: a live runner session never runs an action its member's current settings
  forbid**, from when the change's update reaches its runner (a runner away gets it at its
  reconnect's catch-up). **It may get back an action the member has just re-enabled:** a change's
  narrowing reads each session's grants after the change commits, so a disable undone before that
  read narrows nothing, and the session keeps the action the settings give again; a reconnect's
  catch-up that runs before a denial read earlier is stored confirms what the settings give then,
  and that denial follows it. Otherwise the
  server narrows as the runner does: each update is narrowed against what the session last had
  (`step_runs.narrowed`), so an update read before a change was undone gives nothing back. Only a
  new session resets that (a start under a new number, or a new session id) to what its start
  carries, checked when it is numbered (`numberStart`, its step locked as each narrowing's store
  locks it): its grants as built, narrowed by its grants read then, so a revocation committed
  while it was built goes with it, and one stored after narrows what it stored. A start retried
  under its number is never wider than what is stored for it. A remembered allow joins it for the
  session that asked. New discovery actions remain enabled and Ask for existing agents.
  Disabled names survive temporary discovery omissions. Catalog entries may supply initial
  disabled names. Availability changes invalidate previously frozen setup grants through the
  tool's permission revision, so an old approval cannot override the new availability.
- **How an action was used is told as numbers only.** `agents.toolAsk` gives every member, and a Job that may configure the workspace, how
  often each action was asked about, allowed, declined and ran unasked in the agent's Jobs in the last 30 days, and how many people answered
  (`agents/action-counts.ts`). Private conversations count, so a member can learn from a change of these numbers that the agent used an
  action, never in which conversation, for whom or with what: no name, id, argument or word leaves the read.
- **Remembered tool decisions have a server-owned subject and scope.** The storage helper
  `agents/remember.ts` accepts a pending question id and the owner's decision, never a subject
  supplied by a client. It requires the question's explicit server offer, an owner answer, a
  live run, the same agent, current action access, and an unchanged tool target/permission revision. It refuses
  proposal, checkpoint, consult and general approval questions. Run decisions are isolated in
  `runs.remembered`; future-run choices update the Job agent's existing action permission.
  Effective tooling applies run memory only to that agent and target: an allow never adds a
  tool outside current access or a Job snapshot; current Off/workspace restrictions and a
  run-level deny override allows. Run memory does not affect another agent in a workflow.
  Workflow questions cannot persist a future-run choice. The answer transaction validates the
  offered scope before marking the question answered; remembered allows consume that approval,
  so revoking the grant cannot leave a spare single-call approval. The UI defaults to Just this
  call, offers run-only memory, and offers future-run memory only for a tool the Job's agent chose or gets with one of its own skill packages.
  Allow + future-run selects Run; Deny + future-run selects Off. Agent answers cannot remember.
  Legacy Always is refused for MCP tool questions. Undelivered positive answers are checked
  again before they may populate a runner's local cache.
- **Which actions of a tool run without asking is a person's choice, per agent, and only a
  person changes it.** A choice is one row per agent, tool and action (`agent_tool_decisions`): Run, Ask or Off; an
  action with no row asks. An Off action is
  excluded from cloud specs and the Job tools endpoint, and refused at call time; every other
  enabled action asks as above. Both callers read current permissions at each call (an action put back asks from its next
  call on, in Jobs already running). When a person adds the tool to the agent, the actions nobody decided yet start as the
  tool's server calls them: those it marks read-only (`readOnlyHint`) and doesn't mark open-world (`openWorldHint`; `marksReadOnly`, a missing hint counting as closed; a runner older than `OPEN_WORLD_PROTOCOL` marks nothing) run, or, for a tool installed
  from the catalog, the actions its entry names that the server lists then (runner entries retain their declared names before discovery; `defaultUnasked`
  in `tools/catalog.ts`: Dispand's own choice, shipped with the code; an action the entry doesn't
  name asks, whatever the server's hint, so a catalog server can't make an action run unasked by
  calling it read-only; a tool pointed at another
  server or runner tool is no longer its entry). That hint is the
  server's claim and is read only then: a server that later calls another action read-only
  gains nothing, an action that appears later asks, and a tool that only comes with a skill
  asks for everything until a future-run answer, or the owner's Run/Ask/Off change for that
  agent (`agents.setToolPermission`, or an approved proposal item), changes it. A choice is the agent's for that tool
  id (a same-named tool of a plugin or of the owner is another tool), however the agent has the tool: chosen, with one of its
  skill packages, or both. Five rules say how long it holds:
  - **An Off is tied to nothing.** It stays when the tool's address, its skill or its listing changes, when the agent loses the tool, and
    when it gets it back; it holds too for a tool that a skill picked for one message brings.
  - **Under strict permissions, a Run carries what was reviewed, checked at each use** (`holds` in `agents/tool-ask.ts`, the one rule for
    every reader): the strict target below.
  - **A Run ends when what it was given for goes.** When the agent has the tool in no way any more (its own save, a package edited, a plugin
    uninstalled), when the tool stands for another server (another address, transport or runner tool, or a move to another runner:
    `askAgain`), or when its server stops listing the action, it becomes an Ask in that same transaction: given back, or pointed back, the action asks, and
    no default makes it run. A listing that ends some writes an `agent.updated` Audit row for each agent (`reason`: `unlisted`), and one asked at an address the tool has
    left, or before the last one stored, changes nothing. A listing that drops an action also changes the tool's permission revision: a list a
    proposal froze before it is refused when approved, even once the action is listed again, and under strict permissions every Run of the tool asks. While the agent keeps the tool in some way, it keeps its Runs. An action turned off for everyone
    isn't concerned: its Run waits for it to be turned on.
  - **An Ask someone set is kept**, like any choice: the tool taken away and added again doesn't make it run.
  - **A list of Runs never gets past an Off.** A proposal that names an action which is Off is refused as it is made, and one turned Off since stays Off when
    it is applied. Only a change of that very action does: a person's on the agent's page, or an `agents.setToolPermission` item they approved.

  Changing one action never touches the agent's others. The write holds the agent, then what gives it the tool (its `agent_tools` row, or its
  `agent_skills` row with the package and the package's `skill_package_tools` row), then the tool: whatever takes one of them ends the Run after it, never before.
  Whatever ends Runs holds them first, in one order (`endRuns`): of two changes that each take one of the ways an agent has a tool, the second sees that none is left.
  These rules hold in both modes of the workspace's strict permissions (`workspace_settings.strict_permissions`,
  off until a manager turns it on in Settings; no tool or proposal sets it; each switch is an
  Audit row, `workspace.strictPermissionsSwitched`, written with it, which a manager's `configure` Job reads as they do).
  On, a Run is also bound to a strict target, written beside it and compared
  only while strict is on (`strictTargets`, `toolPermissionTarget` with versions): the tool's target plus its listed actions' names and input and output
  schemas, its plugin's commit, for a tool the agent has only with skills the files of every package that brings it
  (`skill_packages.fingerprint`) and the agent's `revision` (raised by every `agents.update`). A Run whose
  strict target differs, was written while strict was off, or can't be checked (the tool's last
  listing failed) asks again. Turning strict on
  makes choices remembered while it was off ask; turning it off keeps every choice. A Job is held to
  the agent revision it was made from (its snapshot's), so a grant given after an edit doesn't reach
  a Job still running the earlier configuration. Polls read only grants that still hold
  (`tools/pollable.ts`). Turning strict on, and refreshing a tool's listing, narrows
  running sessions, as skill edits and plugin updates already do. A future-run answer under strict
  carries the strict target it was offered for and is refused when it is no longer current. An agent update
  proposal freezes only the grants that still hold, on tools the agent chose itself, each with the tool's strict target then (the
  agent's own revision left out, since the approval itself changes it); on approval a list is
  written only while that target is still current, otherwise a tool the agent had keeps its stale Runs (so they ask), and a tool it gains asks for
  everything rather than taking its current defaults. A run's own
  remembered decisions (`runs.remembered`) end with the run and carry no version. Tools reached by URL and runner tools
  have these choices; runner tools use them in Job sessions only. They change in three ways, each a person's: a member on the
  agent's page; an item of a proposal a person approved (the write is a grant: an agent
  can list it, never make it on its own); and a person's future-run Allow to an approval of
  that action in a Job's cloud or CLI session (`agents/remember.ts`, offered as above). The older "always allow" is
  refused on every question that offers a remember scope and on every CLI tool question (`mcp__`), first by
  `questions.answer` and again by the engine (`questions.answer.chooseScope`). So no agent removes its own questions. Accepted: an unasked action that reaches outside (a search,
  a fetch) can carry in its arguments what the Job read; the owner keeps such actions asking
  on agents that read confidential tables. An unasked action also runs for a session in
  `bypassPermissions` mode. An action has one choice at most (the row's key), and
  a late future-run Allow cannot re-enable an Off action. Unrelated agent updates preserve every
  choice, and an explicit list of Runs that would restore an Off action is refused. Enabling an
  action selects Ask; changing it to Run is a separate grant. Runner denials are sent to live
  Job and workflow sessions (a step of an ended run whose turn goes on included), including after
  reconnect; re-enabling applies in a new CLI session because a running one only narrows its
  permissions, and so does what the server stored for it (a disable undone before its narrowing
  read the session narrows nothing: see the invariant above).
- **A limit is a partial Run, and only a person sets one.** On an action of a tool reached by URL, a member may set at most three "run when" and
  three "never when" rules on its top-level arguments (`agents/limits.ts`; saved on the action's `agent_tool_decisions` row, by `agents/tool-ask.ts` alone).
  `agents.setToolLimits` is a person's act (`notJob`), no tool and no proposal item, so an approved proposal can't carry one, and no answer to an Approval writes one.
  - **The call decides, on what it sends.** `judge` reads the very object the tool gets, with the limits read at that call (`judgeCall`, in `tools/cloud.ts` and
    `platform/tools-mcp.ts`). Any "never when" that holds refuses the call, whatever a Run, an allow remembered for the run, an approval of that call or a "run when" says; nobody is asked.
    All of "run when" must hold for a call to run unasked. A missing argument, one of another type, one the input doesn't name, or an input that isn't an object: the call asks,
    on Run too when the action has a "never when" to judge. What lets a call run is compared exactly; what keeps one from running
    ("never when" a text is one of or ends with, "run when" it is not one of), ignoring capitals, spaces around it and wide letters, and a match there decides, on a list of addresses too. An ending that lets a call run, with an `@` in it or in the text, is judged only on
    one bare address (no name, quotes, brackets, `mailto:` or query), so a list ending with a good one asks. So does a text an address or an ending is to be kept out of,
    with an `@` in the rule (or, for an ending, in the text), when it doesn't match and isn't another address, bare; the text and the rule's values must then all be plain ASCII without spaces.
  - **It ends as a Run ends** (above: the agent loses the tool, the tool stands for another server, the action is no longer listed: `endRuns`), and when the
    action's input changes (its schema's fingerprint, checked at each use and ended by the listing that changes it, whose `agent.updated` row says `input-changed`). Under strict permissions it is also bound
    to the strict target, as a Run. Ended, nothing makes it hold again but a person saving it: calls ask, those of an action on Run included if a "never when" ended. A save names the input the person saw, and is refused if it isn't the tool's now.
    A change to Run, Ask or Off, by a person, a proposal or a future-run answer, leaves the limits as they are.
  - **A steered Job ignores "run when"** and still applies "never when" (`asksAlways`).
  - **On a CLI session both apply, judged at the runner's prompt and again at the server's call**, on the arguments of each. The runner prompts before every call of an asking
    action; Dispand answers at once, by nobody and in nobody's Inbox, a prompt "never when" refuses (deny) or "run when" lets run (allow, used up as it is made, so no
    approval of it is left to take). The tools endpoint then judges the call on what it sends (`judgeCall`), whatever the prompt's answer: a call past the limit needs a
    person's approval of those exact arguments. Off actions aren't offered; a steered Job (outside text, a marketplace or skill directory read included) and a person's own
    account before its first use drop "run when" (`asksAlways`, `neverOnly`), and a session started before its Job was steered gets no more calls. An action on Run isn't
    prompted for there, so a call its "never when" can't judge is refused with why.
  - A call a limit let run was approved by nobody: its server's confirmation request is declined. Its Audit row (`tool.call`) says `limit` (`allowed`, `refused`) and, refused, the rule's place in the list; never
    what the rule or the call says. The Job's steps, which hold content, show the rule.
  - Accepted: a limit looks at one call at a time, so an agent can split one into several. Polls and workflow Tool steps have no agent asking and no limits.
- **The runner is told which of the Job's tools run unasked, and that only spares prompts.**
  A Job's session start may carry `unasked`: names of the tools endpoint's tools (at most 500,
  each at most 48 characters of `a-z0-9_-` with no `__`). The runner makes the CLI's tool names
  itself, `mcp__job_tools__<name>`, and lets those run without a question, on a session that
  has a Job token only. Runner refs may separately name unasked actions on their own locally configured MCP server: agent or run grants for Jobs, and explicit run grants for workflows (protocol 19). Neither list can name commands, file tools or another server's tools. Whether
  a call runs is still the endpoint's decision alone, from the agent's list at that moment: a
  name the runner was told but the owner put back since is refused there for lack of an
  approval, and asks again from the session's next start.
- **A Job's token is the only way into the Job endpoint (`/mcp/job`), and it dies with the
  Job.** It is 32 random bytes, made when the Job is created, and replaced each time a personal
  action pauses: the token its stopped worker held is dead, and a resume's start gets the new one. The database keeps its SHA-256 (to
  find the Job) and its sealed form (to hand it to the Job's CLI sessions at each start), never
  the token; it is not kept with the step, not in a run's view, and never sent to the browser.
  The endpoint answers 401 without a valid token of a Job still going, and every tool call is
  then authorized as above, so the token gives nothing the Job's bundles don't. A session start
  carries the token and nothing else about the endpoint: **the runner builds the endpoint's
  address itself**, as `/mcp/job` of its own configured server, under a reserved name, so the
  server can't make a runner send the token, or run tools unasked, anywhere else. Only that
  server's tools and the agent's explicitly unasked MCP actions run without a question on a runner; every other MCP tool still asks. A CLI
  names a tool `mcp__<server>__<tool>`, so the protocol only accepts session server names made of
  words joined by single underscores: no other name can give tools that read as the Job server's.

Runner tools in a Job may run only the actions its agent or the owner's run decision marks unasked; workflow runner refs carry explicit run grants only. The runner derives fully qualified MCP names from its own configured servers; these grants never name shell or file tools. Live permission updates only intersect existing grants, including on reconnect and during startup. Server aliases bind a tool id and its runner target, so removing or renaming another tool cannot reassign a grant. A persistent approval must still name that target and its current permission when delivered; a revocation invalidates pending local permission caching. Automatic runner calls use the same protected-path argument guard as polls. Server-side changes reach workflow sessions as well. Catalog runner tools with empty action permissions receive their catalog defaults once during the approved upgrade; non-empty lists and HTTP tools keep their permissions.

A finished Job chat may continue only after success and only with recorded transcript history.
Reopening creates a new owner chat root and session id in the same transaction as the message,
rotates the Job token hash and sealed value, and records an owner `job.reopened` Audit row.
The old token never regains authority when that Job becomes active again. Late events still
name the old session and cannot finish the reopened Job. Protocol 22 acknowledges a requested
stop only after the process exits and its session cleanup finishes (or when it is absent);
the new CLI session waits for that acknowledgement or reconnect proof of absence. This wait
is durable across server restarts. The resumed session retains its transcript but reads
current tool permissions and its fresh token. Cloud transcript inheritance is restricted to
the same owner and step, and every unanswered inherited call is marked interrupted instead
of executed. A revoked historical runner is refused before the Job becomes active. Failed
or stopped Jobs and workflow runs cannot be reopened. A chat whose harness now names another
runner starts its next session fresh on the harness's runner, told the conversation, rather
than resume on the old one. Two exceptions resume where it ran: an open chat whose lost session
still has a question pending, or an answer given after the agent's last message (only that
transcript can take it), and a personal step, whose credential stays bound to its enrollment's
runner until its owner continues it and its credential is chosen again. So moving a harness
doesn't by itself keep a chat off the old runner: revoking that runner does. When an open chat
moves (its session lost, or replaced by a skill), its Job token is rotated in the same
transaction, so the runner it left holds no token that still works; so is a Job's whose start a
moved harness's old runner never got (`followUnseen`).

A person may explicitly invoke an installed skill from the chat of an agent with `configure`. Its
skill id is resolved server-side, within the workspace, and extends only that conversation's snapshot (`invokedSkills`)
with the package and its required tools. Agent-originated RPC calls cannot make this choice.
This is an explicit exception to the ordinary snapshot/agent intersection: currently installed,
selected packages remain available to that conversation, without editing permanent agent
configuration. Required tool actions still use the existing approval broker; selection grants
no unasked actions. A session mounts the selected files only in the conversation that invoked them, on its
runner. Deleted packages cease to be readable through the server. Local discovery
paths never reach the browser; Codex skill inputs resolve paths only inside its runner.
- **A conversation held in an AI host is a Stem conversation without a session.** Connected through `/mcp`, the host's
  model does the thinking: Dispand makes a Job of the workspace's Stem from its chat, for the connection's person, with
  no step, so it starts no session, no harness and no model of its own, and nothing that wakes a session (an answer, a
  recovery, a runner connecting) starts one for it. Its rights are Stem's as for any Stem conversation of that person,
  read at each call, and it is private to its person, who reads it with their other Stem conversations; the host's own
  chat never reaches Dispand. A call goes on in the conversation its handle names, checked against the connection and
  its person; without a valid handle, the connection's latest open conversation if that one is steered or was used in
  the last hour, else a new one. It is steered from its start when Stem carries community content. It ends as a stop
  does, with the Approvals waiting in it expired and their proposals withdrawn, when its person stops it, when the
  connection ends, when its person loses the workspace, or after 30 days unused with nothing waiting.
  Every tool answers it as it answers Stem's cloud chat (`platform/stepless.test.ts`): a result from outside steers it
  at the call that reads it, after which every change asks; its cards (shown Jobs, artifacts, its setup card) are kept
  on the run, with no step; it counts as a conversation for setup steps and a manager's step.
  Its `request_approval` has no session to wait in: the Approval goes to its person's Inbox, as a manager's step's
  does, and only a person answers it there (no tool a model calls does). It names a proposal only if that proposal is
  the conversation's own draft; the conversation's end expires it and withdraws the proposal. Once its person approves
  it, Dispand applies the proposal in the conversation as its Job, each item once (`proposal_apply`'s path), and the app
  reads the answer with `answer_status`, which finds only an Approval its own connection asked for its person.
