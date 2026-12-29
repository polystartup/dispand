# Authentication, gates, the server and deployment

- **Authentication and authorization:** Better Auth (email + password) at `/api/auth`. The
  organization has one owner; two-factor sign-in is each person's choice (Better Auth's `twoFactor` plugin; the flag
  `user.two_factor_enabled` and the table `two_factor`; what it holds to: `docs/security/browser.md`). An install may name identity providers (`createAuth`'s `providers`,
  Better Auth's `genericOAuth` and social providers; their ids and names are in `auth.status`), which a person links with `profile.linkProvider`, or as they make their account from an invitation (`invitation-provider.ts`). The owner invites the other people, as managers or members of
  a workspace (self-hosted installs have one workspace, migration 0109). Sign-up is disabled:
  the first-run screen calls `auth.setup`, which creates the owner only while no user exists. Route guards (`getAuthState` server function) send fresh installs
  to `/setup` and signed-out visitors to `/login`, with the page's path and search in
  `?redirect` (none for `/`): sign-in goes back there, only to a path of the app
  (`lib/return-path.ts`), else to `/`, which opens a new conversation. A shell's sign-in finishes its own navigation, so follows
  `?redirect` itself.
- **An install shared by several organizations** says so in the tenancy it gives `openDb` (`Tenancy.severalOrganizations`, read with
  `isSharedBySeveral(db)`): by default an install holds one. Its notification keys then stay in it
  ([workspace-archive.md](workspace-archive.md)).
- **Organization gate** (`workspace/gate.ts`): an install may refuse an organization for a
  while. The hook is `Tenancy.refusal(organizationId)`, given with the tenancy to
  `openDb(client, { tenancy })` and read with `refusalOf(db, organizationId)`. It is
  synchronous: it answers from what the install keeps in memory, is ready before `startApp` and
  never throws. It returns `{ key, link }` or undefined. `key` is a message key the install
  registered (`registerMessages`), else the refusal says `organization.refused`; `link` is an
  absolute `https:` URL or a same-origin path. With no hook (the default) nothing is refused and
  nothing is looked up for it. A refusal answers FORBIDDEN with
  `data: { key, link, organizationId }`, counted by `dispand.organization.refusals` (by where it
  was met) with an `organization.refused` span event. It is checked at use, only once the caller
  is admitted there, so a non-member still gets NOT_FOUND and learns nothing:
  - requests: `member` and `reader` (people and Jobs, so `manager` too), `orgOwner`, `inPlacedScope`
    (`jobs.get`, `jobs.def`, `runs.get`, `runs.access`, `artifacts.get`, `artifacts.consent`, `artifacts.setConsent`), `asManager` (the
    workspace's people and invitations), `asMember` (`GET /files/<id>` and the OAuth callback,
    which answer 403 with the sentence) and the five invitation procedures a recipient calls
    (joining is a write into the organization);
  - a Job's calls into Dispand, as tool errors: platform tools (`callPlatformTool`, before an
    approved proposal item is taken, so a refusal never uses one up), installed tools of runner
    sessions (`/mcp/job/tools`) and of cloud sessions, and its runner tools' files
    (`/mcp/job/files`, 403). Its token's listings (`tools/list` on `/mcp/job` and
    `/mcp/job/tools`) answer the refusal's sentence as a protocol error (`refuseListing`). Never
    as a refused token: a 401 sends an MCP client looking for a sign-in.
  - an AI host's connection: the consent page (`/connect`) offers no workspace of a refused
    organization and refuses a press into one, and `/mcp` answers its refusal to the grant's token.
  - a runner's chat file downloads (`GET /runner/attachments/<id>`): 403 with the sentence, before
    the file is looked up. A message handed to the runner just before the refusal reaches the CLI
    without its files, saying so.
  - Open, as they reach into no organization: `auth.*`, `workspace.mine`, `workspace.managed`,
    `profile.get`, `profile.update` (its Audit rows skip refused organizations),
    `push.unsubscribe`, Better Auth's routes and health. `workspace/gate.test.ts` calls every
    procedure into a refused organization and fails on one that answers but these and the next.
  - Open although it reads an organization: `workspace.contacts` gives a person their
    organizations' names and owners (name and address), refused ones included, so one with no
    workspace there still knows whom to ask.
  - Open by design: the runner's pairing, update, plugin and package downloads, and connection.
    A turn already running is not cut and keeps what it fetches; what would start or resume is
    held instead (background work, below).
  - Background work (`engine/`), held, never failed:
    - Slots (`engine/slots.ts`): `take` gives no free place to a step of a refused
      organization's harness, which queues instead (its class, from now); `hand` hands nothing
      on such a harness: its queue stays in order and its places stay free. A harness is one
      workspace's, so no other organization waits behind it.
    - `rootGoing` and `rootGoingLocked` answer false for a run of a refused organization, read
      through the run's workspace (a workflow run has no root): every path that would start,
      resume or deliver to a session holds the step as for a paused root (`hold`: its slot given
      back, its `pending_action` kept), a reconcile holds what it would deliver to a live
      session, and every answer or chat message is checked at its one send (its step's sender,
      `Delivery.inputs`, held once). The scope check that fails a Job (`lostScope`) doesn't ask the gate.
    - A workflow's Tool and Data steps, which run in the engine with no slot, are held the same
      way (`pending_action` start), and a consult a Job asks stays pending, its consulted Job
      not made, as for a paused root (`openConsult`).
    - The refusal is a required argument of `take`, `give`, `next`, `release`, `rootGoing` and
      `rootGoingLocked`, asked inside their transactions (the hook is synchronous); null when
      the install refuses none, and then nothing is looked up. Each refusal counts in
      `dispand.organization.refusals` (`work`). Settling an idle chat isn't held: it ends work.
    - Every scheduler tick, only when the install may refuse an organization, `Engine.redrain`
      hands the free places of harnesses with queued steps (`slots.next`), then wakes the held
      steps and hands over those that kept their slot to deliver or resume (`heldWork`: root
      going or none, not a person's pause, not a replaced session waiting for its former one),
      and opens the waiting consults, of the organizations allowed now, per workspace
      (`redrainScopes`). It runs before the tick's claims, and its failure is logged without
      holding them up. Work held while refused goes on within a tick of the install allowing it
      again, without a restart. Boot `recover` isn't filtered: its repairs run for every
      organization, and the checks above hold what they would start.
    - Checked where work is admitted: work admitted before the refusal comes goes on, as a turn
      already running does (a start being prepared, its memory or grant, is sent; a step being
      claimed runs). Not held, by design: runner events (they report work done), push
      notifications, the escalation sweep, idle-chat settling, and retention: the attachment and
      Audit sweeps and the nightly purge of archived people (`purgeArchivedPeople`), which delete
      what the organization's retention says to delete whether or not it may be used.
      A cloud session found running at boot is reconciled as lost and held to resume. A delivery
      held during a turn that then ends while refused goes at the session's next reconcile.
      Once allowed, until the next tick, a new start may take a free place ahead of a step
      queued while refused.
    - Scheduled work: the scheduler claims nothing of a refused organization, and loses nothing
      of it. Before a tick's claims, and only with a hook (`refuses`), `claimOrganizations` lists
      under SYSTEM the organizations with work due (from the listings `eachScope` uses), the hook
      is asked once for each, and each refused one counts once (`work`). The claims (schedules,
      schedule triggers, polls, events, deferred event fires and poll items) then take only rows
      of the organizations it allowed, through a predicate on the row's workspace
      (`scheduleWithin`, `triggerWithin`, `eventWithin`, `eventFireWithin`, `pollItemWithin` in
      `engine/discovery.ts`): work that fell due after the listing, in an organization it didn't
      name, waits for the next tick. So the hook never runs under the claims' row locks, and a
      refused organization's rows never take the batch from another's. They stay due, with no
      fire, Audit row or `refused` status, and once the organization is allowed again they are
      claimed as after downtime: a schedule and a schedule trigger fire once, for the latest time
      missed (`latestFireBetween` from `last_checked_at`); a poll runs once on the next tick, its
      `{{lastPoll}}` still its newest item's, so no item is skipped; events are matched in order,
      and deferred event fires and poll items start as their trigger's room allows. A poll
      already claimed (its walk, and those queued behind it on the same runner tool) goes on to
      its page cap.
  - streams (`questions.stream`, `rows.stream`, `runs.stream`): `inStreamScope` asks after
    `admit`, on open and before every event. While a stream waits with no event, `untilRefused`
    (`rpc/context.ts`) asks the hook alone (no read, nothing yielded) every
    `ORGANIZATION_RECHECK_MS` (30 s) and throws the refusal: the client gets a FORBIDDEN error
    event, not `done`, and the stream drops its subscription. Before sending it, the stream runs
    `admit` again, so someone removed while the stream was idle gets `admit`'s answer instead
    (the re-check reads nothing while allowed, so an idle stream ends for a removed person at
    its next event or refusal, not at the removal).
    With no hook, no timer runs. As on requests, the refusal comes after workspace admission and
    before per-row visibility: a member asking for a run of their workspace they can't read gets
    the refusal, not NOT_FOUND.
  - The page:
    - **Detector:** the page's link (`lib/api.ts`, `translateErrors`) notes every FORBIDDEN error
      carrying `data.link` and `data.organizationId` in a small store (`lib/organization-refusal.ts`),
      keyed by the organization the error names, never the tab's: a call sent before a switch can
      fail after it. It sees a call's failure and a stream's later error events, the returned
      iterator being wrapped (`mapEventIterator`), so those are translated too. Every other FORBIDDEN
      (a manager-only action, a limit) stays the caller's to show inline. The store lives in its own
      module, written only from the link, and is read with `useSyncExternalStore` (none on the
      server, so hydration matches).
    - **Full page:** while the tab's organization is refused, the `_app` layout renders a page in
      the shape of the sign-in card instead of the shell (`Shell`): the server's sentence (else
      `organization.refused`), the link as a plain `<a>` only when it is an https address or a path
      of this origin, "Try again", the workspace switcher slot and the account menu. The shell
      unmounts with its streams, polls and queries, so nothing keeps calling into the organization.
    - **Asking again:** "Try again" forgets the refusal once and the shell's calls ask anew; a switch
      to another workspace, and a reload, forget it too. Nothing re-asks on its own.
- **The workspace a sign-in opens** (`apps/web/src/lib/workspace.tsx`): the one the address names (`?w`), else the
  one the person last worked in, else the first they can open. The last one is saved with their account
  (`user.last_workspace_id`, through Better Auth's `updateUser`), so it follows them to any browser and device. A tab saves
  its own when the person opens it or comes back to it, never when it loads in the background. A sign-out names its
  workspace in a header and the server saves it in the request that ends the session (`createAuth`'s hook), so a
  save made before it, by another tab or device, loses. A save already in flight on the server when the sign-out is
  made could still win: we accept that, as it only picks which workspace opens. A failed save never stops the
  sign-out; the tabs it sends to the sign-in page drop theirs. It gives no access: it is only looked up in
  `workspace.mine`, so one they lost,
  or that is gone, is passed over.
- **Workspace hold** (`workspace/hold.ts`): the organization's owner may hold one workspace, for a move or for
  maintenance (`organization.holdWorkspace`, `organization.releaseWorkspace`; `workspaces.held_at`). Never a
  manager, a member, a Job or an agent's tool. Each writes its Audit row (`workspace.held`,
  `workspace.released`), once however often it is asked. A held workspace doesn't change.
  - **It gets ready first** (`organization.readyWorkspace`, `workspaces.readying_at`, `workspace/readying.ts`). No new Job starts: one made
    meanwhile waits, whatever made it, and a step queued for its first turn gets no place; no wait settles either (`dueWaits`), as it would wake its Job here. What runs goes on, for 10 minutes (`READY_MS`); then the
    owner waits again, stops it (`organization.stopAtWork`) or cancels (`organization.cancelReadying`), and what waited starts within a tick. The
    mark isn't exact, and needn't be: the hold itself checks. Nobody coming back to it, it ends by itself after 30 minutes (`READYING_MS`).
  - **Getting ready ends every session**, a chat's or a Job's, on a runner or run by Dispand (`Engine.endAtRest`, as it begins and on every tick). One in no turn, between a chat's turns or waiting
    for an answer, is told to end at once; one in its turn, as that turn's end is handled (`endStepAtRest`), so that no turn its CLI would start by itself follows. One that slips in before the end lands is cut with
    the session. A session whose step is over is told to end anyway; one whose step succeeded, whose last turn may go on after it handed in its outputs, only `READY_MS` after that, or as the owner stops what is at work. Each is told as any stop is (`Engine.stopSession`: the adapter's `stop`, in the session's write turn and its workspace's scope), and again on every tick while it is listed: its runner may have missed it. An ended chat says so in its history (`session-ended`), a Job writes `job.paused` with the reason `move`, and the
    step stays as it is, its question pending, with no session (`resume_after_session`, `ended`): its next message, or the answer to its last question, starts one that resumes the transcript, here after a cancel or a release, or where the workspace goes on.
    A turn of a step still going on after `READY_MS` is never ended silently: the owner waits, cancels, or stops it, which its Job says (`STOPPED_BY_MOVE`, `stopped-move` in its Audit). Once getting ready is cancelled or ends by itself, or the hold that followed is released, it says that it can be run again here (`moveCancelled`).
    `workLeft` names, for information only, the sessions known to have started something in the background: a call made with `run_in_background`.
  - **A hold never stops anything.** It is placed only when nothing is at work, checked in the transaction that places it, under the lock it takes alone
    (`refuseAtWork`); otherwise it is refused with what is (`workspace.atWork`, `data.atWork`: Jobs, sessions, runners, tools, polls, deliveries). A maintenance hold follows the same rule.
    It never ends a session either: ending them is a step of getting ready, never of the hold.
  - **A hold needs zero live sessions, as the runners report them** (`workspace/open-sessions.ts`), whatever a session does and whatever became of its step. Each is listed on its runner (`runners.open_sessions`) before its start goes, and leaves the list only
    when its runner says it is gone: `session-ended`, or a hello that doesn't list it. A result or an error says neither: a session whose step is over is told to end, and answers `session-ended`. A hello's list is added to the runner's, and replaces it only once every event the runner brought back is committed (`RunnerHub.catchUp`), never by a connection that ended meanwhile: before that, a Job that finished while the
    runner was away has no result yet. A session live at an upgrade is listed then; until that first settled hello the list is unknown (null), which blocks a hold. A session Dispand runs itself counts until its `cloud_sessions` row is `done`.
    - **On the container runner**, `session-ended` comes once the runtime confirms the session's containers gone, its worker's and its plugin and tool servers', with every process in them, after a start that failed too. The runner says hello only once what a previous run left is gone.
    - **A runner without containers** can't make sure that what its sessions started ended, and the server can't know that stopping it did: connected or not, it blocks every hold (`bare`), until it is marked gone.
    - **Nothing expires.** A runner that is away keeps its sessions listed and blocks a hold until it is back, or the owner marks it gone (`organization.markRunnerGone`): it is revoked, though harnesses use it. They stay on it, to move to another
      runner. That ends nothing still running on that machine; its token admits it nowhere, and nothing it says counts.
    - **Only the database decides.** Several processes may share it, each holding some runners' connections. A stop goes through the adapter, which such an install carries to the process that holds the runner, and so it does a revocation, which ends the
      runner's connection in the process that serves it (`RunnerHub.disconnect`). Whether a runner has a connection is only told (`away`), beside its sessions, which are what blocks: one still handing over what it brought back has one (`RunnerHub.isConnected`).
    - **After the hold**, the list takes nothing. A runner that connects is let in, told to end every session its hello lists, and heard no further: what it sends stays unacknowledged, and it sends it again after the release, which ends that connection within 30 seconds (`RunnerHub.released`).
  - **Every call that leaves the database is a row committed before it and closed after it**, and counts as at work while it is open. A hold refuses that write, or waits for it: none starts once a workspace is held, and none is under way as it is. A row
    a dead process left stops counting once it is older than the longest call:

    | What goes out | Its row | Stops counting after |
    | --- | --- | --- |
    | A tool's call: an agent's on a cloud or a runner's session, a workflow's Tool step, a trigger's check; a refresh of its tokens, a sign-in as it starts, or its code | `tools.open_calls`, an entry each (`openCall`, `closeCall`) | 10 minutes (`OPEN_CALL_MS`): a call has 5, a refresh 30 seconds |
    | A workflow's Tool step, besides its call | its `status` is `running`, since `started_at` | 10 minutes, the same |
    | A poll, all its pages | `polls.status` is `calling` | 30 minutes (`POLL_OPEN_MS`): 20 pages of a minute |
    | A cloud session's model call, a budget holding it or not | `spending_reservations`, with no `spending_id` when none does | 1 hour (`RESERVATION_TTL_MS`), as for its budget |
    | A push of an item, a failed Job or a note | `sending` on `push_deliveries`, `push_failure_deliveries`, `note_push_deliveries` | 1 minute (`SENDING_MS`): each is given up after 15 seconds |
    | An e-mail | `sending` on `email_sends`, cleared with what it said | 1 minute, the same |

  - **The database refuses every write into it.** Every table that belongs to a workspace has three triggers (insert, update,
    delete; migration `hold_triggers`). They take the workspace's advisory lock shared, for the transaction, then read the hold in a
    statement of their own, and refuse with SQLSTATE `P0D03`. A table that names no workspace finds it through its parent
    row; one already gone, in a cascade, passes. A test lists every table, and fails for one with neither its triggers nor its reason.
  - **Nothing gets between a write and the hold.** Holding and releasing take the same lock alone first (`lockHold`). So a hold
    waits for the writes under way, those that come meanwhile wait behind it, and a write either committed before the hold did or is
    refused. After 5 s it gives up, holding nothing, and the owner is told to try again (`workspace.holdBusy`). A
    transaction under `REPEATABLE READ` or `SERIALIZABLE` would read the hold as it was before the lock: it may write in no
    workspace. The two there are (`inSnapshot`, the list of conversations) are read-only.
  - **Several workspaces in one transaction** are locked in the order of their ids, everywhere: by the triggers within a statement, and first of
    all by a transaction that writes in several (`shareHolds`). Who is in the organization is no workspace's row: a transfer of its
    ownership, a member's removal and the purge of a deleted person take every lock of its workspaces, then read the holds, which stay so until they commit.
  - **Per statement, on the rows it changed**, not per row: on 100,000 rows inserted 500 at a time, that costs about 3%, and a check per row 37%.
  - **The exceptions**, each until its transaction ends: `pastHold`, for one workspace, whose `mark` lets it write the workspace's own row and
    its Audit, which is how a hold is placed and lifted, whose `tell` adds its members' notices of an export, and whose `delete` lets it delete the workspace whole; and the migrations' own transaction (`migrateDb`), so
    that a later one that rewrites rows never keeps the app from starting.
  - **No new right.** The functions run as the login that writes, none is `SECURITY DEFINER`, and the migration creates them with
    the triggers. An advisory lock and a setting of one's own need no grant. A login of its own for the tables of sign-ins, which can't read
    `connector_grants` or `workspaces`, still writes its tokens: there the token endpoint alone refuses, asking through the other login. A login that row security keeps from reading `workspaces` would find
    no hold: an adapter that adds it must let whoever writes in a workspace read its row.
  - **People** read it and get "is being moved" (`workspace.held`) for any change: `heldRefusal` turns the database's refusal into it, for
    every procedure at once (`rpc/context.ts`) and for what is no procedure. What reading moves on, an item of the Inbox or
    an Audit row of a use, is left as it is (`unlessHeld`). `refuseHeld` asks first only where no write would say so in time: an update asked of a runner, a new
    person's identity, which may be in another database, and who is in the organization, which changes who may do what in each workspace:
    taking a person out of it answers that the move must be cancelled first (`workspace.heldCancelMove`). A script's token is
    still revoked, its deletion passing the hold, without its Audit row (`endTokens`).
  - **What spans workspaces** leaves held ones out (`notHeld`), in the predicates its listings and its statements share: the
    tick's claims and sweeps, recovery, retention, the Audit's and the files' sweeps, phone notices, connected apps' sweeps. One held after a pass
    read it is refused with the whole batch, which runs once more, without it (`againUnlessHeld`). So one
    never fails the others' work. Its schedules, polls, events and deferred items stay due; a schedule then fires once, for its latest time. A
    change to the organization leaves no Audit row in it. The purge of a deleted person records them in every workspace of the organization, so it
    waits for the release.
  - **What a crash left under way** when its workspace is held, the time above being over, goes on as after a restart: a runner's event isn't acknowledged, its connection ends, it is
    refused with 423 until the release, and it says it again then; a cloud session's loop lets go, and says so in the log. Released, `released_at` has every tick for a minute recover
    the workspace (`Engine.redrainReleased`), then is cleared: on the row, so a restart in between loses nothing. A tool call claimed and not
    finished never runs again by itself: a Tool step fails with `engine.fail.toolRestarted`, a session is told that its call may or may not have run.
  - **No workspace's failure ends the process.** Work nobody waits for logs its failure (`Engine.keep`), a write refused while an answer streams is thrown to the call that streams it (`textStream`),
    and a rejection missed anywhere is logged by the server, which goes on (`keepServing`, `apps/web/src/server.ts`).
  - **A webhook's delivery** is checked, answered 202 and kept in `held_deliveries`, the one table of a workspace with no trigger of the hold: it
    is what waits outside it. Capped as ever, 256 KiB each and 100 waiting for each trigger, those from before the hold included; past that, 503, for its sender to send again.
    Until they are handed over, a delivery that comes after the release counts them too, and knows their ids. Released, they become their triggers' items on the next tick, in their order, once each (`replayDeliveries`), with their Audit rows. In a move's file they are items their triggers still wait for, so their Jobs start where the workspace goes on; one that comes
    after that file stays here, counted on every page (`workspace.held`, `late`).
  - **A connected app** whose token expires meanwhile gets 503 `temporarily_unavailable` with `Retry-After`, never `invalid_grant`, on which it would drop its sign-in: `oauth_access_token` and `oauth_refresh_token` have
    the triggers for an insert and an update, and the refresh token it holds still works after. Ending one always passes, a delete or an update that only revokes it or takes its browser session away: revoking an app and signing out work at once. Its grant's row follows after the release.
  - A tool's sign-in gets 403 and can be finished later.
  - Every page of it says so at its top, and that it gets ready (`HeldNotice`, which asks `workspace.held` every 30 seconds).
- **Automations hold** (`workspace/automations.ts`): a manager puts what starts by itself on hold, for as long as they
  want (`workspace.holdAutomations`, `workspace.releaseAutomations`; `workspaces.automations_held_at`, `automations_held_by`).
  Never a Job or an agent's tool. Each writes its Audit row, once however often it is asked.
  - Each trigger of the workspace counts as on hold itself (`automationsHeld`, `triggerOnHold` in `engine/discovery.ts`), so it meets
    the trigger hold's checks: a schedule isn't due, deferred items and changes aren't claimed, `Scheduler.room` is 0. A workflow's
    schedule and a table change aren't claimed either (`automationsNotHeld`, in `scheduleWithin` and `eventWithin`): they stay due. The
    slots and the engine don't ask, so chats, people's Jobs, consults and running Jobs go on, and nothing people change is refused.
  - Polls are still read: one that asks for recent items only would miss some after days. What they find is recorded and waits. A
    trigger with 1,000 items waiting (`MAX_HELD_POLL_ITEMS`) isn't claimed, nor its walk continued (`pollFull`): its cursor and its times
    stay, and it reads on from there once released.
  - A webhook trigger keeps its usual 100 deliveries waiting.
  - Released, the next tick's claims take what waited, as after a trigger's hold. `released_at` stays as it is: its re-drain treats what
    ran meanwhile as cut by a restart, and here nothing was. The two holds are apart: neither's release ends the other, and holding or
    releasing automations is refused while the workspace is held.
  - What waits, as "See what waits" lists it (`automationsWait`) and the banner counts it, up to 1,000 (`waitingCounted`, as every open
    page asks; it reads the 1,001 oldest changes at most, matched or not, and says "at least" when it reaches them): deferred items and
    changes of the triggers that are on, changes not matched yet that one of them watches, and schedules that missed a time, once each.
    A change is matched on release against the triggers as they are then. A private trigger's name reaches only who may open it.
- **Place gate** (`engine/places.ts`): a process that embeds Dispand beside others on one
  database passes a `PlaceGate` to `buildApp` (`gate`), and the engine asks it before working on a
  step's place (the runner connection its session is on, its cloud session, its Tool step's call):
  a start or a resume (`launch`, `resume`), a slot's hand-over or wake, an answer or a chat
  message (`flush`, `answer`, `message`), a narrowing of its session's permissions (`narrow`),
  each step of a runner's `reconcile`, a Tool step's call (`tool`, before its claim) and
  recovery's failing of a Tool step left running (`failTool`). A refusal writes nothing, not even
  a hold: what the work would have sent stays owed in its rows, for the place's holder to send. A
  refused narrowing alone writes: it stores the session's permissions (`step_runs.narrowed`), and
  the holder sends them at its next `Engine.deliver` of the step; until then the live session
  keeps what it had. Refusals are counted by `dispand.engine.gate_refusals` (by
  work). Without a gate (the default) nothing is asked and no path awaits anything more.
  `engine/place-sites.test.ts` lists every call to the adapter, the cloud runner and Tool steps,
  and every write of a session's delivery state, and fails on one that isn't classified as gated,
  holder-only, forwarded through the adapter, local, or a row write.
  The cloud runner asks the same gate (`drives`) at each entry (`start`, `send`, `steer`,
  `answer`, `interrupt`, `stop`, `resumeQueued`), for each session its `recover` finds, and before each try at
  ending a session that failed (as `recover`; refused, it leaves the session to its driver). A
  refused start, message or answer writes nothing and answers false, so the engine keeps it owed;
  a refused interrupt, steer or stop goes to `carry`, which runs it where the session is driven
  and returns that answer. Recovery returns a session this process drives already (its loop or a
  state change under way) as live, with no replay, and leaves one the gate refuses alone.
  Refusals are counted by `dispand.cloud.gate_refusals`; `cloud/cloud-gates.test.ts` fails on an
  entry that isn't classified or acts before asking. A carried stop that fails (the driving
  process died, or its answer never came) changes nothing the rows record: the step is stopped,
  so no new turn starts (`claimCloudTurn` reads it), and the driver ends the session and cuts its
  calls when it next delivers for the step. Until then the turn under way may go on: this window
  is accepted, as a stop that never reached a runner is today.
  The place's holder learns of such owed work from outside the engine, and runs
  `Engine.deliver(stepId)` for the step: from its rows, it does what `reconcile` does for a live
  session (ends the session of a step no longer active and cuts its Tool call, hands over or wakes
  what a slot was handed or held for, sends a start never written, narrows permissions and sends
  undelivered answers and chat messages). Each row goes once however often it runs: it is the
  step's one sender, whose passes run one at a time (a call made meanwhile runs it once more, and
  waits for at most that next pass), each row is read anew in its session's write turn, and a
  runner's numbers are written once per connection. A pass never waits for a runner's catch-up:
  it asks itself again once the session is decided. Public Dispand calls only its input section,
  for its own paths (`ask`).
  A runner's connection is a place too: `buildApp` takes a `runnerAdmission`, which the hub asks
  after a connection's token and protocol checks, right before the upgrade (with the runner's id
  and its token's stored hash); a refusal answers 503 (`dispand.runner.connections`,
  `not-admitted`), and the runner retries within a second, each time. Once admitted, the hub
  reads the runner's `last_seq` again: the process that held it before may have handled more.
  `RunnerHub.handOff` ends the runner's connection (close 4002, after which the runner dials
  again within a second) without refusing the runner (as a new connection
  replacing it does, unlike `disconnect`, which refuses it until the process stops), resolves
  once the message it was handling is handled, and makes its next connection start from the
  database's `last_seq`. Public Dispand never hands off.
  The runners' update states (`RunnerHub.updates`, `UpdateStates`) are this process's own by
  default (`RunnerUpdates`, synchronous); their three callers (the runner's update poll, the
  runner list and the update request) await each answer, so such a process may keep them where
  every process reads them.
  Attachment files' bytes go through a file store (`data/file-store.ts`), by default local disk
  at `DISPAND_FILES_DIR`; processes on several hosts give `buildApp` a `files` they all reach.
- **Web server settings** (read only in `apps/web/src/server/config.ts`; the mode comes from the build,
  never from NODE_ENV; `createAuth` sets every option Better Auth would default from NODE_ENV): `DATABASE_URL` (required), `BETTER_AUTH_SECRET`,
  `BETTER_AUTH_URL` (public URL of the app), `DISPAND_SETUP_CODE` (first-run code, 16+ characters; `auth.setup` throttles wrong ones per address and in all), `DISPAND_SECRET_KEY` (32 bytes in base64, the secret box's key; rotated with the optional `DISPAND_SECRET_KEY_PREVIOUS`, which only opens what it sealed while each start seals that again under the current key, `secrets-reseal.ts`. Processes sharing one database swap the keys on each, then drop the previous key only once a start made after every process runs the new settings logs `secrets.reseal done`: a process still on the old settings keeps sealing under the old key. The pass reads workspace rows per workspace and push devices per person, through `eachScope`, and the install's VAPID key in the start-up scope: a database adapter that refuses that read or write gets it counted as failed, so the log never says done) and `DISPAND_FILES_DIR` (attachments): required in a production build, fixed dev defaults
  otherwise. All are read from the environment; `deploy/compose.yaml` fills them from the
  `DISPAND_*` variables listed in `docs/user/self-hosting/configuration.md`. `/api/rpc` demands the oRPC CSRF header (`x-csrf-token: orpc`, added by the client
  link), which cross-origin forms cannot send.
- **Class names:** the design tokens are Tailwind classes through `tokens.css`'s `@theme`
  (`src/styles.css` is Tailwind's entry). A class name Tailwind doesn't know, in a `className`,
  a `cn()` or `cva()` call or a variable named `className`, fails lint
  (`better-tailwindcss/no-unknown-classes`); one kept in another constant isn't checked.
  `.oxlintrc.json` lists the few it allows (plain CSS of `styles.css`, and the names React
  Flow and the dashboard's drag handle look for).
- **Build and migrations:** the web build leaves `@dispand/domain` external (its message
  catalogs apart), so an entry that imports both gets one domain module, and the domain finds
  its own migrations and skill files. It runs from the domain's packed form (compiled `dist`):
  the image unpacks the `pnpm pack` tarballs of the domain and the runner protocol over their
  deployed copies. PGlite stays external too (it loads wasm and data files next to its own code).
- **Package:** `@dispand/web` packs (`pnpm pack`, after `pnpm build`) the server bundle, the
  client files and `server.ts`; its root is `dist/server/server.js`, with its declarations
  (`dist/types`, emitted by `tsc` on pack). With the packed domain and runner protocol it
  installs outside the repository, and an entry there compiles under `strict` with no shim
  (`apps/web/package-check/check.sh` checks it on PostgreSQL, in CI too). The packages stay `private`: nothing publishes them.
- **Design** uses the tokens in `apps/web/src/styles/tokens.css` with self-hosted Hanken Grotesk
  for reading and Sora for headings. The workspace background picks up the wordmark's spectrum
  around its edges. Light and dark follow the system. The user menu stores an
  override in `localStorage`, applied as `data-theme` on the root before first paint. Tailwind's
  `dark:` follows the same choice (`@custom-variant dark` in `apps/web/src/styles.css`).
- **Production entry:** `node server.ts` in the deployed tree (the image; `PORT`, default 3000,
  and `HOST`, read by `loadServerConfig` like the other settings) calls `serve` from the custom
  server entry `src/server.ts`: a srvx Node server for `dist/client` and the Start handler, with
  request bodies capped at 1 MiB, 11 MiB for `/api/rpc/files/upload`, `/api/rpc/skills/create`
  and `/api/rpc/skills/update` (413 when announced larger, 411 without a length), the runner
  hub's upgrade, and on SIGINT/SIGTERM the runners' sockets, the server, then the app closed.
  Without an app given, it starts its own right after listening (`startOwnApp`), not at the first
  request: the migrations, recovery and the scheduler run at boot, and a start that fails (the
  database not up yet) is tried again every 5 s, and by any request meanwhile. When another process
  holds the database (`DatabaseLocked`: at boot, or once this one's lock is lost with its
  connection, as another may take it then), it logs `another Dispand process runs on this database: this
  one stops` and exits at once with code 1, whether its app runs, starts or waits to start again,
  for its supervisor to start it again: a graceful stop would wait for work its engine goes on
  with meanwhile.
  The hub and the routes share one `getApp()`. In dev, `vite-plugin-hub.ts` hands `/runner/ws` upgrades on
  Vite's server to the same hub.
- **App startup** (`src/server/app.ts`): `buildApp(db, config)` constructs the app around an
  open, migrated database (auth, the hub, the engine, the scheduler, the push sender, one of each
  per app) without starting anything; `startApp(app)` then syncs the platform skills, reseals tool headers, settles overdue idle chats, recovers the engine, starts the scheduler, the hourly sweep
  and the push sender, in that order. `getApp()` first holds `DATABASE_URL`'s database for the
  process (`lockDatabase`, `db/client.ts`): a session advisory lock (key 28263442198654564,
  "dispand" in ASCII, past the 32-bit `hashtext` keys the transaction locks take) on a connection
  of its own, outside the pool, with `idle_session_timeout` off and TCP keepalive at both ends
  (PostgreSQL gives up on a silent process within 15 s, the process on a silent server within
  about 20 s: a lost host or a failover ends it like a restart, and the lock is free by the time
  the process's successor starts), so one process per database runs the engine and a second gets
  `DatabaseLocked` before migrating anything; nothing is taken on PGlite. It then opens and
  migrates the database, builds and starts once per process; a failed start keeps the lock and is
  retried on the same built app, so its engine stays the one driving the cloud sessions its
  recovery took up, and `closeApp` releases the lock once the database is closed. A lock lost
  with its connection (a PostgreSQL restart, `pg_terminate_backend`, a silent server) isn't taken
  again: another process may hold it at once while this one's engine still writes through its
  pool, so the lock's `refused` settles (Production entry: the process ends) and from then on a start fails with `DatabaseLocked` (the lock's `refusal`)
  before it migrates, and again before `startApp`. `buildApp` and `startApp` take no lock: an entry that runs several
  processes on one database guards them with its `gate` and `runnerAdmission` instead. Another entry with its own
  database and startup starts telemetry (`startTelemetry`) before opening its database, builds
  its app and hands it to `serve` (or `setApp`) before taking requests (`src/server.ts` exports
  them, with `loadServerConfig` and `closeApp`);
  the routes and the hub then use it. Only the app (started, and built) and its lock stay on
  `globalThis`, so dev reloads reuse them.
- **MCP for AI hosts** (`/mcp`, `packages/domain/src/connector/mcp.ts`): Dispand's MCP server for hosts such as
  Claude, on the MCP server SDK, stateless, answering MCP 2026-07-28 (the SDK refuses a request whose `Mcp-Method` or
  `Mcp-Name` header differs from its body) and 2025-11-25. Only a valid connector token gets past its sign-in gate, which
  reads the headers only. Any other request (no bearer, a bearer not shaped `dc_`, which is never
  looked up, or an unknown one) gets a 401 whose `WWW-Authenticate` names the protected resource metadata
  (`/.well-known/oauth-protected-resource/mcp`, RFC 9728: the resource, the issuer `<BETTER_AUTH_URL>/api/auth`, the
  scope `offline_access`), both built from `BETTER_AUTH_URL`, never the request's host. Those answers are counted per
  address (`X-Real-IP`, an IPv6 /64) or per vendor range in the app's `rateLimits` (`buildApp`'s `rateLimitStorage`,
  which an edition running several processes shares, or this process's memory), a 429 past them. A body past 1.25 MiB
  is refused before it is parsed (`server.ts`, and the SDK again). Spans carry the method and the outcome; the counter
  `dispand.connector.requests` the outcome.
- **Connector grants and tokens** (`packages/domain/src/connector/grants.ts`): a grant (`connector_grants`) binds one
  person, organization, workspace and client (its `client_id` URL), under the label Dispand gave the client. The tokens
  are the OAuth provider plugin's (its seven tables, `oauth_*`, beside Better Auth's), stored hashed (SHA-256 of the
  token without its `dc_` prefix), each naming its grant in `reference_id`. The gate's check reads, on every request:
  the access token unrevoked, unexpired, bound to this `/mcp` alone and, when issued in a browser session, that session
  live; its grant not ended, of the token's person and client; a live refresh token of the grant (unrevoked and
  unexpired, or rotated within the minute, since the plugin revokes the old one before it writes the new); and the
  person's role in the workspace (`authorize()`). A grant with no refresh token left, or whose person lost the
  workspace, is ended on the way; every refusal is the same 401. A grant is pending until its code is exchanged: it has
  no token, so nothing reaches it. **One end path** (`endGrant`) ends a grant for good: it marks it ended with its
  reason and its `connector.revoked` row, then deletes its tokens (deleted, not revoked: a revoked refresh token
  presented again would be a reuse, which ends every grant of that client and person). Past the gate the tools act for
  the grant, in its scope; while the install refuses its organization, a call is a tool error. The one tool so far,
  `stem_start`, names the person and the workspace. Spans and the counter `dispand.connector.tool_calls` carry the
  tool's name and outcome; `dispand.connector.grants_ended` counts ends by known label (else `other`) and reason.
- **Authorization server** (`packages/domain/src/connector/provider.ts`, `oauth.ts`): Better Auth's OAuth provider
  plugin with CIMD (`@better-auth/oauth-provider`, `@better-auth/cimd`), issuer `<BETTER_AUTH_URL>/api/auth`, its
  metadata at `/.well-known/oauth-authorization-server/api/auth` (RFC 8414's path insertion). Clients are known only
  by their Client ID Metadata Document: nobody registers, creates or lists clients. Hosts are public clients (`none`,
  PKCE S256): a host keeps no secret, and listing `private_key_jwt` makes Claude present a second, confidential
  document. The only scope is `offline_access`, which Claude asks for only when listed and which gets the refresh
  token; Dispand serves no identity (no `openid`, ID token or UserInfo). The metadata route writes out only those
  fields, as the plugin's own document lists more. `connectorAuthHandler` fronts Better Auth's routes: of the
  plugin's paths only `/oauth2/token` and `/oauth2/revoke` are served, form-encoded, for a stored client; authorize
  and consent are Dispand's own (below), and the metadata's `authorization_endpoint` is `/connect/authorize`. Access tokens (`dc_`) live an hour; refresh tokens (`dcr_`) rotate,
  and the rotated-out one presented again within a minute gets the same new pair. Presented after that, the plugin
  deletes every token of that client and person, and the glue ends each of their open grants (`reuse`); a refresh
  token the client revokes ends its grant (`client`). An hourly pass (`sweepGrants`) ends a grant past a code's
  lifetime with no live refresh token: `never-exchanged` if it never had one, else `expired`. (A grant whose tokens the plugin deleted for a reuse, should the glue not have run, ends there as `never-exchanged`.) The plugin's hooks would resume a signed authorization from any route whose body carries `oauth_query`, and after any sign-in: Dispand keeps the first for its consent only and drops the second. A client's document is
  fetched for a signed-in person or a client already stored, never from the install's own host, through the
  plugin's Node transport (no private address, no redirect). The span `connector.oauth` and the counter
  `dispand.connector.oauth_requests` carry the endpoint and the outcome.
- **Connect** (`packages/domain/src/connector/connect.ts`, routes under `apps/web/src/routes/connect/`):
  `/connect/authorize` checks the request's shape and keeps it, sealed with the server's secret box, in a cookie named
  by a random handle (`dispand_connect_<handle>`, `Path=/connect`, an hour, the newest three per browser), then goes
  to `/connect/<handle>`. The page reads the request through `/connect/request/<handle>`: signed out, it signs in
  there; signed in, the plugin's authorize runs server-side to fetch the client's document and match its redirect,
  and the page shows the client, where it sends the person back and the workspaces they may open. Connect and Cancel
  are a same-origin `fetch` POST (the page's CSP posts no form elsewhere): Cancel has the plugin answer
  `access_denied`; Connect makes the grant `cg_<handle>` with its `connector.granted` row, has the plugin's consent
  issue the code inside `connecting` so it carries the grant, deletes the consent record the plugin keeps, and the
  browser follows the URL it answers. The span `connector.connect` and the counter `dispand.connector.grants_made`
  record the press; `/connect` requests make no HTTP span, as their URLs carry the request and its handle.
- **Connected apps** (`packages/domain/src/connector/apps.ts`, `connectedApps.list` and `.disconnect`): the person's
  open grants in each workspace they may open, and for a manager the current workspace's others, each listed only
  while it holds a live refresh token. "Last used" is the newest access token's time: a host gets one only when it
  calls, so no call writes. Disconnect is the person's for their own grant anywhere, and a manager's for the current
  workspace's; it ends the grant through `endGrant` (`person` or `manager`).
- **Access tokens** (`packages/domain/src/tokens/`, `accessTokens.create`, `.list` and `.revoke`): a person's own
  credentials for scripts, `dpt_` and 32 random bytes in base64url, for one workspace, some read groups (`jobs`, `rows`,
  `audit`, `usage`) and 30, 90 or 365 days. `access_tokens` keeps the SHA-256 of the token and its first 8 characters; the
  token is returned once, by the call that makes it. `.list` and `.revoke` admit a Read-only person, for their own tokens; `.create` doesn't. `findAccessToken` resolves one for the read API
  (below): a bearer of another shape makes no query, the person's role is read at each use (`audit` and `usage` are left out while they don't manage the workspace), and the last use is written at most
  once a minute. `endTokens` is the one end path, deleting the row with its Audit row.
- **Read API** (`/api/v1`, `packages/domain/src/api/`): `@orpc/openapi`'s `OpenAPIHandler` over a router of its own
  (`router.ts`), for access tokens only. A call is made with `api(group)` (`gate.ts`), which carries its gate, and runs
  the read the app's procedure runs (`visibleJobs`, `listTables`, `listRows`, `auditPage`, `auditDays`, `workspaceUsage`)
  through an output schema. `OpenAPIGenerator` makes `/api/v1/openapi.json` from the same schemas, with Zod's own JSON Schema.
  Calls are counted per token in the app's `rateLimits`, as `/mcp`'s are. The spans `api.<call>` carry the group, the
  person and how the call ended; the counter `dispand.api.calls` the group and what the gate said.
- **Health** (`GET /api/health`, `src/server/health.ts`): 200 once the app started and the
  database answers and, in a process whose scheduler runs, while a tick completed in the last 5
  minutes (`Scheduler.sinceTick`: a failed tick, one of whose claims failed included, doesn't count, the poll walks a tick began don't
  hold it, and the scheduler's start counts as one, so the first tick has as long); 503
  otherwise. The body is `ok`, `ok: last scheduler tick <n> s ago`, `stale: last scheduler tick
  <n> s ago` or `unavailable`, never an error's words, and the check makes no span or log;
  Compose's healthcheck and the image's smoke checks read only the status.
- **System page** (`/settings/system`, `system.status` in `workspace/system.ts`): what a
  workspace's managers check when something seems wrong, read-only, behind `manager` and in the
  request's workspace only. It shows the workspace's runners (online, outdated or offline, as
  `runners.list` decides, with the protocol each last connected with against the server's
  `PROTOCOL_VERSION`), how long ago this process's scheduler completed a tick (`sinceTick`, stale
  past `STALE_TICK_MS` as for health; none in a process that runs no scheduler), and the enabled
  poll triggers whose latest poll that ended failed, with its stored message. The tick's age is the only install-wide fact
  on it, and health already tells it to anyone. Online and the tick are the answering process's
  view. It reads only what exists: the model calls' error rate isn't stored per call, so it is
  read from telemetry (`dispand.model.calls`).
- **Upgrades:** every entry hands the raw request, synchronously, to `upgradeRunner`
  (`@dispand/domain/upgrade`), the one guarded way in: it puts an error listener on the
  socket before anything waits, and `RunnerHub.handleUpgrade` parses the target safely (400 if
  it doesn't parse, 404 if it isn't `/runner/ws`) and gives every WebSocket an error listener.
  Entries don't parse URLs or touch the socket (`upgrade-entries.test.ts` scans them).
- **Deployment:** the Docker image is published to GHCR (`ghcr.io/polystartup/dispand`), and
  `deploy/compose.yaml` is the reference Compose project (the app and PostgreSQL, named volumes;
  `docs/user/self-hosting/reverse-proxy.md`). HTTPS is done by the operator's reverse proxy, which forwards to the app's
  published port 3000, must set `X-Real-IP` and must support WebSockets on `/runner/ws`; nothing
  else may reach that port.
- **Decisions:**
  - Skills from other catalogs come only through Git repositories and `.well-known` skill sites
    Mastra has no skills catalog or API of its own: its loader lives inside
    the framework, and its Agent Builder browses skills.sh. The skills.sh API needs a Vercel OIDC
    token, so an app deployed off Vercel can't call it. Most skills.sh entries are GitHub
    repositories, which can be added directly.
  - TypeScript 6, not 7: dependency-cruiser refuses TypeScript 7.0 (it takes 7.1), and 15 files (14
    tests and `test-support-source.ts`) import TypeScript's classic compiler API, which 7 moves
    under `typescript/unstable/*`. Revisit when 7.1 is out. The lint doesn't hold it back: Oxlint's
    type-aware rules bring their own TypeScript 7 checker ([Linting](linting.md)).
  - Better Auth reads only `x-real-ip` for the client IP (rate limiting): the reverse proxy in
    front of the app sets it to the peer it saw, and only that proxy may reach the app's port.
    `auth.setup` is an oRPC procedure, which Better Auth's throttle doesn't see: it counts wrong
    codes itself, by the address Better Auth's `getIP` gives with the same options.
  - `routeTree.gen.ts` is committed so `typecheck` works before `build`.

