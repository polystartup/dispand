# People, to each other's workspaces and data

- **An organization's refusal tells an outsider nothing.** An install may refuse an organization
  (the organization gate, `docs/ARCHITECTURE.md`): it is checked only once the caller is admitted
  there, so a non-member still gets NOT_FOUND, never the organization's id or the refusal's link.
  Admitted, a Job's token gets the refusal for its tool listings and calls, and a runner's token
  for its chat file downloads.
- **What spans workspaces reads ids, kinds, statuses, times and hashes, never content.** Work
  under SYSTEM (`db/scope.ts`) finds which workspace or run something belongs to, by such columns
  only, and writes nothing; what else it needs is read in that workspace's or run's scope. A
  database adapter may enforce it with column grants for SYSTEM's login
  (`db/system-reads.test.ts` checks every column SYSTEM's work names, and replays what the listings,
  a scheduler tick, a recovery and the startup send under SYSTEM as a role granted only those
  columns). A few JSON columns are still read under SYSTEM for one id or flag key; the test names
  them, to move into the workspace's scope.
- **A run reads its workspace's catalog, never its starter's.** A Job or a workflow run finds
  its agent, harness, runner, tools, skill packages, poll rules, remembered permissions, tables,
  rows, files, memory, consults, proposals and rights by its run's workspace, whoever in the
  workspace made them, and never reaches another workspace's, its starter's included (`engine/no-person-lookup.test.ts` lists every read of a
  run's person). A tool's headers act for the workspace. A change that takes away a grant
  narrows the live sessions of every agent of the workspace.
- **Workspace membership management requires a signed-in person.** Organization owners and explicitly assigned workspace managers can inspect that workspace’s directory and remove explicit assignments. Removal preserves organization ownership and assignments in other workspaces. Roles are checked at use, with no lock: every request checks the caller's role live, and a directory write (an invitation, a removal, a runner registered or revoked for the workspace) checks it again inside its own transaction. A removal that commits while another manager's request is in flight doesn't undo that request: its writes stand, and the next request is refused. Runners are the workspace's: every member lists them, and only its managers register, rename, revoke or update one, whoever registered it; plugins and skills are installed natively on a runner only by the manager who registered it, since they run under its machine's account. Workflows are the workspace's: every member reads, edits, schedules, deletes and starts them; a run is its starter's (its schedule's runs, the workflow's creator's) and its chat, queue and stop stay with that person. A person's Inbox holds the Questions and Approvals addressed to them in the workspace they open, and its live count ends once their role there is gone. Agents are the workspace's: every member makes, changes and deletes them, with the workspace's harnesses, skill packages, tools and tables, whoever made those, and only its managers grant an agent a native plugin; each person's conversations with one stay theirs. Triggers are their agent's: every member adds, changes and removes them, and starts the workspace's agents; the Jobs list shows the workspace's Jobs but no one else's conversations. Skill packages are the workspace's: every member makes, changes and deletes them, whoever made them. Tools are the workspace's: every member reads them, refreshes their actions, sets which run, and connects one by OAuth, or connects it again to another account, which shares that account with the whole workspace; a sign-in is finished only by the person who started it. A tool's address is shown to every member without its credentials: a credential goes in its headers or its OAuth sign-in, or in a query parameter whose name says it holds one (key, token, secret, password, auth, signature, credential, session), which is sealed with the URL, shown as a `${name}` template and never returned; a manager replaces it, nobody reads it back (`splitSecretUrl`). A user name and password in a tool's URL are refused. A secret in the URL's path isn't told apart and is shown to every member: put it in a header or such a query parameter instead. A URL saved before secrets were sealed is sealed once at server start, and its tool's own listing redacted; members may already have read it, and a server may have echoed it into saved settings, so rotate any credential that was ever in a tool's URL. Only managers add, change (URL, transport, headers, settings) or delete one. Harnesses are the workspace's: every member reads them and picks one for an agent, and only its managers create, change or delete one, set its limit, or list the models of a runner or of a key typed in the form.
- **A workspace's tables are its members'.** Every member reads and writes its tables, fields, rows and the files in their cells, whoever made them, and uploads files to them; a live view of rows re-checks the person's role before every change it sends, and ends once the role is gone.
- **A signed-in person learns only whom to ask.** `workspace.contacts` gives a signed-in person (never a Job) the name of each organization they belong to, with its owner's name and e-mail address, found from their own membership rows; it opens that organization's scope only to read that owner, also for an organization the install refuses. Another organization's owner is never returned.
- **Workspace invitations require a trusted handoff.** A signed-in workspace manager or organization owner gives the single-use token directly to the intended recipient through a trusted channel after verifying their identity. Clients keep the token out of query strings and send it in an RPC request body. The database stores a digest. Reissuing an invitation replaces the previous token. It expires after seven days. Existing accounts must sign in with the invited email. A new recipient can preview the inviter, workspaces and roles after supplying the token and the matching email for an eligible new account. For a new account, only a handoff from the organization's owner permits password enrollment, checked when it is used, and only on a server that creates its own people (first-run setup on); a server whose people come from another flow enrolls nobody this way. A workspace manager can grant access to their workspace to an existing identity. Only the organization's owner invites one person to several of its workspaces, a role for each, with one token (`organization.invite`): one row per workspace, so each workspace's managers list and revoke its own, and reissuing one workspace alone takes it out of the earlier token. The server checks the inviter’s current authority when the invitation is previewed and claimed: a manager's over their workspace, and for an invitation made to several, the owner's over the organization, however few of its workspaces are left. Acceptance grants ordinary organization membership and every workspace assignment the token still holds in one transaction, or none; a role the person already holds in a workspace stays (the preview says so). A workspace deleted since the invitation was made is skipped and named, from the names and roles the invitation kept when it was made: a workspace withdrawn from it (revoked or reissued alone) and deleted later is named too, as the recipient was shown it when the invitation was made. Accepting an invitation to several workspaces runs in the organization's scope, where it reads no workspace row: it claims the token's rows, checks the inviter and writes the memberships and their Audit rows. Removing an assignment also withdraws invitations addressed to that person or issued by them in that workspace.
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
  words, its proposals' outcome, difference and group names and the row values and memory entries
  their items would write, its steps'
  prompts, outputs and errors, its error and what its trigger gave it, and deletes
  its cloud sessions' history, in one transaction with its Audit row; its record (ids, statuses,
  times, token counts, who or what started it) and its configuration stay
  ([Retention](../architecture/retention.md) lists every column). An emptied run is over for good:
  its chat can't be continued, so no answer, approval or message of it is delivered or used again. The sweep runs in each workspace's
  scope, from a list read under SYSTEM of ids, statuses and times only, and writes nothing else.
  What a runner's CLI keeps on its own machine is outside its reach. The same sweep empties a row
  change's values (`events.before`, `after`) and a polled item's content once recorded before the
  period, unless a deferred fire or a deferred item still needs them; both rows stay.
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
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  button, a schedule, an event, a poll, a Job started by hand) is read as before: the workspace's agent Jobs, a workflow run
  by its starter. A Job reads less: itself; of the runs in no conversation, those its own
  person started, never a colleague's; and, when it is itself a
  conversation that isn't shared, its person's others with its own agent. A consulted Job reads no conversation but
||||||| 018aaf210
  button, a schedule, an event, a poll, a Job started by hand) is read as before: the workspace's agent Jobs, a workflow run
  by its starter, never another person's Stem. A Job reads less: itself; of the runs in no conversation, those its own
  person started, never a colleague's, and their Stem's only when it is one of that Stem's; and, when it is itself a
  conversation that isn't shared, its person's others with its own agent. A consulted Job reads no conversation but
=======
  button's, a schedule's, an event's, a poll's, a workflow's not opened by its chat, and what those consulted) is the workspace's:
  every member and every Job read it, whoever started it. The one exception is another person's Stem's Jobs (its schedules, its review).
  That holds for the runs made before this rule too, their prompts, outputs, transcripts and questions included. A Job reads those, itself
  and, when it is itself a conversation that isn't shared, its person's others with its own agent. A consulted Job reads no conversation but
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  itself, its asker's included; a Job in no conversation reads none. In a shared conversation, a Job reads no run but itself and
  those the workspace reads, not even its own Stem's Jobs, since everyone reads its answers. `workspace/run-starts.test.ts` goes through every way a run starts and says who reads each.
  A Job an event started because a conversation wrote something is the workspace's, as what was written is: it names that conversation to its person alone.
  **Reading gives no control.** Everything that answers, stops, continues or acknowledges a run says itself who may, besides who reads it:
  a colleague's workflow run is stopped at a budget (`mayStop`, `spending/waits.ts`), stopped at its limit per Job (`itemJobs`,
  `spending/job-items.ts`) and its failure acknowledged (`mayAcknowledge`, `jobs/failures.ts`) by its starter alone, not by a manager
  either; a conversation, and a Job it consulted, shared or not, is stopped by its person alone, at a budget and at a limit per Job alike; a Job's inbox gives it, outside conversations, only what its own person's Jobs ask (`ownInbox`).
  The same condition (`readableRun`) serves the transcript, the steps, the lists, the search, the consults between runs
  and the Jobs tools (`jobs_list`, `jobs_get`, `jobs_show`). A run created without its pointer would be the workspace's, so the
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
  a read leaves it out of its trigger, its steps' values and its prompt, not out of what its agent wrote in a message, and a chat's one still to start
  at the upgrade is given it.
  **What a private conversation read of its person's others is kept**, since its answers may quote them: each tool of Dispand's that tells
  what a run says (`jobs_list`, `jobs_get`, `jobs_def`, `questions_list`, `questions_get`, `workspace_review`) records the other private
  conversation's id in the read's own transaction, so a read that can't be recorded fails (`conversation_reads`, `workspace/private-reads.ts`).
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
  it: the Audit records who changed the agent, its harness, a skill or a tool (`agent.updated`, `harness.updated`, `workspace.harnessMoved`,
  `skill.updated`, `tool.updated`, `tool.moved`, `tool.signedIn`, `trigger.updated`), and the conversation says that its agent's runner or model address changed (`runs.moved`), and that someone
  else changed what reaches it of its agent, the account a tool is signed in to included (`runs.changed`, or `agents.changed` before a new one's first message;
  [which change reaches which](../architecture/chats-and-languages.md)). Those lines are notices, not locks: an open chat reads them every few
  seconds and asks for no agreement, so a turn under way or a queued message goes on without them, and a message sent before the next reading of
  a move goes to the new place. One sent over a change of the agent that its page hadn't shown is held back, before anything is written, and
  goes once its person sends it again; one sent at the moment the change is being saved can still go. The line doesn't name who made the change (managers read the Audit).
  What it leaves out is listed there too.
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
  A manager never stops another person's conversation, or a Job it consulted, from What waits or at a limit per Job, nor a
  Job of their Stem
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
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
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
  A deleted person's unshared conversations with it go with them, as with any agent.
  (`db/one-stem-migration.test.ts` compares what each person reads before and after.)
  No Job consults Stem, whatever the asking agent's consult mode: the check runs when a consult opens and again when its answer
  is delivered. Stem consults every agent by default (we decided Stem answers for the whole workspace), and none it isn't allowed
  to. Its question becomes the input of the consulted agent's Job. Asked in a conversation, that Job belongs to it and only its
  person reads it; asked by a scheduled review, it is in none and the workspace's members read it.
- **Spending is the workspace's to read, and names no conversation.** Every member reads the month's spend by agent, trigger,
  harness and model, every budget, limit per Job and model price, Stem's like any other's. Where an agent's conversations are few, its total
  tells what they cost: we accept that, since spend isn't among what a conversation keeps private. Whoever manages a budget
  learns when it is reached: its Inbox item (to its last setter while they manage, else the organization's owner) and the Audit
  tell them that period's spend, and the Audit which Job paused and whose, never what it says; they can let it spend more
  without reading it. What a reached budget holds (`spending.waits`) names to a reader only the runs they may see; another
  person's workflow runs and conversations are only counted, as "other", which in a quiet workspace can tell that such work
  waits: we accept that for the same reason. From it, a person stops the Jobs a budget holds that are their own, and a manager
  any other but another person's conversation or what it consulted, and workflow runs they can't read; only managers drop
  waiting items. Each action acts on the ids its confirmation named, checked again under the runs' locks in its transaction, and
  never from a Job (`spending.stopJobs`, `spending.dropItems`). A top-up acts on the budget its form showed: from
||||||| 018aaf210
- **A person's Assistant is theirs alone.** Other members neither see nor change it, its triggers, its chats or its memory, and no Job of another person reads its chats or memory. We decided that no Job consults an Assistant, whoever runs it, whatever the asking agent's consult mode, since a consult's answer lands in a Job the workspace reads; an Assistant still consults other agents. The check runs when a consult opens and again when its answer is delivered. A Stem's question becomes the input of the consulted agent's Job. Asked in a conversation, that Job belongs to it and only its person reads it; asked by a scheduled review, it is in none and the workspace's members read it; Stem consults every agent by default (we decided Stem answers for the whole workspace), and none it isn't allowed to.
  Its spend is folded into the workspace's figures and never shown apart to anyone else: Settings ›
  Spending names a person's Stem's spend and models only to that person, and the Stems' sum only
  once it covers at least three people besides the reader. In a smaller workspace the month's total
  less the rest still gives it by subtraction: we accept that, since spend isn't among what an
  Assistant keeps private (its chats, triggers and memory). Among the limits on some work, another
  person's Stem's budget is only "another limit". Its budget is an ordinary agent budget, so whoever manages
  it learns when it is reached, as for any agent: its Inbox item (to its last setter while they manage, else
  the organization's owner) and the Audit tell them that period's spend, and the Audit which Job paused and
  whose, never what it says; they can let it spend more without reading it. Until a workspace has one Stem, what limits a Stem's trigger
  still names that trigger to other people in three places: the Audit rows of its budget or limit per Job
  (`budget.*`), the item of its budget or of Jobs held at their limit per Job (the workspace's default limit
  included), and, for a deleted trigger whose budget hasn't reset and none of whose Jobs remain (it never ran,
  or its person was deleted), the Budgets table and the other limits an item lists. A
  proposal's refusal quotes the amount of a Stem's budget, and a conversation its person shared tells its readers which
  budget it waits for. Another person's Stem's agent and
  triggers aren't found by the agent and trigger reads, nor its memory by `memory_read`; the Audit,
  which managers read, records a change of an Assistant's trigger (`trigger.*`) by its kind alone, with
  no trigger id, agent, name or settings count, so it names who changed a trigger of theirs and when, not which; a shared
  Job a person started reads their own Stem as another person's too, as only that Stem's own Jobs
  find it (`privateViewer`). The
  Budgets and Limits per Job tables list the reader's own Stem and its triggers, never another person's but for
  that deleted trigger. Prices list a harness's model, the models of the agents
  the reader sees and the prices the reader set, never another person's price on a model only their
  Stem uses (`harnessPrices`); a price's Audit row names its model only to the same readers, or to
  whoever set it (`listAudit`); a Job reads another person's private prices only as that person's
  own Stem, never as a shared Job they started (`privateViewer`). An agent proposes and applies a price
  only on a model its Job sees, checked in the write's transaction before the write, with the
  same refusal whether a price is set or not, so its refusals never tell another person's price
  (`platform/spending-proposals.ts`); a manager in Settings › Spending prices any model, as before. What a reached budget holds (`spending.waits`) names to a reader only
  the runs and triggers they may see; another person's workflow runs, chats and Assistant's work and
  items are only counted, as "other", which in a quiet workspace can tell that such work waits: we
  accept that for the same reason. From it, a person stops the Jobs a budget holds that are their
  own, and a manager any other but another person's conversation or what it consulted (another person's Stem's and workflow runs
  they can't read); only managers drop waiting items. Each action acts on the ids its confirmation
  named, checked again under the runs' locks in its transaction, and never from a Job
  (`spending.stopJobs`, `spending.dropItems`). A top-up acts on the budget its form showed: from
=======
- **A person's Assistant is theirs alone.** Other members neither see nor change it, its triggers, its chats or its memory, and no Job of another person reads its chats or memory. We decided that no Job consults an Assistant, whoever runs it, whatever the asking agent's consult mode, since a consult's answer lands in a Job the workspace reads; an Assistant still consults other agents. The check runs when a consult opens and again when its answer is delivered. A Stem's question becomes the input of the consulted agent's Job. Asked in a conversation, that Job belongs to it and only its person reads it; asked by a scheduled review, it is in none and the workspace's members read it; Stem consults every agent by default (we decided Stem answers for the whole workspace), and none it isn't allowed to.
  Its spend is folded into the workspace's figures and not shown apart to anyone else, but for a step it worked on in a
  workflow run the workspace reads, whose page gives what each step cost: Settings ›
  Spending names a person's Stem's spend and models only to that person, and the Stems' sum only
  once it covers at least three people besides the reader. In a smaller workspace the month's total
  less the rest still gives it by subtraction: we accept that, since spend isn't among what an
  Assistant keeps private (its chats, triggers and memory). Among the limits on some work, another
  person's Stem's budget is only "another limit", on a step of their workflow run that their Stem works on too. Its budget is an ordinary agent budget, so whoever manages
  it learns when it is reached, as for any agent: its Inbox item (to its last setter while they manage, else
  the organization's owner) and the Audit tell them that period's spend, and the Audit which Job paused and
  whose, never what it says; they can let it spend more without reading it. Until a workspace has one Stem, what limits a Stem's trigger
  still names that trigger to other people in three places: the Audit rows of its budget or limit per Job
  (`budget.*`; to who manages the workspace, never to a Job of theirs, `listAudit`), the item of its budget or of Jobs held at their limit per Job (the workspace's default limit
  included), and, for a deleted trigger whose budget hasn't reset and none of whose Jobs remain (it never ran,
  or its person was deleted), the Budgets table and the other limits an item lists. A
  proposal's refusal quotes the amount of a Stem's budget, and a conversation its person shared tells its readers which
  budget it waits for. Another person's Stem's agent and
  triggers aren't found by the agent and trigger reads, nor its memory by `memory_read`; the Audit,
  which managers read, records a change of an Assistant's trigger (`trigger.*`) by its kind alone, with
  no trigger id, agent, name or settings count, so it names who changed a trigger of theirs and when, not which; a shared
  Job a person started reads their own Stem as another person's too, as only that Stem's own Jobs
  find it (`privateViewer`). The
  Budgets and Limits per Job tables list the reader's own Stem and its triggers, never another person's but for
  that deleted trigger. Prices list a harness's model, the models of the agents
  the reader sees and the prices the reader set, never another person's price on a model only their
  Stem uses (`harnessPrices`); a price's Audit row names its model only to the same readers, or to
  whoever set it (`listAudit`); a Job reads another person's private prices only as that person's
  own Stem, never as a shared Job they started (`privateViewer`). An agent proposes and applies a price
  only on a model its Job sees, checked in the write's transaction before the write, with the
  same refusal whether a price is set or not, so its refusals never tell another person's price
  (`platform/spending-proposals.ts`); a manager in Settings › Spending prices any model, as before. What a reached budget holds (`spending.waits`) names to a reader only
  the runs and triggers they may see; another person's chats and Assistant's work are only
  counted, as "other", and to a manager alone, and another's Assistant's waiting items are counted to anyone, which in a quiet
  workspace can tell that such work waits: we accept that for the same reason. From it, a person stops the Jobs a budget holds that are their
  own, and a manager any other but another person's conversation or what it consulted, their Stem's Jobs and their workflow
  runs, which they read; only managers drop waiting items. Each action acts on the ids its confirmation
  named, checked again under the runs' locks in its transaction, and never from a Job
  (`spending.stopJobs`, `spending.dropItems`). A top-up acts on the budget its form showed: from
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  its Inbox item, only while that item is open on its period; from a paused chat, only while the
  budget is still the period kind and amount the form showed, in the period it showed; never bound
  to nothing. Both are checked under the budget time zone's lock, which every spending setting's
  change takes exclusively, with the clock read again once the top-up's locks are held, so a top-up
  never lands across a budget change or a reset (`spending.topUp`). "Let them go on" reads each
  Job's limit under the same lock and never lowers one raised since it was shown. Agents with `configure` read the same figures through
  read-only tools (`spending_month`, `spending_agent`, `spending_trigger`, `spending_job`) as the person their Job runs for.
- **Workspace access to a job is checked against the current membership.** The job belongs to one workspace.
  Its organization owners can read it. Other organization members need an assignment to that workspace.
  Inside the workspace, one condition decides who reads a run (`readableRun`, `workspace/access.ts`, below). A job link allows inspection of an agent job the reader may read and the messages committed to its transcript,
  including a submitted message awaiting runner delivery. Editable queue entries stay owner-scoped. The server checks membership again
  before delivering subsequent stream events. Other procedures admit their caller through a gate: `member` or `manager` in the workspace
  the request names, `orgOwner` in the organization it names, or `signedIn` with a check of the resource itself. Runner credentials and job tokens retain
  their separate grants.
- **Pages are each person's; memory is the workspace's, but for each person's private one with an agent ([Agents](agents.md)).** A person's Home and pages, in each workspace, are theirs alone; their widgets show the workspace's tables, workflows and triggers, whoever made them. Every member reads and writes the workspace's memory, its tables' and its agents', and its writes record who made them.
- **A workspace's settings are its managers'; an agent has its person's rights.** Every member reads the workspace's settings; only its managers change the checkpoint and strict permissions, and only the organization's owner its files limit and its data retention (archived people, the Audit and run content). The Audit is read by managers. We decided an agent has the rights of the person it acts for, checked at each call: a Job a person started by hand, from a chat or by "Let Stem deal with it", passes a manager's procedure, such as reading the Audit (still limited to the Job's own tables' rows), only while that person manages the workspace; what a trigger, a schedule, a poll, an event or a consult fired acts for no one, whatever its agent (Stem's scheduled review included) and whoever wrote the trigger. What a manager's Job reads, it may repeat in its transcript. When that Job is the manager's conversation, no one else reads it; a Job they started by hand outside a conversation is read by the workspace's members: we accept it, as the manager chose to run it. What needs a proposal still needs one; when its procedure is a manager's, the item is made only while the person the Job acts for or the item's approver manages the workspace (a Job no person stands behind has only its approver). For the checkpoint and what the workspace may spend, only the item's approver counts ([Agents](agents.md)). Each person's push devices are theirs.
- **A workspace's plugins and marketplaces are its managers' to change.** Every member sees the plugins installed in the workspace, its marketplaces and what an update or a removal would ask; only its managers add, sync or remove a marketplace, and install, set up, update, resolve or remove a plugin. Each plugin's elements are looked up in the workspace that installed it, never by the person who did.
- **A profile is written only by its person, as the session of the moment.** `profile.update`
  and `profile.get` are for a signed-in person and never a Job's tool, and write only that
  person's own `user.description` (at most 1,000 characters, no text in the Audit row). Like
  every procedure, they act as the session the request carries, not the one a page was opened
  under: a person who signs in as someone else in another tab, with a page still open, saves
  to the account now signed in. Accepted: it gives no one access to anything they could not
  already write. Each time the profile dialog opens it shows only a text it read, successfully,
  for the person signed in then; a dialog left open while another account signs in elsewhere
  keeps what it showed until it is closed.
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
- **One owner per organization; a workspace's data is its members'.** Each person's pages and push devices are theirs alone, and who reads a run is above.
||||||| 018aaf210
- **One owner per organization; a workspace's data is its members'.** Each person's Assistant, pages, push devices and workflow runs are theirs alone.
=======
- **One owner per organization; a workspace's data is its members'.** Each person's Assistant, pages, push devices and conversations are theirs alone.
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
