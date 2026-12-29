# Retention

What Dispand keeps, for how long, and what retention removes and keeps.

## Periods

Each organization's owner sets three periods, for all its workspaces, under People → Data
retention (`organization.retention`, `organization.setRetention`: the owner's only, in
`NOT_TOOLS`, so no agent reads or changes them, not even through a proposal). Each is a whole
number of days from 1 to 3,650 on `organizations`, and a change is recorded in every workspace of
the organization (`workspace.retentionChanged`, no details).

| Period         | Column                   | Default | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deleted people | `person_retention_days`  | 90      | How long an archived person is kept before the nightly purge deletes them (`workspace/purge.ts`, `dispand_purge_person`); one whose deletion deadlocks with a tick's claim (which holds rows they own) is left to the next night.                                                                                                                                                                                                                                                                                                                                                  |
| Audit records  | `audit_retention_days`   | 730     | How long Audit rows are kept (`audit/sweep.ts`). A run's record is kept 730 days, or this long when it is longer (see Run records). Spending records are kept as long: each model call of the ledger (`spending_calls`) from when it started, and a budget's spending row of a past period (`spending`) from its period's end, once no Inbox item about it is open (its items go with it); a limit per Job's source, which has no period, from when its items last closed. |
| Content        | `content_retention_days` | 90      | How long a run's content is kept once the run has ended, and a row change's values and a polled item's content once recorded.                                                                                                                                                                                                                                                                                                                                              |

## Content and records

Content is what people, agents, tools and data said: what a run's transcript holds, what it was
told, what it answered, the values a row change carried, what a poll found. A record is what happened: ids, kinds, statuses, times, counts, who or what
started it. Once content is older than its organization's content period, retention removes it and
keeps the record, so run pages, the Audit and Your work still list what happened, and say that
retention removed its content. Removing content keeps every row other rows point to, so ids,
counts and links stay valid. Erasing a person (`dispand_purge_person`) is separate, and unchanged
by any of this.

## Runs

`sweepContent` (`retention/sweep.ts`, span `retention.sweep`, counted in `dispand.retention.removed`
by kind) runs beside the Audit's sweep, on boot and hourly. A run's content is due once retention
hasn't emptied it (`runs.content_removed_at`, null until then, with a partial index on the runs still
holding theirs, which the shortest period of any organization bounds before each run's own is
checked: `period.ts`) and the run is over and was last active longer ago than its organization's
content period (`runPast`): it ended (succeeded or failed), no step of it is still running or
waiting (a failed run's branch whose turn is under way goes on, and closes once it ends or can't go
on: `Engine.closeEnded`; a step an ended run left pending never starts), and neither the run nor any
step of it ended within the period. The period counts from whatever of it ended last,
`greatest(runs.finished_at, max(step_runs.finished_at))`, so a branch that went on after its run
failed keeps the run's content as long as its own. A step the engine closes long after its run
ended, because only then is it found unable to go on (its session lost at a runner's reconnect, a
Tool step a long outage cut), counts from that close too: such a run's content becomes due one period
after the close, never sooner than one period after anything of it ended. An emptied run is over for good: its page
offers no chat to continue (`continuationNode`), continuing it or sending it a message is refused
(`reopen`, `Chats.chatInput`, under the run's lock, which the sweep takes too), and a message it
still had queued is closed (`removed`), so nothing is sent, edited, delivered, approved or written
into it again, and it is emptied once. Its view carries
`contentRemovedAt`. The sweep lists the workspaces with a due run under SYSTEM,
from ids, statuses and times only, and works in each workspace's scope (`eachScope`): through the
due runs in the order of their end (then id, the order of the index on it), 100 at a time, each emptied in a transaction of its own that locks the run,
then its questions still to answer, and skips it while another transaction holds either (a chat
reopening, an answer under way), for a later sweep: an answer either commits first, and the sweep
empties it with the rest, or waits for the sweep and finds the run emptied. Each
emptied run gets an Audit row in the same transaction (`workspace.contentRemoved`, about the Job,
by the scheduler, no details): the run's Audit says when its content went.

What people see of an emptied run: its page says when retention removed its content, and lists its
steps with their status, times and token counts, each step's transcript as a count of messages;
a chat says it in place of its messages, with no composer; Your work lists it with "Content
removed"; its Audit lists `workspace.contentRemoved`.

`retention/runs.ts` lists every column of a run's rows as removed or kept, and a test fails on a
column it doesn't list, or on a table pointing at a run's rows that isn't listed.

| Rows             | Removed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Kept                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`           | `error`, but a stop's marker (a message key: a stopped run needs nobody); `trigger`'s outputs (the change, the polled item or the question it was started with); `proof`'s claims, what its agent said it checked, and a check command's output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Every id; `source`, `version`, `agent_name`, `job_trigger_name`, `job_limit_cents`, `status`; `trigger`'s type and ids; `proof`'s checks (a table's id, passed or not, a row's version, a time; a command's runner, repository, branch, commit, exit code and reason); `cause`, `root_id`; `def`, `snapshot` and `remembered` (the definition, the agent and the remembered permissions as they were: configuration); `agent_print`, a hash of the agent's configuration; its token's hash and sealed form; trace and span ids; every time, the failure's acknowledgement included |
| `step_runs`      | `start` (its prompt and instructions), `outputs`, `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Every id, the session's and the CLI's included; status, harness, placement, native plugins (ids and names), its session's tool permissions (`narrowed`: server and action names), slot and queue state; every time; the token counts |
| `messages`       | `text`, `files`, `tool_call`, `result`, `args`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The row: id, position, role, author, run and step, its times (`ended_at` too)                                                                                                                                                                                                                                                                        |
| `message_parts`  | The rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |                                                                                                                                                                                                                                                                                                                                          |
| `chat_queue`     | `text`, `files`, `error`; a message still queued is closed (`removed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The row: id, position, state, skill id, its times                                                                                                                                                                                                                                                                                        |
| `artifacts`      | `title`, `code`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The row: id, format, the artifact it replaces, its message, its time                                                                                                                                                                                                                                                                     |
| `questions`      | A payload's words (a choice's questions, a permission's tool input, the values to confirm, a consult's question); an answer's words (a choice's answers, a permission's message, a confirmation's feedback, a consult's text); what it offered to remember (`remember`, which may hold a command's words; a rule someone chose to remember is kept where it was saved). A question still to answer stays as it is: only a checkpoint's Approval outlives its run, and it holds the root's kind, agents' names and counts, no one's words; answered later, it keeps its decision and no words (`QuestionFlow.recordAnswer`, through the same `retention/words.ts`) | Its kind, a permission's tool name and whether it could be always allowed, a consult's agent; an answer's kind, decision, remembered scope, confirmation and outcome; who it was for, who answered and when; its route, consent and every other id and time; the tool and action asked about as configured (`about`)                     |
| `proposals`      | `outcome`, `difference`, `groups`: the agent's words leading its card; `setupNotes`: those of the drafted setup it was made from; in `items`, what a row's or a memory's write holds (`CONTENT_ITEMS`, `retention/words.ts`): its values, its entry and the entry's path, each such item marked `contentRemoved` | The row: its plugin, status, question, ids and times; its other items whole (configuration, rows to delete by id); of an emptied item, its tool, the table's or row's id, the memory's scope and how its call ended |
| `cloud_sessions` | The rows: a cloud session's history as its model saw it, its start and queued messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The step keeps the session's id and token counts                                                                                                                                                                                                                                                                                         |
| `notes`          | The rows: the notes the Job left its person                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Its `platform.call` Audit rows keep each note's id                                                                                                                                                                                                                                                                                       |

A proposal is emptied whatever its status: one never asked for (`draft`), one answered, and one whose
Approval nobody answered, which its run's end made a draft again (`withdrawProposal`). Nothing else
deletes a proposal before its run's record, but migration 0211, which deleted the skill searches' proposals once a
search no longer needed one. Its card and the Inbox then list each emptied item as a
change whose content retention removed, with the table it wrote to. Migration 0173 did the same for the
runs swept before items were emptied. What a Job's write held is nowhere else in its run: its call, its
result and its session's history go with `messages` and `cloud_sessions`, the Approval's words with
`questions`, and the row change it made with `events` (below); the row and the memory entry themselves
are the workspace's data and stay.

Kept as they are: a plugin update's conflicts still to decide (`plugin_conflicts`: what the owner compares
before deciding, kept until the plugin or its element goes), memory, and rows of tables (data, not
a run's content). A Job's files no table took go with
the messages that carried them: once a message's `files` are emptied, the attachment sweep deletes
them at its next pass, as it does any Job file no message carries an hour after its Job ended. A
runner keeps its CLI's own transcript files on its machine, outside the database: retention
doesn't reach them.

## Row changes and polled items

The same sweep, in the same workspace's scope, then empties what triggers were given (spans
`retention.events` and `retention.poll_items`), in batches
of 1,000, each locked first (skipping any row a scheduler tick holds) and recorded in its
transaction with one Audit row per workspace (`workspace.contentRemoved`, about the workspace, by
the scheduler, with the count: `events` or `items`), until a batch comes back short. Both rows stay:
an event is the record of a data change, and a polled item stays seen, so its poll never takes it
for new and never starts a Job for it again. Each gets `content_removed_at`, with a partial index on
the rows still holding their content.

| Rows         | Due                                                                                                                                                                                                                                                                                                                                   | Removed                     | Kept                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `events`     | A row change, processed, recorded before the period, and no fire of it deferred (a deferred fire reads its values when it starts). A Job's or a Question's event (`job`, `interaction`) holds ids, kinds and statuses, the record itself: it is kept as it is and only marked, counted in its batch's Audit row and not in the metric | `before`, `after` (emptied) | Its ids, table, row, operation, changed fields' ids, actor and the agent of its Job, root cause and times                                                                                                                                  |
| `poll_items` | Seen before the period, and not deferred (waiting for its Job)                                                                                                                                                                                                                                                                        | `content` (emptied)         | Its ids, status, Job, refusal message and times, and its item id: what the poll knows it by, taken from the tool's answer at the trigger's `idPath` (a trigger that names its items by their content keeps that, as its Jobs' triggers do) |

A case (`cases`, `jobs/cases.ts`) keeps a copy of its Job's input, with a title and a note, until its Job's content would go (`content_until`, moved with the content period when the owner changes it, unless it is already due); the same sweep then deletes it (span `retention.cases`, `workspace.contentRemoved` with the count as `cases`). When the content period is longer than the record period, it goes with its Job's record (below). A run of a case (`jobs/case-runs.ts`) is a Job of its own: its input, and what it was stopped at (`runs.would_have`), are its content, for its own period.

A started item's Job that fails on an error that may pass hands its item back only while it holds
its content (`retryPollItem`): another Job would be told nothing of it.

## Run records

What an import holds for someone who hasn't joined (`held_records`, [workspace-archive.md](workspace-archive.md#the-load)) goes in the same sweep, by `removeHeld`
(`imports/held.ts`, counted as `held`): a private conversation past the content period, from when it ended; a private memory, page or subscription, their profile and how they signed in, past the period of a
deleted person's (`person_retention_days`), from the import. Who someone is, which things they made and which triggers wait for them hold no content, and stay until they accept.

We decided that a run's record is kept 730 days after the run ended, or as long as the Audit's rows
when the organization keeps those longer: its record period is the greater of `audit_retention_days`
and 730 days (`MIN_RECORD_DAYS`, `period.ts`). A run also waits until no Audit row about it is
left (a row written after it ended, as its content's removal or a failure seen to, goes with the
Audit's own sweep first). So the Audit never lists rows about a run that is gone, no run goes before 730 days, and lowering the Audit's period prunes only the Audit. Past its
record period, a run is deleted with every row of it, by the same sweep after the content phases (span `retention.records`, counted as
`run_record`): its steps, messages, streamed parts, queued messages, artifacts, questions and their
pushes, cloud sessions, and the case kept from it (their foreign keys cascade). A conversation's record goes the same way, whoever could read it: private or not changes no
period. It is kept while a run it consulted is, since that run's reader is found through it (`runs.conversation_id`). A run is due once it is over and was last active longer ago
than its organization's record period (`runPast`, as for its content: an index on `finished_at`,
bounded first by the shortest record period of any organization) and nothing else of it is live: no
question still to answer, no row change it wrote still to match or with a fire deferred (the
scheduler reads its writer, so a Job's own write never starts a Job of its agent; an index on the
writer of the changes still to match finds them). An organization its install refuses keeps the
runs its changes still waiting to be matched name until it is allowed again and they are matched:
the rest of retention goes on for it. A chat is kept too while a chat root it started has a Job still
going, a change still to match or a fire deferred (a checkpoint of that root asks in the chat;
another root's asks in the Job that reaches it), and a poll's Job while its item is deferred, or
started with a Job still going (`retryPollItem` counts the item's Jobs). Its content keeps to the
content period all the same, which no Audit period changes. Runs are
deleted 100 at a time, in the order of their end, then id (a run read and kept isn't read again), each batch locked first (skipping any another transaction holds), then
deleted while still due, checked again in that statement, and recorded with one Audit row per
workspace for what went (`workspace.contentRemoved`, the count as `jobs`), in one transaction.
Every column the delete clears or cascades through is indexed (migration 0144), so it reads no
whole table. What points at a run from outside it only loses the link:
a polled item, an event's or a trigger's or a schedule's fire, a consult, a plugin conflict (their
`run_id` is set to null), and a file of the Job, which the attachment sweep then deletes as any
file of no Job and no table. A root cause keeps the id of the run it started from, and the Audit
keeps the Job's id on its rows. A content period longer than the Audit's ends with the record.
