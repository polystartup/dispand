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
- **Workspace membership management requires a signed-in person.** Organization owners and explicitly assigned workspace managers can inspect that workspace’s directory and remove explicit assignments. Removal preserves organization ownership and assignments in other workspaces. Roles are checked at use, with no lock: every request checks the caller's role live, and a directory write (an invitation, a removal, a runner registered or revoked for the workspace) checks it again inside its own transaction. A removal that commits while another manager's request is in flight doesn't undo that request: its writes stand, and the next request is refused. Runners are the workspace's: every member lists them, and only its managers register, rename, revoke or update one, whoever registered it; plugins and skills are installed natively on a runner only by the manager who registered it, since they run under its machine's account. Workflows are the workspace's: every member reads, edits, schedules, deletes and starts them; a run is its starter's (its schedule's runs, the workflow's creator's) and its chat, queue and stop stay with that person. A person's Inbox holds the Questions and Approvals addressed to them in the workspace they open, and its live count ends once their role there is gone. Agents are the workspace's: every member makes, changes and deletes them, with the workspace's harnesses, skill packages, tools and tables, whoever made those, and only its managers grant an agent a native plugin; each person's Assistant, and its chats, stay theirs. Triggers are their agent's: every member adds, changes and removes them, and starts the workspace's agents; the Jobs list shows the workspace's Jobs but other people's Assistant chats. Skill packages are the workspace's: every member makes, changes and deletes them, whoever made them. Tools are the workspace's: every member reads them, refreshes their actions, sets which run, and connects one by OAuth, or connects it again to another account, which shares that account with the whole workspace; a sign-in is finished only by the person who started it. A tool's address is shown to every member without its credentials: a credential goes in its headers or its OAuth sign-in, or in a query parameter whose name says it holds one (key, token, secret, password, auth, signature, credential, session), which is sealed with the URL, shown as a `${name}` template and never returned; a manager replaces it, nobody reads it back (`splitSecretUrl`). A user name and password in a tool's URL are refused. A secret in the URL's path isn't told apart and is shown to every member: put it in a header or such a query parameter instead. A URL saved before secrets were sealed is sealed once at server start, and its tool's own listing redacted; members may already have read it, and a server may have echoed it into saved settings, so rotate any credential that was ever in a tool's URL. Only managers add, change (URL, transport, headers, settings) or delete one. Harnesses are the workspace's: every member reads them and picks one for an agent, and only its managers create, change or delete one, set its limit, or list the models of a runner or of a key typed in the form.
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
  Assistant, its chats and Jobs go with them, through `dispand_person_deleted()`) and writes the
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
- **A person's Assistant, its triggers and its memory are theirs alone.** Other members neither see nor change them, and no Job of another person reads its memory. Its chats are runs like any other: the workspace reads them, and only their person goes on with them (below). We decided that no Job consults an Assistant, whoever runs it, whatever the asking agent's consult mode, since a consult's answer lands in a Job the workspace reads; an Assistant still consults other agents. The check runs when a consult opens and again when its answer is delivered. Accepted: a Stem's question becomes the input of the consulted agent's Job, which every member who reads that agent's Jobs sees, as for any consult; Stem consults every agent on its side by default (we decided Stem answers for the whole workspace), and none it isn't allowed to.
  Its spend is folded into the workspace's figures and never totalled apart to anyone else (each of its runs shows its own cost, as any run): Settings ›
  Spending names a person's Stem's spend and models only to that person, and the Stems' sum only
  once it covers at least three people besides the reader. In a smaller workspace the month's total
  less the rest still gives it by subtraction: we accept that, since spend isn't among what an
  Assistant keeps private (its triggers and memory). Among the limits on some work, another
  person's Stem's budget is only "another limit", except on that Stem's own runs, which say what
  holds them as any run does: whoever reads one already reads whose it is, what was said and its cost.
  Stem's row says how many people's Stems it holds now, naming none: in a workspace of two, that count tells a member whether the other
  person's Stem is held, which we accept for the same reason. Another person's Stem's agent and
  triggers aren't found by the agent and trigger reads, nor its memory by `memory_read`; the Audit,
  which managers read, records a change of an Assistant's trigger (`trigger.*`) by its kind alone, with
  no trigger id, agent, name or settings count, so it names who changed a trigger of theirs and when, not which; a shared
  Job a person started reads their own Stem as another person's too, as only that Stem's own Jobs
  find it (`privateViewer`). No Stem's trigger has a row of its own
  in the Budgets or Limits per Job tables. Prices list a harness's model, the models of the agents
  the reader sees and the prices the reader set, never another person's price on a model only their
  Stem uses (`harnessPrices`); a price's Audit row names its model only to the same readers, or to
  whoever set it (`listAudit`); a Job reads another person's private prices only as that person's
  own Stem, never as a shared Job they started (`privateViewer`). A Stem proposes and applies a price
  only on a model its person sees, checked in the write's transaction before the write, with the
  same refusal whether a price is set or not, so its refusals never tell another person's price
  (`platform/stem-spending.ts`); a manager in Settings › Spending prices any model, as before. What a reached budget holds (`spending.waits`) counts for a reader every run it
  holds, a trigger's Jobs under that trigger's name, whoever it is, and gives the ids of only those the reader may stop; the items that wait for another person's Assistant are only
  counted, as "other", which in a quiet workspace can tell that such work waits: we
  accept that for the same reason. From it, a person stops the Jobs a budget holds that are their
  own, and a manager any other but another person's chat or workflow run, which only that person
  stops; only managers drop waiting items. Each action acts on the ids its confirmation
  named, checked again under the runs' locks in its transaction, and never from a Job
  (`spending.stopJobs`, `spending.dropItems`). A top-up acts on the budget its form showed: from
  its Inbox item, only while that item is open on its period; from a paused chat, only while the
  budget is still the period kind and amount the form showed, in the period it showed; never bound
  to nothing. Both are checked under the budget time zone's lock, which every spending setting's
  change takes exclusively, with the clock read again once the top-up's locks are held, so a top-up
  never lands across a budget change or a reset (`spending.topUp`). "Let them go on" reads each
  Job's limit under the same lock and never lowers one raised since it was shown. Agents with `configure` read the same figures through
  read-only tools (`spending_month`, `spending_agent`, `spending_trigger`, `spending_job`) as the
  person their Job runs for, except that only that person's own Stem is told their Stem apart: the
  workspace reads any other agent's Job, so to it every Stem is another person's
  (`spending/procedures.ts`, `reader`).
- **Every run of a workspace is readable in it, and reading one opens no control.** A run (an agent's
  Job, a chat, a person's chat with their Assistant included, a workflow's run) is read by everyone who
  may open its workspace (`readableRun`, one condition; an agent's Job reads the other Jobs among them, through the
  tools its agent was given, [Agents](agents.md)): the definition it ran
  (what started it and its instructions then, a person's Assistant's trigger included), its steps and what each gave, its
  transcript as it streams, its artifacts, its cost and the limits that hold it, whoever started it, and lists name who did. A
  run of another workspace answers like one that doesn't exist, to a person, a Job or a shared link. What a reader doesn't get: the messages
  still queued in a chat, the items of a proposal (its addressee's, [Agents](agents.md)), a file
  held or queued and not sent yet, and a tool's result kept as a file, which only its person downloads. A file sent in a message is
  read with that message.
  Nothing that acts takes reading for a right. Only a run's person sends in it, changes its model,
  interrupts or stops it, edits, steers or drops its queue, goes on with it once it ended, and signs a tool in from its setup
  card. Its Questions and Approvals are answered by whoever each goes to. A manager may do three
  things to another person's: acknowledge its failure, stop a Job a budget holds (never a chat or a
  workflow run), and drop the items a budget holds back. A Job has none of these. Each of those checks it itself,
  and a procedure that takes the id of something of a run fails its test until it is listed with who may use it
  (`rpc/run-controls.test.ts`).
- **Workspace access to a job is checked against the current membership.** The job belongs to one workspace.
  Its organization owners can read it. Other organization members need an assignment to that workspace.
  A shared job link opens the run for them, with the messages committed to its transcript,
  including a submitted message awaiting runner delivery, and never its editable queue entries. The server checks membership again
  before delivering subsequent stream events. Other procedures admit their caller through a gate: `member` or `manager` in the workspace
  the request names, `orgOwner` in the organization it names, or `signedIn` with a check of the resource itself. Runner credentials and job tokens retain
  their separate grants.
- **Pages are each person's; memory is the workspace's.** A person's Home and pages, in each workspace, are theirs alone; their widgets show the workspace's tables, workflows and triggers (but other people's Assistants'), whoever made them. Every member reads and writes the workspace's memory, and its writes record who made them.
- **A workspace's settings are its managers'; an agent has its person's rights.** Every member reads the workspace's settings; only its managers change the checkpoint and strict permissions, and only the organization's owner its files limit and its data retention (archived people, the Audit and run content). The Audit is read by managers. We decided an agent has the rights of the person it acts for, checked at each call: a Job a person started by hand, or a person's Assistant (its scheduled review included), passes a manager's procedure, such as reading the Audit (still limited to the Job's own tables' rows), only while that person manages the workspace; what a trigger, a schedule, a poll, an event or a consult fired acts for no one, whoever wrote the trigger. What a manager's Job reads, it may repeat in its transcript, which the workspace's members read: we accept it, as the manager chose to run it. What needs a proposal still needs one; when its procedure is a manager's, the item is made only while the person the Job acts for or the item's approver manages the workspace (a Job no person stands behind has only its approver). The checkpoint is changed by no agent but a person's Stem, as an item that person approved while they manage the workspace ([Agents](agents.md)). Each person's push devices are theirs.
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
- **One owner per organization; a workspace's data is its members'.** Each person's Assistant, pages and push devices are theirs alone, and a run is its person's to act on.
