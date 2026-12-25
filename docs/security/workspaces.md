# People, to each other's workspaces and data

- **An organization's refusal tells an outsider nothing.** An install may refuse an organization
  (the organization gate, `docs/ARCHITECTURE.md`): it is checked only once the caller is admitted
  there, so a non-member still gets NOT_FOUND, never the organization's id or the refusal's link.
  Admitted, a Job's token gets the refusal for its tool listings and calls, and a runner's token
  for its chat file downloads. A webhook delivery the trigger would take (its URL known, the trigger on,
  its signature right) gets a bare 503: nothing is stored or audited, and the answer holds no word
  of the refusal; any other still gets 404.
- **What spans workspaces reads ids, kinds, statuses, times and hashes, never content.** Work
  under SYSTEM (`db/scope.ts`) finds which workspace or run something belongs to, by such columns
  only, and writes nothing; what else it needs is read in that workspace's or run's scope. A
  database adapter may enforce it with column grants for SYSTEM's login
  (`db/system-reads.test.ts` checks every column SYSTEM's work names, and replays what the listings,
  a scheduler tick, a recovery and the startup send under SYSTEM as a role granted only those
  columns). It reads no JSON column, whose keys can hold content: a key it needs is a column the
  database generates from that JSON (`step_runs.pending_kind`, `runs.cause_item_id`, `events.actor_run_id`).
- **A run reads its workspace's catalog, never its starter's**, with one exception: on a tool of private accounts, a person's own unshared conversation, and the Jobs of a trigger they opened that use of, act with their sign-in ([services.md](services.md)). A Job or a workflow run finds
  its agent, harness, runner, tools, skill packages, poll rules, remembered permissions, tables,
  rows, files, memory, consults, proposals and rights by its run's workspace, whoever in the
  workspace made them, and never reaches another workspace's, its starter's included (`engine/no-person-lookup.test.ts` lists every read of a
  run's person). A tool's headers and its shared account act for the workspace. A change that takes away a grant
  narrows the live sessions of every agent of the workspace.
- **Workspace membership management requires a signed-in person.** Organization owners and explicitly assigned workspace managers can inspect that workspace’s directory and remove explicit assignments. Removal preserves organization ownership and assignments in other workspaces. Roles are checked at use, with no lock: every request checks the caller's role live, and a directory write (an invitation, a removal, a runner registered or revoked for the workspace) checks it again inside its own transaction. A removal that commits while another manager's request is in flight doesn't undo that request: its writes stand, and the next request is refused. Runners are the workspace's: every member lists them, and only its managers register, rename, revoke or update one, whoever registered it; plugins and skills are installed natively on a runner only by the manager who registered it, since they run under its machine's account. Workflows are the workspace's: every member reads, edits, schedules, deletes and starts them; a run is its starter's (its schedule's runs, the workflow's creator's) and its chat, queue and stop stay with that person: a manager stops a colleague's Job, never their workflow run. A person's Inbox holds the Questions and Approvals addressed to them in the workspace they open, and its live count ends once their role there is gone. Agents are the workspace's: every member makes, changes and deletes them, but a private agent is its owner's alone (`openAgent`, `triggers/access.ts`), with its triggers and its Jobs: a manager is told that it exists, whose it is and what it costs, never its name, its settings, its memory or its Jobs, may set its budget and delete it, and only its owner makes it private or opens it (`agents/access.ts`), never a Job. They make them with the workspace's harnesses, skill packages, tools and tables, whoever made those, and only its managers grant an agent a native plugin; each person's conversations with one stay theirs. Triggers are their agent's: every member adds, changes and removes them, and starts the workspace's agents, but a private trigger is its owner's alone (`openTrigger`, `triggers/access.ts`): a manager is told that it exists, whose it is and what it costs, never its name, its settings or its Jobs, and may delete it; the Jobs list shows the workspace's Jobs but no one else's conversations. Skill packages are the workspace's: every member makes, changes and deletes them, whoever made them. Tools are the workspace's: every member reads them, refreshes their actions, sets which run, and, on a tool a manager added, connects a private account, which serves only their own conversations and triggers, or a shared one, a tool of its own that serves the whole workspace; only who connected a shared account, or a manager, signs in to it again, and only who connected it disconnects it; a sign-in is finished only by the person who started it. A tool's address is shown to every member without its credentials: a credential goes in its headers or its OAuth sign-in, or in a query parameter whose name says it holds one (key, token, secret, password, auth, signature, credential, session), which is sealed with the URL, shown as a `${name}` template and never returned; a manager replaces it, nobody reads it back (`splitSecretUrl`). A user name and password in a tool's URL are refused. A secret in the URL's path isn't told apart and is shown to every member: put it in a header or such a query parameter instead. A URL saved before secrets were sealed is sealed once at server start, and its tool's own listing redacted; members may already have read it, and a server may have echoed it into saved settings, so rotate any credential that was ever in a tool's URL. Only managers add a tool of a new server, change one (name, URL, transport, headers, settings) or delete one, but for a shared account its person began and never finished connecting, theirs to delete. Harnesses are the workspace's: every member reads them and picks one for an agent, and only its managers create, change or delete one, set its limit, or list the models of a runner or of a key typed in the form.
- **A workspace team grants nothing, and only who manages the workspace changes one.** A team is a named list of the
  workspace's people: nothing reads one to decide who may do something. Every member reads them (`workspace.teams`), with
  their people's ids and names, never e-mail addresses. Its managers and the organization's owner create, change and delete them; an
  agent with `configure` reads them as a member does, and changes one only as an item of a proposal that a person who
  manages the workspace approved, their role read again in the transaction that writes ([Agents](agents.md)). Only someone who can open the
  workspace when the change is written is added, or the whole change is refused. What ends a person's access to a workspace
  (removal from it or from the organization, archiving, a transfer that leaves a former owner unassigned) deletes their
  places in its teams in the same transaction, so access given back later restores none, and a read shows only
  people who can open the workspace now, whatever rows are left. An Audit row (`team.created`, `team.updated`, `team.deleted`) holds the
  team's name, a former name, and how many people were added and removed with their ids, never the description.
- **Deleting a workspace is its organization's owner's, where the install offers it.** `organization.deleteWorkspace` is refused unless the edition turns it on (`buildApp`'s `deleteWorkspaces`, off by default: an install of one workspace never offers it, and `dispand_workspace_limit()` keeps it at one), never a Job's and never an agent's tool. The owner types the workspace's name as it is now, and the organization keeps at least one workspace: both are read in the deletion's transaction, with the owner's role and the organization's workspace rows locked. It stops the Jobs still going first, under their locks, then deletes everything of the workspace in that transaction (`deleteWorkspaceIn`): its runs and conversations with their Questions and pending Approvals, workflows and schedules, agents with their triggers, polls and memory, harnesses, tools, runners (disconnected once it commits), tables and attachments (their bytes given back to the organization's files usage, their files removed from the store, any left by the attachment sweep), spending and budgets, pages, invitations, roles and its own Audit. `workspace/deletion.test.ts` lists every table with a `workspace_id` and checks each is emptied. The deletion overrides the retention periods: its Audit rows and spending records go with it, and each workspace left records `workspace.deleted` (the deleted workspace's id and its count of Jobs). A person whose last workspace it was keeps their account, with no workspace.
- **Holding a workspace is its organization's owner's, and while it is held nothing in it changes.** `organization.holdWorkspace` and `organization.releaseWorkspace`, and getting it ready (`readyWorkspace`, `workLeft`, `stopAtWork`, `cancelReadying`, `markRunnerGone`), are never a manager's, a member's, a Job's or an agent's tool. The owner sees what is at work by its agent's, workflow's, tool's or trigger's name, never what a Job is about, and may stop any of it. The database refuses every insert, update and delete of a row of a held workspace, whoever or whatever writes: a person, a connected app, a running Job, a runner, the scheduler (migration `hold_triggers`). A write takes the workspace's lock shared and then reads the hold; a hold takes that lock alone, so it waits for the writes under way and none comes after it. Otherwise a Job would act here and again in the copy a move made. The exceptions, each for one transaction: the hold's own mark with its Audit row, an export's Audit row and its members' notices, the deletion of the whole workspace, and the migrations as the app starts. A database login needs no new right. [`workspace/hold-write.test.ts`](../../packages/domain/src/workspace/hold-write.test.ts): "every table that belongs to a workspace refuses a held one's writes, or is listed here with whose it is", "while a workspace is held, an insert, an update and a delete are refused on each way a table names it, and none once released", "only the hold's own mark and its Audit, or the whole workspace's deletion, pass it, for that workspace and that transaction", and on PostgreSQL "a hold waits for a write under way, and one snapshot after it has every write that committed; a later write is refused"; [`workspace/hold.test.ts`](../../packages/domain/src/workspace/hold.test.ts): "only the organization's owner holds and releases a workspace, each once in its Audit", "while held, what a person changes is refused with the sentence, whichever write meets the hold, and nothing is left of it", "one held workspace never fails the others' batch: the sweeps and the purge do theirs and leave its rows as they are until its release"; [`workspace/at-work.test.ts`](../../packages/domain/src/workspace/at-work.test.ts): "only the organization's owner gets a workspace ready, sees what is at work there, stops it, or marks a runner gone", "a hold that lands in the middle of a sweep leaves its workspace out, and the others' rows still go in that pass", "a later migration that rewrites a held workspace's row passes its hold, in its own transaction only".
- **Nothing outside is under way in a held workspace.** A hold is placed only once nothing is at work, read in the transaction that takes its lock alone. A tool's call, a refresh of its tokens, a poll, a model call, with or without a budget, a push and an e-mail each write a row before they go and close it after, and a hold is refused while one is open; that write is itself refused once it is held, so none starts. A session counts from its start until it is gone, whatever it does and whatever became of its Job: its runner says so once every container of it is confirmed gone, with every process in them, or comes back without it, which counts once every event it brings back is committed. A result or an error says neither. Nothing expires: a runner that is away, or that hasn't said what it has since an upgrade, keeps the hold away until it connects or the owner marks it gone, which revokes it and says that this ends nothing still running on that machine. A runner without containers can't make sure that what its sessions started ended, nor can the server know that stopping it did, so it keeps every hold away, connected or not, until it is marked gone. All of it is read in the database, never in what one process holds. Marking a runner gone ends its connection in the process that serves it, and its token admits it nowhere from then on; an install with several processes carries that to the one that holds the connection, through its own adapter. A connection that ended settles nothing, whatever it still handles. The hold itself ends no session; getting ready for a move ends every one, each turn as it ends, and each chat says so. A runner that connects to a held workspace is told to end whatever session it lists, and nothing it says is kept until the release. A row a dead process left stops counting after longer than its call can last: only such a call may have run and be told as one that may have. [`workspace/at-work.test.ts`](../../packages/domain/src/workspace/at-work.test.ts): "a workspace gets ready: no new Job starts, what runs goes on, and it is held once nothing is at work", "each kind of outside call keeps a hold away while its row is open, and one a dead process left stops counting after longer than it can last", "a tool's call is open until it answers, however it is made, and a token refresh until its tokens are kept", "a model call no budget holds has its row before it goes, of nothing, until it is given back"; [`workspace/open-sessions.test.ts`](../../packages/domain/src/workspace/open-sessions.test.ts): "a step that handed back its outputs succeeds; its session, and one whose result came, is told to end and is at work until its runner says it is gone", "a runner away for days blocks a hold until it is marked gone, which revokes it: nothing it says then counts", "a runner without containers blocks a hold, connected or not, its sessions gone or not, until it is marked gone", "a Job that finished while its runner was away is at work until all its runner brings back is in: a hold right after the hello is refused, and the Job then has its result", "a session whose runner is connected to another process is ended by getting ready started on this one, through the adapter, at each pass until it has", "what ends sessions to move a workspace runs in that workspace's scope, whoever asks", "placing a hold ends no session: it is refused with those that are live, at work or not", "a session in its turn ends as that turn does while its workspace gets ready, and a turn its CLI began by itself since ends with it, in the same line", "a session Dispand runs is at work until it ended, between turns too: a hold ends none, and getting ready ends it as any other"; [`runners/hub.test.ts`](../../packages/domain/src/runners/hub.test.ts): "a held workspace's runner is told to end what it says it has, listed nowhere, stays connected unheard until the release, then says it again", "a hello settles what its runner has: a session it lists that nothing did, as one from before an upgrade, keeps a hold away until a hello without it", "a runner marked gone is heard no more: its connection ends, nothing it had sent counts, and its token admits it nowhere"; [`sessions.test.ts`](../../apps/runner/src/sessions.test.ts): "a sandboxed start that %s once its worker is made says so at once, and its stop reports the end only once that worker is gone", "what a previous run left is cleared again until the runtime confirms it gone".
- **What comes from outside meanwhile is neither lost nor let in.** A webhook's delivery is checked as ever and kept apart, within the count and the size it always had, which still counts them after the release until they are handed over. They are handed over through the one path a delivery takes as it comes (`deliver`, `triggers/webhooks.ts`), under the trigger's lock and as it is then: the same count, the same Audit row, private as the trigger is; and any change of the trigger hands over those it kept first, under the same lock, so what it counts, drops or forgets (opening a private trigger, or handing it to another owner, forgets those of its private period: `leavePrivatePeriod`) takes them as its other items. Past them, or for a wrong signature or address, its sender hears what it always does. A connected app that refreshes its token is told to try again later and keeps its sign-in; a token ends at once, held or not: revoked, or signed out, or its app's access ended by its person or a manager, who is told the rest waits for the release. A script's token is revoked at once too, its `token.revoked` row not kept while held (`endTokens`). Only who is admitted there learns that it is held. [`workspace/at-work.test.ts`](../../packages/domain/src/workspace/at-work.test.ts): "webhooks that come while a workspace is held are kept apart from it, within the trigger's own count, and handed to it once released", "between a release and its replay, a webhook counts the deliveries kept meanwhile: never more than its cap wait, and none twice"; [`workspace/hold.test.ts`](../../packages/domain/src/workspace/hold.test.ts): "a delivery kept while a private trigger's workspace was held, then the trigger opened before its replay, starts nothing as the workspace's", "a private trigger deleted: the Audit's row of a delivery replayed after its workspace's hold stays its owner's, as one that came at once"; [`connector/oauth.test.ts`](../../packages/domain/src/connector/oauth.test.ts): "a held workspace's app is told to try its refresh again later, never that its sign-in is over, and the same token refreshes once released"; [`workspace/hold-write.test.ts`](../../packages/domain/src/workspace/hold-write.test.ts): "a connected app's tokens are issued and rotated in no held workspace, and end there at once"; [`tokens/tokens.test.ts`](../../packages/domain/src/tokens/tokens.test.ts): "a token is revoked while its workspace is held, and stops at once; none is made there meanwhile".
- **One workspace's failed work never ends the process**, and every other's with it: what fails in the background, or while an answer streams, ends that work alone. [`cloud/runner.test.ts`](../../packages/domain/src/cloud/runner.test.ts): "a hold that lands while an answer streams ends that call and says why, the server goes on with the others, and the call is made again once released"; [`workspace/at-work.test.ts`](../../packages/domain/src/workspace/at-work.test.ts): "work nobody waits for that fails is logged, and never left for the process to end on"; [`serve.test.ts`](../../apps/web/src/server/serve.test.ts): "a rejection nobody listened for is logged without its words, and the server goes on".
- **An export carries every person's private things, and whoever holds it and its passphrase can read them.** Only the organization's owner can start one, after confirming who they are again within the last five minutes. Each one writes an Audit row naming the act, the kinds and the counts, never a value, and tells every member, by an Inbox notice, who did it and when. The server never writes a plain copy to disk and keeps no copy of the encrypted file. No manager, Job, agent's tool or connected app starts one, or releases a workspace exported to move: the release needs the same confirmation. It is the one way past what this file and [agents.md](agents.md) keep to one person: their conversations that aren't shared, their own pages and their private memory.
- **A workspace's tables are its members'.** Every member reads and writes its tables, fields, rows and the files in their cells, whoever made them, and uploads files to them; a live view of rows re-checks the person's role before every change it sends, and ends once the role is gone. A person with the Read-only role reads them all, and writes none. A table only managers open is the exception.
- **A table only managers open is as if it weren't there to anyone else.** A manager marks a table (`tables.setManagersOnly`,
  `tables.managers_only`, with its Audit row `table.updated`), and marking it is undone the same way. From then on only those who manage the workspace open it:
  one check says so, `mayOpenTable` (`data/table-access.ts`), which reads the person's role at each call and keeps nothing, so a new manager
  reads the table at once and a former one is refused at the next call, an open view of its rows included. A member or a Read-only person gets for the
  table, a row, a field or a file of it exactly what an id of nothing gets. Where something else names it, they read that it does and no more:
  a link to its row has no label (`hidden`); a trigger's config and a workflow's data step name `managers-only` in place of its id, the step without its literal values;
  a built page that names it in its powers gives no code and answers no call; a proposal's item that writes to it holds nothing but that, and one that builds a page on it gives no code;
  a plugin update's Approval, once its holder no longer manages the workspace, says of the table's changes only that;
  a plugin's list, previews and uninstall leave out its name and fields; the search leaves out its fields and its memory.
  "All tables", an agent's or a page's, never includes it (`inScope`, the one place a scope is compared with "all").
  **Naming it is a manager's act** (a link field, an agent's tables, a trigger, a workflow's step, a widget, a page's version), and so is changing or deleting an agent
  that names it, a trigger that watches it or whose agent names it, and a workflow with a step on it or that runs such an agent (`data/managers-only.ts`): the saver's role is read in the
  transaction that writes, and a proposal's item an agent makes counts as its approver's. An answer remembered for good on such an agent changes it: anyone else's holds for that run alone (`agents/remember.ts`). Marking a table keeps all that names it, and answers
  the manager what does; people's own pages, private agents and private triggers aren't told, as they are theirs alone. Deleting a row that a row of it links to is a manager's too, since it would clear that link.
  A skill package enabled on an agent that names it is a manager's to change and delete too, but someone's private agent holds back no deletion: it loses the skill.
  A copy of an agent that names it is a manager's to make. An agent's Job opens it by the rule in
  [agents.md](agents.md), a workflow's data step while the person whose run it is manages the workspace (else the table is gone for it),
  and an agent whose outputs feed that step is told of the table's fields for that person alone (`openToRun`). Why such a step can't run is kept, or told by a start or a
  reopened chat, without the table's name, its fields or the step's values (`runRefusal`); a manager who starts it by hand reads which field it is.
  **A run that used it is a managers' record** (`runs.managers_only`, `engine/managers-mark.ts`; its Audit row is `job.managersOnly`): marked before it is told
  anything of the table, or as it writes there, and never unmarked, by the table opened again either. Only those who manage the workspace read it from then on
  (`readableRun`), and an open page of it ends for anyone else; a conversation stays its person's, whatever their role becomes, and sharing it opens it to
  managers alone. No Job reads one but itself, even for a manager: which tables a run used isn't kept. A Job that such a run starts, by consulting an agent or by a
  row it writes, is one from its creation (`inheritMark`), since what it is given may hold what that run read;
  so is the one Stem gets for a plugin's changes of such a table, or of an element whose values name it (`handToStem`).
  Known limits: a table's name is unique in the workspace, so whoever makes a table of that name is told it is taken;
  a plugin's own files say what fields it defines, to every member; the ids of an agent's tables are listed to every member, without names;
  what a run was told of the table before it was marked stays in its record, which its readers read as before.
  **A deleted table counts as managers only** (`markOf`, `data/table-access.ts`), since its mark went with it: what still names it (a change of its rows waiting for a trigger, an
  earlier version of a workflow, a built page, a proposal, a plugin update's Approval) is told to those who manage the workspace alone. A Job that such a change starts is marked,
  and starts only for a trigger's owner who manages the workspace. This holds for a table that was never marked too: which it was isn't kept. Changing or deleting what
  still names it is a member's again.
- **A Read-only person has no role, but where the code asks for a reader by name.** The third workspace role (`reader`, shown as
  "Read-only") opens every table of the workspace but those only managers open, with its fields, rows, live view and the files in its cells, and the pages agents
  built, and lists and revokes the access tokens its person made there before; it changes nothing else, starts nothing and is never asked anything. `authorize`, `hasRole`, `isManager`, `manages` and
  `accessibleWorkspaces` give a reader no role, so whatever asks them refuses one without knowing of the role: the `member` and
  `manager` gates (with FORBIDDEN and `workspace.readOnly`, which tells them they have read-only access; someone outside the
  workspace still gets NOT_FOUND, and so does a reader from a check of its own, such as the directory's, the organization's or a run's), who a Question may go to, pushes, connecting an AI app and
  keeping it, personal subscriptions, runs and conversations, usage. Only `authorizeReading` gives `reader`: to the `reader` gate, a
  table's file (never one they uploaded to a chat while they were a member) and the live view of rows. The procedures on that gate are a fixed list (`READER_PROCEDURES`, `rpc/context.ts`), each
  checked for what it returns: `pages.list` leaves out the agent that built a page and the widget pages the person made while they
  were a member, `search.resources` gives only built pages and tables, and `accessTokens.list` and `accessTokens.revoke` reach only the reader's own tokens (`accessTokens.create` stays a member's). A Job comes through it as a member, never as a reader. What
  a page's code calls passes that procedure's own gate, so a page reads for a reader and its writes and starts are refused, with their
  Audit row. A page's code goes to whoever opens it, a reader included: an id its author wrote in it, of an agent's button or a
  workflow, is theirs to read, and starts nothing for them. `workspace.mine` lists the workspaces a person only reads too, with the
  role: it is a listing, never an access check. Someone made a reader loses there what a removed person loses (the organization's owner, given the role, stays owner and loses nothing): their personal
  subscriptions at once, a connected app at its next call, their open streams of anything else at the next event, and a Question
  waiting for them moves on or ends as it does after a removal. As anyone in the organization, a reader can learn its owner's name and address (`workspace.contacts`, below).
- **A signed-in person learns only whom to ask.** `workspace.contacts` gives a signed-in person (never a Job) the name of each organization they belong to, with its owner's name and e-mail address, found from their own membership rows; it opens that organization's scope only to read that owner, also for an organization the install refuses. Another organization's owner is never returned.
- **Workspace invitations require a trusted handoff.** A signed-in workspace manager or organization owner gives the single-use token directly to the intended recipient through a trusted channel after verifying their identity. Where an install sends invitations by e-mail (`buildApp`'s `inviteEmail`, unset by default: a self-hosted install sends none), the link also goes to the invited address, and only there, once the invitation is committed; a failed e-mail leaves the invitation as made. Whoever reads that mailbox can accept it, so the inviter answers for the address they type. An e-mail counts against the inviter's own daily allowance, which the sender keeps, unless the caller names the allowance of a workspace move (`"move"`): the caller then counts it against that one, and the sender skips the inviter's count but keeps any limit per address. Nothing passes `"move"` yet. The Audit row says nothing about the e-mail. Clients keep the token out of query strings and send it in an RPC request body. The database stores a digest. Reissuing an invitation replaces the previous token. It expires after seven days. Existing accounts must sign in with the invited email. A new recipient can preview the inviter, workspaces and roles after supplying the token and the matching email for an eligible new account. For a new account, only a handoff from the organization's owner permits password enrollment, checked when it is used, and only on a server that creates its own people (first-run setup on); a server whose people come from another flow enrolls nobody this way. A workspace manager can grant access to their workspace to an existing identity. Only the organization's owner invites one person to several of its workspaces, a role for each, with one token (`organization.invite`): one row per workspace, so each workspace's managers list and revoke its own, and reissuing one workspace alone takes it out of the earlier token. The server checks the inviter’s current authority when the invitation is previewed and claimed: a manager's over their workspace, and for an invitation made to several, the owner's over the organization, however few of its workspaces are left. Acceptance grants ordinary organization membership and every workspace assignment the token still holds in one transaction, or none; a role the person already holds in a workspace stays (the preview says so). A workspace deleted since the invitation was made is skipped and named, from the names and roles the invitation kept when it was made: a workspace withdrawn from it (revoked or reissued alone) and deleted later is named too, as the recipient was shown it when the invitation was made. Accepting an invitation to several workspaces runs in the organization's scope, where it reads no workspace row: it claims the token's rows, checks the inviter and writes the memberships and their Audit rows. Removing an assignment also withdraws invitations addressed to that person or issued by them in that workspace.
- **People are purged only through `dispand_purge_person()`.** Deleting a person archives them; the
  nightly purge then calls this `SECURITY DEFINER` function (owned by the table owner, which a
  database adapter may let bypass row security), the only definer function (`dispand_workspace_limit()`, which only its own
  migration defines, is an ordinary trigger function). Its `search_path` is pinned to `pg_catalog, public, pg_temp`, its
  names are schema-qualified, and it re-checks inside, on the database's clock, that the person is
  archived, in no organization, and archived longer than the archiving organization's retention:
  called for anyone else, it deletes nothing and returns false. It deletes the person (their
  conversations that aren't shared, with what those consulted, and their private memory go with them, through `dispand_person_deleted()` and the keys) and writes the
  `workspace.personPurged` Audit rows. A login may be granted EXECUTE on it and no DELETE on `user`.
  The purge, like the Audit, attachment and content sweeps, runs for an organization its install refuses
  too: retention never waits for an organization to be allowed again.
- **A run's content is kept no longer than its organization's content period.** Once a run has
  ended, no step of it is running or waiting, and the last end recorded on the run or a step of it
  is older than `organizations.content_retention_days` (90 by default; a failed run's branch that
  went on ends after the run, and a step left pending records none), the content sweep
  empties its messages, streamed parts, queued messages, artifacts, its questions' and answers'
  words, its proposals' outcome, difference, group names and notes and the row values and memory entries
  their items would write, its steps'
  prompts, outputs and errors, its error and what its trigger gave it, and deletes
  its cloud sessions' history, in one transaction with its Audit row; its record (ids, statuses,
  times, token counts, who or what started it) and its configuration stay
  ([Retention](../architecture/retention.md) lists every column). An emptied run is over for good:
  its chat can't be continued, so no answer, approval or message of it is delivered or used again. The sweep runs in each workspace's
  scope, from a list read under SYSTEM of ids, statuses and times only, and writes nothing else.
  What a runner's CLI keeps on its own machine is outside its reach. The same sweep empties a row
  change's values (`events.before`, `after`) and a polled item's content once recorded before the
  period, unless a deferred fire or a deferred item still needs them; both rows stay. A case, the copy of a
  Job's input a person who may edit its agent kept, is deleted when that Job's content would go: its time is
  set as it is kept and moves with the period, so it never outlives it (`jobs/cases.test.ts`).
  A run of a case is a Job like any other: what it was given, and what it would have done (`runs.would_have`), go
  at its own content period.
  Past its record period, the greater of `audit_retention_days` and 730 days (so the Audit never
  lists a run that is gone, and a shorter Audit period prunes only the Audit), the same sweep
  deletes a run that nothing of it still needs and no Audit row names, with every row of it. What still needs a run keeps
  its record; its content keeps to the content period, once no step of it is running or waiting.
  What keeps it: a step running or waiting, a question to
  answer, a row change it wrote still to match or with a fire deferred (the scheduler's same-agent
  check reads the writer), a chat root it started that is still live (a checkpoint asks in the
  chat), or a polled item it was a Job of still deferred, or started with another Job still going
  (the retry counts the item's Jobs). A row change still to match
  waits for its organization to be allowed again, so a refused organization keeps the runs that
  wrote those changes until then; the rest of retention goes on for it.
- **Runs are read through one condition.** A run in a conversation (`runs.conversation_id` names the run that
  began it: a chat points to itself, a consulted run to its asker's) is read by that conversation's person alone;
  anyone reads it once that person shares it (`runs.shared_at`). A run in no conversation (a
  button's, a schedule's, an event's, a poll's, a workflow's not opened by its chat, and what those consulted) is the workspace's:
  every member and every Job read it, whoever started it.
  That holds for the runs made before this rule too, their prompts, outputs, transcripts and questions included. A Job reads those, itself
  and, when it is itself a conversation that isn't shared, its person's others with its own agent. A consulted Job reads no conversation but
  itself, its asker's included; a Job in no conversation reads none. In a shared conversation, a Job reads no run but itself and
  those the workspace reads, since everyone reads its answers. `workspace/run-starts.test.ts` goes through every way a run starts and says who reads each.
  A run that used a table only managers open is read by managers alone, and a conversation by its person still (above).
  A Job an event started because a conversation wrote something is the workspace's, as what was written is: it names that conversation to its person alone.
  **Reading gives no control.** Everything that answers, stops, continues or acknowledges a run says itself who may, besides who reads it:
  a person who manages the workspace stops a colleague's Job from its page (`runs.stop`, `runs.access`'s `canStop`) by the rule they stop it by at a budget
  (`mayStop`, `spending/waits.ts`, read at use by `mayStopRun`), with their role in the run's workspace, never from a Job and never from another workspace's tab;
  a colleague's workflow run is stopped, from its page or at a budget, at its limit per Job (`itemJobs`,
  `spending/job-items.ts`) and its failure acknowledged (`mayAcknowledge`, `jobs/failures.ts`) by its starter alone, not by a manager
  either, but that a run whose starter may no longer open the workspace (`hasRole`: they left it, were archived or were deleted), a conversation's aside, is a manager's to stop, so a schedule they left can't be stuck for good; a conversation, and a Job it consulted, shared or not, is stopped by its person alone, from its page, at a budget and at a limit per Job alike; a Job's inbox gives it, outside conversations, only what its own person's Jobs ask (`ownInbox`).
  A manager's stop is recorded as any stop: the Job's own `job.failed`, its reason `stopped`, which doesn't name who stopped it.
  A Job's failure (not a workflow run's) is acknowledged, or the Job run again, by its person or a person who manages the workspace
  (`mayAcknowledge`; `jobs.rerun`, `jobs/rerun.ts`): the new Job is the failed one's person's, started from the input the failed one
  was given, only while its trigger is on and of the same source (the same poll tool, action and source, or the same table) and its
  agent may still read that input (what a Table change trigger watches and its conditions aren't read again), on the workspace's credential when someone else pressed, never
  that person's subscription (`byOther`, `ownActor`); the failure is acknowledged in the same transaction, and one `job.rerun`
  Audit row names both Jobs and who pressed.
  The same condition (`readableRun`) serves the transcript, the steps, the lists, the search, the consults between runs
  and the Jobs tools (`jobs_list`, `jobs_get`, `jobs_show`, `jobs_did`). A run created without its pointer would be the workspace's, so the
  database refuses a chat Job without one (`db/private-conversations-migration.test.ts`, `rpc/run-controls.test.ts`).
  A run named by its id is read through one entrance (`inReadableRun`), which answers the same "not found" for an id of
  no run and for one the caller can't read (to the members of an organization the install refuses, a run of theirs answers that refusal).
  A read is several statements, so access is checked again after the last one: one under way when its person stops sharing gives nothing at
  all, rather than what they said since (`stillReadable`, also around an open page's whole reads, a Job's consults, setup and spending), the list of Jobs leaves out one no longer theirs to read, and the lists of runs and conversations read under one snapshot. A limit per Job's
  item and what a budget holds also ask who may read a Job last, once the rest is read. A page's later events
  are each read first, then checked. Every other file that names a table or a column holding what a run says
  is listed, with what keeps its reads right, in `db/run-content.test.ts`: a new one fails until it is. The test doesn't see
  a name inside raw `sql` text: review does.
  A run's id alone tells that a conversation exists and when it started, so what names a run (what caused a Job, its trigger and its prompt included, who
  wrote a memory entry, whose question it is and who answered it, a schedule's fires) gives the id only to who can open that run
  (`readableIds`), and a consulted agent isn't told which Job asks. Two places keep it, for managers: the Audit, whose rows link only the Jobs their reader can open,
  and the limit per Job's item. A Job that a private chat started before this rule, or that a Job its reader can't open fired, still holds that id:
  a read leaves it out of its trigger, its steps' values, prompt and instructions, not out of what its agent wrote in a message, and a chat's one still to start
  at the upgrade is given it.
  **A notice about spending is the workspace's: whoever manages it now reads it.** It is addressed to nobody, and an addressee an older version left on it gives nothing. Open or closed, it keeps a budget's amounts and the names of then,
  so each read, answer and push asks for that role again (`isFor`, `spending/items.ts`): whoever lost it since lists none, not even those
  they closed. The first answer closes it for everyone, but for the Jobs at their limit per Job it left out, which wait for another. A workflow run's limit per Job is also its starter's, whatever their role: they alone stop the run while they may open the workspace, and a manager may raise its agent's limit.
  What a notice says of a conversation is decided for each reader as they read it, so the same one tells a person of their own chat, and the others only that a private conversation paused. Of a Job in a conversation its reader can't open, an open
  limit per Job's item gives only what letting it spend more takes: its id, its limit and since when it is paused, never its spend, start or agent
  (`hiddenSource`); closed, only that a private conversation was concerned. The Jobs of a schedule or another trigger, Stem's included, are in no
  conversation, so their item tells a manager nothing that a member can't open, but for a private trigger's, its owner's private conversation: told as any.
  A private agent's budget and limit per Job are a manager's to set, and what comes of them its owner's: the item is addressed to that owner alone, and managers read the agent's cost and limits,
  never which Jobs paused, what waits, nor since when. The model it runs on they read only while it has no list price, to price it (`harnessPrices`, `spending/settings.ts`).
  Accepted: the workspace's usage shows managers a "Private agent" row with its provider, the kind of credential, and its calls, tokens and cost per day, with no harness, no model and no content.
  Accepted: it shows members an "Other" row, which its use is counted in, so they may guess that something they aren't told of ran.
  **An agent is private only from the moment it is made, and serves only its owner's own private work** (`openAgent`, `triggers/access.ts`): its Jobs are made for its owner alone, in a conversation of theirs or their private
  trigger's Job (`createJob`), only their own unshared conversation consults it, no workflow names it, and a conversation it has a Job in is never shared. Its owner may open it (`agents.setAccess`), and nobody makes an agent of the
  workspace private: none can have work under way, a trigger or a change on it as it closes to them, so a run asks nothing more of its own agent, nor does a colleague's change.
  A colleague who deletes a skill it uses, or a shared account they began to connect and never finished, isn't refused for it, which would tell them that it is there: it loses the skill or the tool, as when a plugin is removed (`agents/usage.ts`).
  Only managers delete any other tool, or a harness: they know that private agents exist, so they are told that an agent uses it, not which.
  **In place of that, a person makes a private copy** (`agents.privateCopy`, `copyAgent`, `agents/copy.ts`), of any agent they may open but Stem. In one transaction, with the original held as each save of it holds it, it is decided who may read the
  original, and a new agent of theirs is made, private from its first row. Its configuration is the original's, row by row, with no default read: each action asks, runs or is off as there, the commands remembered for a CLI too, and it takes the original's
  revision, so a Run that strict permissions had stopped stays stopped. Of memory it takes what the copier may read then, the original's own and their private memory with it, under each scope's lock, so an entry removed or moved before the copy commits
  isn't in it; no removed entry, no earlier version and nobody else's private memory. A tool of private accounts comes as the tool alone: no yes to an account is written, the copier's own yes to the original included, so the copy asks before its
  first use (`toolSignInAgents`). Its native plugins, those it still has once it is held, come only when who makes it manages the workspace, as nobody else may grant one. It has no trigger, Job, conversation or question of the original's, and neither its budget nor its limit per Job, which a manager sets.
  **What a private conversation read of its person's others is kept**, since its answers may quote them: each tool of Dispand's that tells
  what a run says (`jobs_list`, `jobs_get`, `jobs_def`, `questions_list`, `questions_get`, `workspace_review`) records the other private
  conversation's id in the read's own transaction, so a read that can't be recorded fails (`conversation_reads`, `workspace/private-reads.ts`). That it read its person's private triggers, or their private agents, is recorded so too, never which. A conversation in which a private agent has a Job can't be shared.
  Their private memory with the agent is recorded alike, as one thing (`memory`), by `memory_read` and by a start whose prompt holds an entry the conversation
  didn't write; migration 0181 recorded it on each chat of a Stem whose own memory it moved there.
  `runs.get` tells its person alone how many there were, and which runners keep a copy of the conversation ([Sessions](sessions.md)). `platform/private-reads.test.ts` lists every tool as recording or as telling nothing of
  what a run says: a new one fails until it is. The Audit and the spending tools record nothing: of the runs a Job may read they give ids, names, outcomes, amounts and counts. A CLI that reads another conversation's files on a runner installed without its image isn't seen.
  **Only its person shares a conversation, by an explicit click, and stops** (`runs.share`, `runs.unshare`: no manager, no Job, no tool).
  Sharing opens that conversation, its files, its cards and what it consulted to everyone who can open the workspace, from its first message on, with the instructions of the
  chat trigger it began with, as its Job's page shows every prompt, and nothing
  else of that person's; reading it gives no control over it. The dialog warns of their other private conversations and private memory when
  this one read some, and the page waits for that answer before it can share. A read that lands while the dialog is open isn't in it. A request held back on
  its way never shares again what they stopped sharing (`runs.share_version`).
  A session that began before the sharing may hold private things, whatever it read: its own writes go on to its person's private memory, what it
  consults writes to none, and the person's next message starts another, given only what the conversation shows. A colleague's open page closes at
  the next event once it is no longer shared, and stopping sends one. Stopping takes back nothing that was read, copied, used, or saved to a shared memory.
  Every reader is listed in `rpc/conversation-readers.test.ts`, and called on private, shared and no longer shared conversations: a new one fails until it is.
  **Whoever may change an agent receives what people tell it.** A new conversation takes the agent as it is then, and any
  member may edit an ordinary agent. An open one with an agent keeps the instructions it started with, on a cloud model, Claude Code and Codex
  alike, and of the skills and tools it started with those the agent still has (`AgentSnapshot`, `engine/tooling.ts`). On a runner, a skill taken away
  from the agent stays usable until the session ends, as its files are there already; a tool taken away is refused as soon as the runner is told, normally at once. The rest is read
  as it is now, at each model call on a cloud model and when a session starts or resumes on a runner (an HTTP tool's address at each call on both): the model's address or the
  machine, the harness's own instructions for a cloud model, what those skills say, where those tools' calls go, and the native plugins the
  agent is granted. So a manager who points its harness at another address, or moves it to another runner, gets the whole
  conversation sent there. A chat with a workflow takes its agent's instructions again at each new session. Nothing prevents
  it: the Audit records who made, changed or removed the agent, its harness, a skill or a tool (`agent.updated`, `harness.created`, `harness.updated`, `harness.deleted`, `workspace.harnessMoved`,
  `skill.created`, `skill.updated`, `skill.deleted`, `tool.created`, `tool.updated`, `tool.deleted`, `tool.moved`, `tool.signedIn`, `trigger.updated`), and the conversation says that its agent's runner or model address changed (`runs.moved`), and that
  the agent was updated since their last message (`runs.agentUpdated`; [what counts](../architecture/chats-and-languages.md)). Those lines are
  notices, not locks: an open chat reads them every few seconds and asks for no agreement, so a turn under way, a queued message or one sent
  before the next reading goes on without them: we chose not to hold a message for an update its page hadn't said, which is said after it. The line doesn't say who updated it, or what (managers read the Audit).
  A conversation's questions go to its person alone, even when "May ask people" is on and for what a consulted
  agent asks: there is no next hop (neither the agent's creator nor the organization's owner), so a question
  asked outside a chat that its person doesn't answer within 72 hours, or can no longer answer, ends unanswered
  (`engine/routing.test.ts`). One asked in the chat itself waits there, for as long as its person may open the workspace.
  **When its person leaves**, archived, removed from the workspace or out of the organization, the scheduler's next tick
  stops their conversations, shared or not: the turn under way, what it consulted, the queue, and every question that
  waits, with the proposal behind it, in a conversation that was already over too (`Engine.endLeft`). It reads the membership then and
  stores nothing, so someone back before the tick loses nothing, and someone back later goes on with a message. What they
  shared stays readable, and the workspace's Jobs they started go on. A checkpoint's Approval is the exception: it moves on to whoever the Job's
  questions go to then, since the workspace's Jobs wait behind it (`engine/leaving.test.ts`).
  A manager never stops another person's conversation, or a Job it consulted, from What waits or at a limit per Job
  (`spending/waits.test.ts`, `spending/job-items.test.ts`). Both are told to them alike: the item of a limit per Job such a Job reached, and a budget's item opened again because
  one is held at it, say that a private conversation paused, and since when: no person, agent, title, spend or link (`spending/budget-item.test.ts`), and
  neither does the push. They may let that Job spend more, as they may raise a budget: the answer names it by its id, which no page shows.
  Deleting an agent still ends its Jobs, a conversation's included. The budget's own heading still
  names its agent or trigger, so a manager knows which agent that conversation is with when the budget is an agent's, as the Audit
  tells them; the item's Audit row has no trace to connect it to one of them.
  In the Audit a manager reads who chatted with which agent, when, and what the conversation changed, by its id and as "a private
  conversation": never the text, a title or a link to it (`audit/list.ts`, `inPrivate`). A shared conversation is in everyone's list and
  search with its person's name; a private one is in nobody else's, under no word of it or name of its person
  (`workflows/conversations.test.ts`), and a member who isn't a manager isn't told that one waits at a budget. What names a run's person to someone
  else (its page, the lists, its failure, its subscription, whom its question went to first) does only while they may open the
  workspace: after that, they are a former member (`workflows/sharing.test.ts`); the Audit keeps the names. What a conversation's agent wrote
  in a row, a file or an e-mail is not made private by this: it is the workspace's.
  A personal subscription's plan limits (`subscription_limits`) are its subscriber's alone: no read gives them to anyone
  else, a manager or SYSTEM included, since they can count use outside Dispand, and they go with the enrollment
  (`spending.mine` reads the caller's own, never a Job's). So is the limit they set on them (`subscription_plan_caps`: per window, the
  share at which Dispand is to stop): only the subscriber of a live enrollment writes it (`spending.setPlanLimit`, never a Job; an agent's proposal of one is
  applied only as its subscriber approved it, [agents](agents.md)), anyone else gets
  the error of an enrollment that doesn't exist, and the rows that name it (`setting` `plan-limit`: setting it, continuing a run past it; the `job.paused` row of work held at it) are in that person's own Audit list
  alone, left out of every other manager's and of any Job's (`audit/list.ts`, `ownRows`). It is kept per person and CLI,
  not by account, so it holds on each of their runners and after a new sign-in, stays when an enrollment ends, and goes with the
  person or the workspace. Work held at that limit shows whoever may open it (its step, `workflows.access` for a consult under it) which
  CLI and window it waits for and until when, never how much is used nor the share. Subscription use by person (`spending.shares`) is named to a
  person who manages the workspace: a member reads the totals, the shared and unknown parts, their own row, and everyone
  else's personal use as one unnamed part. That split is decided in one place (`readsEveryone`), our working default.
  Someone who may no longer open the workspace is never named: their use is one former members' part.
  The workspace's usage by day (`spending.usage`) gives a member people's own and unknown use without its harness:
  a CLI harness is one runner's, with one enrollment per CLI, so it would name its person. None of these
  reads gives a title, a Job, an agent or a conversation: amounts, tokens and enrollment ids only. With one other
  subscriber, a member can tell that person's amount from the unnamed part.
  A runner's plan limits (`runners.list`, every member) are its subscription's own totals, as the workspace's spending
  totals are: they name no person, agent or conversation, count any use of that login, in Dispand or not, and are as old as the runner's last report.
  The share at which work nobody waits for stops using that login (`runners.plan_caps`) is the workspace's setting, read by every member there: only a
  manager writes it (`runners.setPlanLimit`, never a Job), or an agent's item such a person approved, and its `budget.set` rows (`scope` `runner`) are the workspace's.
  A call on a person's own subscription records that person and enrollment when it is made (`spending_calls.user_id`,
  `enrollment_id`), with its value at list prices: never inferred later from today's logins, so a removed or replaced
  enrollment keeps its calls and older calls stay unknown. A purged person's calls keep their amounts and lose their person.
- **A workspace has one Stem, its default agent, and what each person does with it is theirs.** The database keeps one per
  workspace (`agents_one_assistant_idx`). It is the workspace's as any agent: every member reads and changes its page and its
  triggers, reads its budget, which only a manager changes, and reads its Jobs in no conversation (its scheduled review's). A person's conversations with it,
  what those consulted and their private memory with it are theirs alone, under the rules of any agent's ([Agents](agents.md)).
  It was one per person before migration 0186, which keeps the organization owner's, else the oldest. Nothing of one person's past
  becomes another's: each past Job of every Stem, the kept one's too, is made a private conversation of its person's, marked as
  holding their private memory and as begun before Dispand recorded what a conversation reads; each Stem's own memory becomes its
  person's private memory with the one that stays, whose own starts empty; a past call keeps its amount and loses its trigger; the
  commands a person always allowed in their chats go, and so does what a Stem's poll found. What stays a Stem's own settings
  becomes the workspace's to read: the kept one's instructions, and the name and instructions of every trigger, the ones that moved to it turned off.
  A deleted person's unshared conversations with it go with them, as with any agent. A run's page tells a step's
  instructions only while its agent exists, so a workflow run that used a Stem that went tells nobody its
  person's (`workflows/procedures.test.ts`).
  (`db/one-stem-migration.test.ts` compares what each person reads before and after.)
  Stem consults and is consulted as any agent with `configure`: the check runs when a consult opens and again when its answer
  is delivered. Only its starting mode differs, every agent (we decided Stem answers for the whole workspace). Its question becomes the input of the consulted agent's Job. Asked in a conversation, that Job belongs to it and only its
  person reads it; asked by a scheduled review, it is in none and the workspace's members read it.
- **Spending is the workspace's to read, and names no conversation.** Every member reads the month's spend by agent, trigger,
  harness and model, every budget, limit per Job and model price, Stem's like any other's. Where an agent's conversations are few, its total
  tells what they cost: we accept that, since spend isn't among what a conversation keeps private. Whoever manages a budget
  learns when it is reached: its Inbox item (read by all who manage the workspace) and the Audit
  tell them that period's spend, and the Audit which Job paused and whose, never what it says; they can let it spend more
  without reading it. What a reached budget holds (`spending.waits`) names to a reader only the runs they may see; another
  person's private conversations are only counted, as "other", and to a manager alone, which in a quiet workspace can tell that such work
  waits: we accept that for the same reason. From it, a person stops the Jobs a budget holds that are their own, and a manager
  any other but another person's conversation or what it consulted, and their workflow runs, which they read; only managers drop
  waiting items. Each action acts on the ids its confirmation named, checked again under the runs' locks in its transaction, and
  never from a Job (`spending.stopJobs`, `spending.dropItems`). A top-up acts on the budget its form showed: from
  its Inbox item, only while that item is open on its period; from a paused chat, only while the
  budget is still the period kind and amount the form showed, in the period it showed; never bound
  to nothing. Both are checked under the budget time zone's lock, which every spending setting's
  change takes exclusively, with the clock read again once the top-up's locks are held, so a top-up
  never lands across a budget change or a reset (`spending.topUp`). "Let them go on" reads each
  Job's limit under the same lock and never lowers one raised since it was shown. Agents with `configure` read the same figures through
  read-only tools (`spending_month`, `spending_agent`, `spending_trigger`, `spending_job`) as the person their Job runs for.
  An agent's record (`agents.record`, `agents_record`) counts the Jobs its reader may read, never a conversation nor a consult. When its settings
  changed, every reader is told; what the Audit says changed, only its kind and only to whoever may read the Audit (`manages`, `rpc/context.ts`).
- **A person's access tokens end with their access to the workspace.** A member or a manager makes tokens for scripts, each
  for the workspace it was made in; it gives the role its person has there at each use, and none once they only read it
  (one made a member again finds it working, until its end). Its `audit` and `usage` groups count only while its person manages the
  workspace: a manager made a member keeps the token without them, and has them back if they manage again. Taking them off the workspace or out of the organization, deleting
  them, or a transfer that leaves the former owner unassigned, deletes their tokens there in the same transaction, each with its
  `token.ended` row, so a person invited again finds none; a token being made at that moment waits for the removal or is
  ended by it, as making one holds its person's memberships. A member or a Read-only person lists and revokes only their own, in the workspace they are
  in; a manager also the others' there.
- **Workspace access to a job is checked against the current membership.** The job belongs to one workspace.
  Its organization owners can read it. Other organization members need an assignment to that workspace.
  Inside the workspace, one condition decides who reads a run (`readableRun`, `workspace/access.ts`, below). A job link allows inspection of an agent job the reader may read and the messages committed to its transcript,
  including a submitted message awaiting runner delivery. Editable queue entries stay owner-scoped. The server checks membership again
  before delivering subsequent stream events. Other procedures admit their caller through a gate: `reader`, `member` or `manager` in the workspace
  the request names, `orgOwner` in the organization it names, or `signedIn` with a check of the resource itself. Runner credentials and job tokens retain
  their separate grants.
- **Widget pages are each person's, pages an agent built are the workspace's; memory is the workspace's, but for each person's private one with an agent ([Agents](agents.md)).** A person's widget pages, in each workspace, are theirs alone, and so is what they pin to their sidebar; every member opens, renames and deletes a page an agent built (`pages.owner_id` is null), whose code only a person's approval puts there; their widgets show the workspace's tables, workflows and triggers, whoever made them. We decided that deleting a trigger tells whoever deletes it how many forms on pages start it and how many of them are on other people's pages (`triggers.forms`, read in their workspace only), and whoever approves an agent's deletion how many forms start it, never which pages or whose: those forms go with the trigger, and a count is all a member learns of another person's page. Every member reads and writes the workspace's memory, its tables' and its agents', and its writes record who made them.
- **A workspace's settings are its managers'; an agent has its person's rights.** Every member reads the workspace's settings; only its managers change the checkpoint and strict permissions and rename the workspace (`workspace.rename`), and only the organization's owner its files limit, its data retention (archived people, the Audit and run content) and the organization's name (`organization.rename`, recorded in each of its workspaces as `workspace.organizationRenamed`); neither rename is an agent's tool. The Audit is read by managers. We decided an agent has the rights of the person it acts for, checked at each call: a Job a person started by hand, from a chat or by "Let Stem deal with it", passes a manager's procedure, such as reading the Audit (still limited to the Job's own tables' rows), only while that person manages the workspace; what a trigger, a schedule, a poll, an event, a consult or the code of a page fired acts for no one, whatever its agent (Stem's scheduled review included) and whoever wrote the trigger. What a manager's Job reads, it may repeat in its transcript. When that Job is the manager's conversation, no one else reads it; a Job they started by hand outside a conversation is read by the workspace's members: we accept it, as the manager chose to run it. What needs a proposal still needs one; when its procedure is a manager's, the item is made only while the person the Job acts for or the item's approver manages the workspace (a Job no person stands behind has only its approver). For the checkpoint and what the workspace may spend, only the item's approver counts ([Agents](agents.md)). Each person's push devices are theirs.
- **A workspace's plugins and marketplaces are its managers' to change.** Every member sees the plugins installed in the workspace, its marketplaces and what an update or a removal would ask; only its managers add, sync or remove a marketplace, and install, set up, update, resolve or remove a plugin. Each plugin's elements are looked up in the workspace that installed it, never by the person who did. Only its managers export its setup (`plugins.exportSetup`, never an agent's tool): each read the dialog makes returns the whole draft with no Audit row, as any of its readers shows a manager the same items, and only a download writes `setup.exported`, of counts. The draft carries no sign-in, header, private memory or row, and of a tool added by URL only its address's origin, its host as written, since a path or a query may hold a key and nothing tells which do (the catalog's tools go by their entry's id); whoever applies it enters the rest. A credential in a host name is the limit of this: it goes out with the host, which the dialog shows and highlights when it looks like a key. A person's own text (a prompt, instructions, a poll's arguments, numbers and yes-or-no values included) goes out as written, shown in full in the dialog and highlighted when it looks like a key.
- **A profile is written only by its person, as the session of the moment.** `profile.update`
  and `profile.get` are for a signed-in person and never a Job's tool, and write only that
  person's own `user.description` (at most 1,000 characters, no text in the Audit row). Like
  every procedure, they act as the session the request carries, not the one a page was opened
  under: a person who signs in as someone else in another tab, with a page still open, saves
  to the account now signed in. Accepted: it gives no one access to anything they could not
  already write. Each time the profile dialog opens it shows only a text it read, successfully,
  for the person signed in then; a dialog left open while another account signs in elsewhere
  keeps what it showed until it is closed.
- **One owner per organization; a workspace's data is its members'.** Each person's widget pages and push devices are theirs alone, and who reads a run is above.
