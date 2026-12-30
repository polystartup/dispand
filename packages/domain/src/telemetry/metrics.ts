// Every metric instrument, with the only attributes it may carry. An instrument is created with
// `meter(...)` under one of these names; any attribute not listed here is dropped by its view.
export const METRICS = {
  "dispand.permissions.remembered": ["dispand.permission.scope", "dispand.answer.decision", "dispand.result"],
  "dispand.runner.command_lists": ["dispand.result"],
  "dispand.runner.model_lists": ["dispand.result"],
  "dispand.runner.drain_holds": ["dispand.result"],
  // A watch of a session's Browser (`runners/browser-views.ts`): started, refused here (unavailable), or ended by its runner's side. Never a frame.
  "dispand.browser.watches": ["dispand.result"],
  "dispand.runner.drain_pauses": [],
  // A grant check a runner sent while personal execution is off (`runners/hub.ts`): its message type.
  "dispand.runner.personal_refusals": ["dispand.message.type"],
  "dispand.runner.personal_limits": ["dispand.result"],
  // Personal subscriptions (`runners/subscriptions.ts`): a challenge started, a confirmation that bound (ok) or bound nothing (refused), and an enrollment ended, by why.
  "dispand.runner.enrollment_challenges": [],
  "dispand.runner.enrollments": ["dispand.result"],
  "dispand.runner.pairings": ["dispand.result"],
  "dispand.runner.subscriptions_ended": ["dispand.subscription.end"],
  // An enrollment's login reported as needing a new sign-in on its runner (needed), or renewing again (ok).
  "dispand.runner.subscription_sign_ins": ["dispand.result"],
  // Personal actions (`runners/grants.ts`): a grant issued or the action paused at its start, a relay's check (ok or denied), grants ended by why, and pauses by why.
  // A "Match tags" step's choice (`models/resolve.ts`): chosen, waiting (every candidate busy, offline or signing in), held by a budget, or no match; who pays and the model's class.
  "dispand.model_rule.resolved": ["dispand.result", "dispand.billing.kind", "dispand.model.class"],
  "dispand.personal.grants": ["dispand.result"],
  "dispand.personal.grant_checks": ["dispand.result"],
  "dispand.personal.moves": ["dispand.result"],
  "dispand.personal.grants_ended": ["dispand.grant.end"],
  "dispand.personal.pauses": ["dispand.pause.reason"],
  // Another person's answer to a personal action: awaiting its subscriber's consent, consent given, or refused (nothing of theirs to consent to).
  "dispand.personal.consents": ["dispand.result"],
  // A personal chat's worker held back: its last worker's turn left owed the input it was started for (`Engine.workerSpent`).
  "dispand.personal.workers_held": [],
  // A runner's fetch of a plugin runner tool's files (`plugins/runner-servers.ts`): sent, or not-found.
  "dispand.runner.plugin_files": ["dispand.result"],
  // A Job's read of a file (`platform/files-read.ts`): ok (a model call carries it), cli (its runner copied it), not-found, no-session, old-runner, refused or unreached.
  "dispand.files.read": ["dispand.result"],
  // A Job's request to the Git gateway (`git/gateway.ts`): ok, refused, not-opened, limit, busy, host-refused, host-failed or cut.
  "dispand.git.requests": ["dispand.result"],
  // The bytes the Git gateway streamed a Job: ok, or cut at a limit or by its end.
  "dispand.git.bytes": ["dispand.result"],
  // A look at GitHub after its answer to publish_branch or queue_merge was lost (`git/look.ts`, `git/merge.ts`): landed or unknown for a push or a merge, found or unknown for a pull request.
  "dispand.git.looks": ["dispand.result"],
  // A queue_merge call (`git/merge.ts`): queued, merged, refused, retargeted, unread or lost.
  "dispand.git.merges": ["dispand.result"],
  // A queue_merge card's read of its pull request (`git/card.ts`): read, shared (within the minute, no read), or unread.
  "dispand.git.merge_card_reads": ["dispand.result"],
  // An approve_pull_request call (`git/approve.ts`): approved, refused or lost.
  "dispand.git.approvals": ["dispand.result"],
  // A wait_for_pull_request call (`git/pull-wait.ts`): waiting, already (nothing to wait for), refused, invalid, full or not-here.
  "dispand.git.pull_waits": ["dispand.result"],
  // A look at a pull request a Job waits for (`Engine.lookPullRequests`): passed, failed, waiting, closed or refused.
  "dispand.git.pull_looks": ["dispand.result"],
  // A read of GitHub's checks for a Done when check (`engine/runner-check.ts`): passed, failed, waiting, moved, refused, or late (past its time, not read).
  "dispand.checks.github": ["dispand.result"],
  // A Word or Excel file opened by the reader (`data/office.ts`): ok, not-office, protected, old-format, too-complex, unreadable, not-started or busy, and for one sheet no-sheet, too-many-rows or too-many-columns; its kind, when known.
  "dispand.office.read": ["dispand.result", "dispand.office.kind"],
  // A table's file read for search (`data/file-text.ts`): ok, cut, none, unreadable or too-large (a PDF or Office file past its reader's limits included); text, pdf, word, excel, image or other, `office` when its reader couldn't tell which. A busy reader's is no read: it throws.
  "dispand.files.extracted": ["dispand.result", "dispand.office.kind"],
  // A Job's search of its tables' documents (`platform/files-search.ts`): ok, none, unsearchable (no word to look for) or failed.
  "dispand.files.searched": ["dispand.result"],
  // A Job's file handed over in its chat (`platform/files-save.ts`): ok, invalid, not-found, refused (a limit) or failed.
  "dispand.files.saved": ["dispand.result"],
  // A runner's copy of a file a session's agent read into its run folder (`files.fetch`): ok, refused or failed.
  "dispand.runner.file_fetches": ["dispand.result"],
  "dispand.runner.session_narrows": ["dispand.result"],
  // A file a runner handed back from a session's run folder (`files.send`): ok, refused or failed.
  "dispand.runner.file_sends": ["dispand.result"],
  // A "Done when" check a runner ran on a commit (`runners/hub.ts`): passed, failed, refused (it couldn't run) or lost.
  "dispand.runner.checks": ["dispand.result"],
  "dispand.runner.check_stops": ["dispand.result"],
  "dispand.rpc.duration": ["rpc.method", "dispand.result"],
  // A call to the read API (`api/gate.ts`), by the read group it needs and what the gate said: let in (`ok`, whatever the read then found), `unauthorized`, `forbidden` or `limited`.
  "dispand.api.calls": ["dispand.api.group", "dispand.result"],
  // A use of an organization its install refuses (`workspace/gate.ts`), by where it was met: a request, a stream, a Job's call, background work.
  "dispand.organization.refusals": ["dispand.refusal.path"],
  // An owner's confirmation of who they are (`exports/confirm.ts`): ok, refused (a wrong password) or limited.
  "dispand.workspace.confirmations": ["dispand.result"],
  // An export of a workspace (`exports/start.ts`): what for, and whether it was read to its end (ok), failed, or was left.
  "dispand.workspace.exports": ["dispand.export.purpose", "dispand.result"],
  // An import of a workspace (`imports/start.ts`): a part that arrived, the review of the whole file or its load, and whether it was taken (ok), refused or failed.
  "dispand.workspace.imports": ["dispand.import.step", "dispand.result"],
  // Work on a step's place the engine's gate refused (`engine/places.ts`), by what it was.
  "dispand.engine.gate_refusals": ["dispand.gate.work"],
  // A step of a run that had ended, closed because nothing would let it go on (`Engine.closeEnded`).
  "dispand.engine.ended_steps": [],
  "dispand.scheduler.ticks": [],
  "dispand.scheduler.fires": ["dispand.fire.kind", "dispand.fire.result"],
  "dispand.scheduler.lag": ["dispand.fire.kind"],
  // An outbox row appended: a table's row write (`table`) or a Question's or an Approval's (`interaction`).
  "dispand.events.recorded": ["dispand.event.kind", "dispand.event.operation"],
  // Rows an import of a CSV or Excel file added (`rows.import`).
  "dispand.rows.imported": [],
  // A Job event not recorded: its run is in a conversation that isn't shared (`engine/jobs-events.ts`).
  "dispand.events.skipped": ["dispand.event.operation"],
  // An agent its owner opened (`agents/access.ts`): `workspace`.
  "dispand.agent.access": ["dispand.agent.access"],
  // An agent made from another's configuration (`agents/copy.ts`).
  "dispand.agent.copies": [],
  // An agent unlinked from the plugin whose template it followed (`agents/template.ts`).
  "dispand.agent.unlinks": [],
  "dispand.agent.from_template": ["dispand.agent.access"],
  // What a private conversation read for the first time of its person's others with the same agent (`workspace/private-reads.ts`), by kind, never which.
  "dispand.conversation.reads": ["dispand.read.kind"],
  // A request to share a conversation or to stop (`workflows/sharing.ts`): what it asked, and whether it changed anything.
  "dispand.conversation.sharings": ["dispand.share.asked", "dispand.result"],
  "dispand.polls": ["dispand.tool.kind", "dispand.result"],
  // A call to a webhook URL (`triggers/webhooks.ts`), by what it came to, and its body's size in bytes.
  "dispand.webhook.deliveries": ["dispand.result"],
  "dispand.webhook.bytes": [],
  // Deliveries kept while their workspace was held, handed to their triggers once it was released.
  "dispand.webhook.replayed": [],
  "dispand.poll.items": ["dispand.tool.kind"],
  // A poll item handed back for another Job after its Job failed transiently (`engine/poll-retry.ts`).
  "dispand.poll.items_retried": [],
  "dispand.poll.duration": ["dispand.tool.kind", "dispand.result"],
  "dispand.poll.walks": ["dispand.tool.kind", "dispand.result"],
  "dispand.poll.walk.pages": ["dispand.tool.kind", "dispand.result"],
  "dispand.runs.created": ["dispand.run.source", "dispand.run.trigger"],
  "dispand.runs.finished": ["dispand.run.source", "dispand.run.status"],
  "dispand.run.duration": ["dispand.run.source", "dispand.run.status"],
  "dispand.harness.events": ["dispand.event.type"],
  // Work on a cloud session its runner's gate refused (`cloud/runner.ts`), by entry.
  "dispand.cloud.gate_refusals": ["dispand.gate.work"],
  "dispand.questions.opened": ["dispand.question.kind"],
  "dispand.questions.answered": ["dispand.question.kind", "dispand.answer.decision", "dispand.answer.by"],
  // Approvals a person answered in one go (`questions/answer.ts`, `answerTogether`), one point per item: answered, or why not.
  "dispand.questions.together": ["dispand.answer.decision", "dispand.result"],
  "dispand.question.wait": ["dispand.question.kind"],
  // A routed question passed on (`QuestionFlow.moveOn`): its addressee no longer allowed, no answer in 72 h, or settled with nobody left; or one a person passed or took over (`QuestionFlow.reassign`).
  "dispand.questions.rerouted": ["dispand.question.reroute"],
  // Consults (`engine/consults.ts`): asked, and how each ended (answered, refused, failed, stopped).
  "dispand.consults.asked": [],
  "dispand.consults.ended": ["dispand.consult.outcome"],
  "dispand.consult.wait": ["dispand.consult.outcome"],
  // A Job's helpers (`engine/helpers.ts`): started, and how each ended (completed, failed, stopped).
  "dispand.helpers.started": [],
  "dispand.helpers.ended": ["dispand.helper.status"],
  "dispand.helpers.stops": ["dispand.result"],
  // A Job that received outside text and asks before every change from then on (`engine/steering.ts`), by what steered it.
  "dispand.jobs.steered": ["dispand.steer.kind"],
  // A run that used a table only managers open, which only they read from then on (`engine/managers-mark.ts`).
  "dispand.runs.for_managers": [],
  // A steered Job's runner session not started steered, ended to resume its conversation in a steered start (`Engine.steerSession`).
  "dispand.sessions.steered": [],
  // A session in no turn, ended as its workspace got ready to move (`Engine.endAtRest`).
  "dispand.sessions.ended_to_move": [],
  // A search of the skill directory (`plugins/skills-directory.ts`): ok or failed. Never its words.
  "dispand.skills.searches": ["dispand.result"],
  // A Web Push to one device (`push/sender.ts`): sent, gone (404 or 410: its subscription deleted) or failed (tried again).
  "dispand.push.sent": ["dispand.result"],
  // A notice e-mail to one person (`notifications/email.ts`): sent, or failed (tried again).
  "dispand.push.emailed": ["dispand.result"],
  // A note a Job left its person (`notes/notes.ts`): left, or refused (in a conversation, past the cap).
  "dispand.notes.left": ["dispand.result"],
  // A claim a Job reported of its work (`jobs/proof.ts`): kept, or refused (in a conversation, past the cap, once it ended). Never its words.
  "dispand.proof.claims": ["dispand.result"],
  // A person's away summary read (`questions/away.ts`).
  "dispand.away.reads": [],
  // The `inbox` bundle's tools (`questions/inbox.ts`).
  "dispand.inbox.calls": ["dispand.inbox.tool", "dispand.result"],
  // A request to `/mcp` (`connector/mcp.ts`): connected, sign_in (the 401) or limited (the 429).
  "dispand.connector.requests": ["dispand.result"],
  // A workspace tool call on `/mcp`: its tool's name, and ok, refused (the install refuses the grant's organization) or failed.
  "dispand.connector.tool_calls": ["mcp.tool.name", "dispand.result"],
  // A connector conversation (`connector/conversations.ts`): held by its handle, joined, opened, or ended by the hourly pass.
  "dispand.connector.conversations": ["dispand.result"],
  // Approvals a connected app asked (`connector/approvals.ts`): with a proposal, or in words.
  "dispand.connector.approvals": ["dispand.result"],
  // An approved proposal of a connected app's conversation, applied by Dispand (`connector/approvals.ts`): applied or stopped.
  "dispand.connector.applied": ["dispand.result"],
  // A connector grant ended by the one end path (`connector/grants.ts`): its client's known label or `other`, and why.
  "dispand.connector.grants_ended": ["dispand.connector.client", "dispand.connector.end"],
  // A grant made at the Connect press (`connector/connect.ts`), by client label (a known one, else other).
  "dispand.connector.grants_made": ["dispand.connector.client"],
  // A Connect step (`connector/connect.ts`): authorize (kept or refused), the consent page's view (its state), the press (connect or cancel, ok or why refused).
  "dispand.connector.connect_steps": ["dispand.connector.step", "dispand.result"],
  // A request to the authorization server's token or revocation endpoint, or to a plugin path refused (`connector/oauth.ts`): ok or refused.
  "dispand.connector.oauth_requests": ["dispand.connector.endpoint", "dispand.result"],
  // `proposal_apply` (`platform/call.ts`): every item made (done), some refused by an earlier call (partial), stopped at a refusal or at an item still being made, or refused at once.
  "dispand.proposals.applied": ["dispand.result"],
  // A platform tool's answer held back from a runner whose registrant can't open the run (`platform/call.ts`); no attribute: which tool is in its Audit row.
  "dispand.platform.answer_withheld": [],
  // A plugin's setup run by its owner (`plugins/setup.ts`): every item made (done), stopped at a refusal, or failed.
  "dispand.plugins.setups": ["dispand.result"],
  // A plugin's install, update, uninstall, table change or native approval applied from its row (`plugins/common.ts`, `acted`), and how it ended: done or failed.
  "dispand.plugins.actions": ["dispand.plugin.action", "dispand.result"],
  // A plugin's update by itself (`plugins/auto-update.ts`), by outcome: moved, waits.<why>, current, off, stopped, failed.
  "dispand.plugins.auto_updates": ["dispand.result"],
  // A plugin looked at by the sweep for its newer version (`plugins/follow.ts`): newer, current or failed.
  "dispand.plugins.available": ["dispand.result"],
  // Stem's reading of a plugin's newer version (`plugins/release-notes-job.ts`), by outcome: nothing_used, nothing_to_change, drafted, failed.
  "dispand.plugins.notes_read": ["dispand.result"],
  // A fix Stem drafted from release notes, once asked or settled (`plugins/release-notes-job.ts`): asked, dropped, made, refused.
  "dispand.plugins.notes_fixes": ["dispand.result"],
  // Native plugin revisions kept from a session start because the read they were pinned from was found malicious (`engine/cli-harness.ts`).
  "dispand.plugins.native_withheld": [],
  // An Audit row written (`audit/record.ts`), by its action; `failed`: a write after the fact that didn't go through.
  "dispand.audit.rows": ["dispand.audit.action", "dispand.result"],
  // Audit rows past their owner's retention, deleted by `audit/sweep.ts`.
  "dispand.audit.swept": [],
  // Runs, events, polled items and cases whose content retention removed (`retention/sweep.ts`), and what was held of an import (`imports/held.ts`), by kind.
  "dispand.retention.removed": ["dispand.retention.kind"],
  // People deleted for good by the nightly purge (`workspace/purge.ts`).
  "dispand.people.purged": [],
  // Tool headers sealed again with their tool's origin at server start (`tools/reseal.ts`).
  "dispand.tools.resealed": [],
  // Tool URLs saved with their secrets in plain, sealed at start (`tools/reseal.ts`).
  "dispand.tools.urls_sealed": [],
  // Stored secrets sealed again under the current key at server start (`secrets-reseal.ts`), by kind: ok, unopened (under neither key) or failed.
  "dispand.secrets.reseals": ["dispand.secret.kind", "dispand.result"],
  // A memory write (`memory/store.ts`): its scope, operation and result, never a path or a body.
  "dispand.memory.writes": ["dispand.memory.scope", "dispand.memory.op", "dispand.result"],
  // A Job's `memory_read` (`memory/tools.ts`): its scope and result.
  // A Job's `artifact_show` (`artifacts/show.ts`): its format, and whether it was stored (ok), named no artifact to replace (not-found) or failed.
  "dispand.artifacts.shown": ["dispand.artifact.format", "dispand.result"],
  // A Job's `jobs_show` (`jobs/show.ts`): whether it showed the Job (ok), named none it may read (not-found) or failed.
  "dispand.jobs.shown": ["dispand.result"],
  // An agent's record read (`agents/record.ts`): ok, or not-found (no such agent or trigger there) or failed.
  "dispand.agent.records": ["dispand.result"],
  // A setup's readiness read (`platform/readiness.ts`): nothing set up (none), steps left, or ready; and a setup card added to a conversation.
  "dispand.setup.readiness": ["dispand.result"],
  "dispand.setup.cards": [],
  // A drafted agent kept in a setup's generated plugin (`plugins/drafts.ts`): ok, or refused.
  "dispand.setup.drafts": ["dispand.result"],
  // Steps an agent asked its person to do (`platform/setup-steps.ts`), and each one the person ticked (done), unticked (open) or said they can't do (cant).
  "dispand.setup.steps": [],
  "dispand.setup.ticks": ["dispand.result"],
  // A manager's step of a member's setup (`platform/manager-steps.ts`): sent to a manager, or applied once approved (made, or stopped).
  "dispand.setup.manager_steps": ["dispand.result"],
  "dispand.setup.postponed": [],
  // A setup's step done waking its conversation (`engine/chats.ts`, `wakeChat`): woken, or skipped (busy, held, not its card's).
  "dispand.setup.wakes": ["dispand.result"],
  "dispand.memory.reads": ["dispand.memory.scope", "dispand.result"],
  // A Job's session start with its memory (`memory/read.ts`): none, whole, or cut to its budget.
  "dispand.memory.prompts": ["dispand.result"],
  // A Job's runner session start with its memory files (`memory/read.ts`): none, whole, or cut to what the frame leaves.
  "dispand.memory.files": ["dispand.result"],
  "dispand.checkpoints.reached": [],
  "dispand.checkpoints.answered": ["dispand.checkpoint.answer"],
  "dispand.roots.paused": [],
  // Jobs' waits (`engine/waits.ts`): those open now, by kind, and how long each waited until met, timed out or ended.
  "dispand.waits.open": ["dispand.wait.kind"],
  "dispand.waits.duration": ["dispand.wait.kind", "dispand.wait.outcome"],
  // A Job's `jobs_wait` (`platform/jobs-wait.ts`): waiting, met at once, or refused (not-found, full, invalid, not-here).
  "dispand.waits.calls": ["dispand.result"],
  "dispand.sessions.started": ["dispand.harness.kind", "dispand.result"],
  // Ids are the owner's few harnesses, never user content.
  "dispand.harness.working": ["dispand.harness.id", "dispand.harness.kind"],
  "dispand.harness.queued": ["dispand.harness.id", "dispand.harness.kind"],
  // `dispand.queue.rule`: a "Match tags" step, handed one of the harnesses it waited on.
  "dispand.harness.queue_wait": ["dispand.queue.class", "dispand.queue.rule"],
  // A row taken from a Take next list (`engine/take-next.ts`), and how long it waited, by how its Job is paid for.
  "dispand.take.picked": ["dispand.billing.kind"],
  "dispand.take.wait": ["dispand.billing.kind"],
  "dispand.runner.connections": ["dispand.result"],
  "dispand.runner.messages": ["dispand.message.type"],
  "dispand.runner.disconnects": [],
  "dispand.runner.tool_calls": ["dispand.result"],
  "dispand.runner.tool_call.duration": ["dispand.result"],
  // A session's numbered input on a runner's connection (protocol 43, `RunnerHub.sendInput`): written, already
  // there (`carried`: written on it before, or received by its hello), refused as a gap, not written while the
  // connection's catch-up hasn't decided its session (`undecided`), built for a connection that ended (`moved`), or
  // offline; then its receipt's time from its write, and the receipts the engine recorded (`receipt`, `hello`).
  "dispand.runner.inputs": ["dispand.result"],
  // A runner session's permissions narrowed (`CliHarnessAdapter.narrowPermissions`): sent, not sent (`offline`), only
  // stored where the engine's gate refused the work (`stored`), or its step gone.
  "dispand.sessions.narrowed": ["dispand.result"],
  "dispand.runner.receipt.duration": [],
  "dispand.engine.receipts": ["dispand.receipt.source", "dispand.result"],
  // A runner's "not running" reply to an input written before its session's current start (that start not received
  // yet, or a resume of it owed): ignored, as that start decides (`Engine.apply`).
  "dispand.engine.stale_not_running": [],
  "dispand.tool.calls": ["dispand.result", "dispand.tool.sign_in"],
  // A cloud session's `read_skill` (`skills/cloud.ts`): read, not found or refused.
  "dispand.skill.reads": ["dispand.result"],
  "dispand.tool.duration": ["dispand.result"],
  // A tool server's confirmation request during a call (MCP form elicitation), and how Dispand answered it: accepted or declined.
  "dispand.tool.confirmations": ["dispand.answer.decision"],
  // A call its action's limits decided: `allowed` to run unasked, `refused`, or `asked` because one didn't hold or couldn't be judged.
  "dispand.tool.limits": ["dispand.tool.limit"],
  "dispand.tool.effects": ["dispand.tool.effect"],
  // A call whose answer was lost, settled: what came of it, and who said so (`agent`, `user`, or `nobody` left to ask).
  "dispand.tool.settled": ["dispand.tool.effect", "dispand.answer.by"],
  // A step of an OAuth tool's sign-in (`authorize`, `callback`, `refresh`), or its person ending it, sharing it or removing an agent they allowed (`disconnect`, `share`, `remove-agent`), and how it ended.
  "dispand.tool.oauth": ["dispand.oauth.step", "dispand.result"],
  // Sign-ins ended with their person's access: revoked at their provider, or why not (`tools/grants.ts`).
  "dispand.tool.revocations": ["dispand.result"],
  "dispand.attachments.stored": ["dispand.attachment.source"],
  // Files of a tool result kept none of (all or none), by the limit it passed: `result`, `job` or `install`.
  "dispand.attachments.refused": ["dispand.attachment.limit"],
  "dispand.attachments.swept": [],
  "dispand.model.calls": ["dispand.harness.kind", "dispand.result"],
  // Tokens the provider counted for a cloud model call, by direction (`input`, `output`).
  "dispand.model.tokens": ["dispand.harness.kind", "dispand.token.direction"],
  "dispand.model.duration": ["dispand.harness.kind", "dispand.result"],
  // A model call made again after a transient error (`cloud/clients.ts` `retryDelay`).
  "dispand.model.retries": ["dispand.harness.kind"],
  // A model call sent with earlier history left out (`cloud/model-client.ts` `budgetContext`).
  "dispand.model.trimmed_calls": ["dispand.harness.kind"],
  // A model call made again with less history after the provider found it too long (`contextTooLong`).
  "dispand.model.context_retries": ["dispand.harness.kind"],
  // A turn of a cloud session that reached its bound of model calls (`MAX_CALLS_PER_TURN`): its person is asked, a consulted Job ends.
  "dispand.model.turn_limits": [],
  // A model call recorded in the spending ledger (`spending/ledger.ts`): how it was priced (`priced`, `free`, `notSet`), whether its counts were estimated from its size, and its login (`key`, `plan`, `personal`).
  "dispand.spending.calls": ["dispand.harness.kind", "dispand.spending.price", "dispand.spending.estimated", "dispand.spending.login"],
  // What those calls cost, in millionths of a dollar.
  "dispand.spending.cost": ["dispand.harness.kind"],
  // Ledger rows and past periods' spending rows the Audit's sweep deleted (`audit/sweep.ts`).
  "dispand.spending.swept": [],
  // Steps a budget held, newly (`spending/audit.ts`); budgets reached, once per period and again once a top-up or a raise let their item go; Jobs released, by why (`reset`, `raise`, `removal`, `top-up`, `continue`).
  "dispand.spending.pauses": ["dispand.pause.reason"],
  "dispand.spending.reached": ["dispand.spending.scope"],
  "dispand.spending.resumed": ["dispand.spending.why"],
  // Model calls that waited for other calls' reservations to settle, and reservations released after their process died (`spending/reservations.ts`).
  "dispand.spending.waits": [],
  "dispand.spending.stale_reservations": [],
  // A hold the server sent a CLI session at a limit (`spending/cli.ts`), by the limit's reason (`budget`, `jobLimit`).
  "dispand.spending.cli_holds": ["dispand.pause.reason"],
  // Jobs a person stopped, and waiting items they dropped, from what a reached budget holds (`spending/procedures.ts`).
  "dispand.spending.stopped": [],
  // Workspaces their organization's owner deleted (`workspace/organization.ts`).
  "dispand.workspace.deleted": [],
  "dispand.spending.dropped": [],
  // A spending setting a person changed (`spending/settings.ts`): `budget`, `jobLimit`, `agentBudget`, `agentJobLimit`, `triggerBudget`, `triggerJobLimit`, `timeZone`, `price` or `runnerPlanLimit`.
  "dispand.spending.set": ["dispand.spending.setting"],
  // A person's limit on a window of their own subscription (`spending.setPlanLimit`): set or removed (ok), or not their live enrollment (refused).
  "dispand.plan_limit.set": ["dispand.result"],
  // Steps such a limit, or a manager's on a runner's login, held before a turn (`held`), and those that went on: at a reset, a raise or a removal (`released`), or as their person continued past it (`overridden`).
  "dispand.plan_limit.holds": ["dispand.harness.kind", "dispand.result"],
  // An idle pool connection the database ended (`db/client.ts`): the error's class and SQLSTATE, never its message.
  "dispand.db.connections.lost": ["error.type", "db.response.status_code"],
  // The instrumentations' own (`apps/web/telemetry-preload.mjs`): methods, codes and peers, never a path or a query.
  "http.server.request.duration": ["http.request.method", "http.response.status_code", "url.scheme", "network.protocol.version", "error.type"],
  "http.client.request.duration": ["http.request.method", "http.response.status_code", "server.address", "server.port", "url.scheme", "error.type"],
  "db.client.operation.duration": ["db.system.name", "db.operation.name", "db.namespace", "server.address", "server.port", "error.type"],
  "db.client.connection.count": ["db.client.connection.state", "db.client.connection.pool.name"],
  "db.client.connection.pending_requests": ["db.client.connection.pool.name"],
  "db.client.connection.max": ["db.client.connection.pool.name"],
  "db.client.connection.idle.max": ["db.client.connection.pool.name"],
  "db.client.connection.idle.min": ["db.client.connection.pool.name"],
} as const satisfies Record<string, readonly string[]>;

export type MetricName = keyof typeof METRICS;
