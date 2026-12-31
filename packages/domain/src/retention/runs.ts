import { and, count, eq, inArray, isNull, ne, sql, type Table } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import { BY_HAND } from "../engine/errors.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  artifacts,
  chatQueue,
  cloudSessions,
  jobHelpers,
  jobNarrowings,
  jobRepositories,
  stagedPushes,
  messageParts,
  messages,
  notes,
  proposals,
  questions,
  runs,
  setupSteps,
  stepRuns,
  waits,
} from "../db/schema.ts";
import { pastContentPeriod, runPast } from "./period.ts";
import { CONTENT_ITEM_KEPT, CONTENT_ITEMS } from "./words.ts";

// A run's content, and what retention does with it (`docs/architecture/retention.md`). Every
// column of a run's rows is either part of its record (kept) or content (removed); a table whose
// rows hold only content loses its rows. `runs.test.ts` checks that each column is listed once.

type Columns<T extends Table> = (keyof T["$inferSelect"] & string)[];
const rows = <T extends Table>(table: T, removed: Columns<T>, kept: Columns<T>) => ({ table, removed, kept });

/** The rows of a run whose content retention empties, column by column. */
export const RUN_ROWS = [
  rows(
    runs,
    // `trigger` keeps its type, its ids and its trigger's check (`doneWhen`, a person's settings), and loses its outputs (the change, the item, the question);
    // `error` keeps only a stop's marker, a message key that says who needs to see to it (`jobs/failures.ts`);
    // `proof` keeps what the server checked (a table's id, passed or not, a row's version, a check's commit and exit code)
    // and loses its agent's claims, the branches it published (names its agent chose), its checks' output, the guidance its decider
    // sent back with (`sentBack`, who and when kept) and, for a check of the branch its Job publishes (`expected`), that branch's name.
    ["trigger", "error", "wouldHave", "proof"],
    [
      "id",
      "workspaceId",
      "ownerId",
      "source",
      "workflowId",
      "version",
      "agentId",
      "agentName",
      "triggerId",
      // The trigger it was made from and its limit per Job, kept once the trigger is deleted.
      "jobTriggerId",
      "jobTriggerName",
      "jobLimitCents",
      // The definition and the agent as they were: configuration, the same for every run of it.
      "def",
      "snapshot",
      "remembered",
      "cause",
      "causeItemId",
      "rootId",
      "tokenHash",
      "tokenSealed",
      "status",
      "traceId",
      "spanId",
      "createdAt",
      "finishedAt",
      "failureAcknowledgedAt",
      "failureAcknowledgedBy",
      "contentRemovedAt",
      // The failed Job it runs again: an id.
      "rerunOf",
      // When it became steered: a time, no content.
      "steeredAt",
      // Whether only consults steered it: a kind, no content.
      "steeredByConsult",
      // Whether only managers read it: no content, and kept so its record stays theirs.
      "managersOnly",
      // Whether a Private workflow started it: a flag, no content, and kept so who reads the record stays the same.
      "privateStart",
      // Whose conversation it is, and since when it is shared: who reads the record.
      "conversationId",
      "sharedAt",
      "shareVersion",
      // What the agent was made of when its person last wrote here: a hash of its configuration.
      "agentPrint",
      "setupWakeAt",
      "setupPostponedAt",
      "planOverrideUntil",
    ],
  ),
  rows(
    stepRuns,
    ["start", "outputs", "error"],
    [
      "id",
      "runId",
      "nodeId",
      "iteration",
      "status",
      "sessionId",
      "harness",
      "chatSelection",
      "runnerId",
      "startDeliveredAt",
      "startConnection",
      "lastActivityAt",
      "idleSince",
      "cliSessionId",
      "resumeAfterSession",
      "resumeEnded",
      "eventSeq",
      "inputsNumbered",
      "inputsReceived",
      "startInput",
      "carryFrom",
      "transcriptLost",
      "startedAt",
      "finishedAt",
      "harnessId",
      "matched",
      "candidates",
      "working",
      "turnStatus",
      "turnId",
      "interruptible",
      "interruptAfterPosition",
      "codexInputId",
      "workerStartedFor",
      "queuedAt",
      "queueClass",
      "pendingAction",
      "pendingKind",
      "pendingPaused",
      "placement",
      "nativePlugins",
      "narrowed",
      "shareVersion",
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
    ],
  ),
  rows(
    messages,
    ["text", "files", "toolCall", "result", "args"],
    [
      "id",
      "position",
      "ownerId",
      "runId",
      "stepRunId",
      "role",
      "createdAt",
      "endedAt",
      "deliveredAt",
      "writtenAt",
      "input",
      "carriedIn",
      "transcriptInput",
      "doneAt",
      "denied",
    ],
  ),
  // A message still queued is closed (`removed`), so nothing edits, steers or sends it again.
  rows(
    chatQueue,
    ["text", "files", "error"],
    ["id", "position", "ownerId", "runId", "stepRunId", "state", "skillId", "steerTurn", "ackedAt", "createdAt", "updatedAt"],
  ),
  rows(artifacts, ["title", "code"], ["id", "runId", "stepRunId", "messageId", "format", "replaces", "createdAt"]),
  rows(
    questions,
    // Each keeps its kind, and a permission its tool's name, a consult its agent; an answer keeps its
    // decision or outcome. What it offered to remember may hold a command's words.
    ["payload", "answer", "remember"],
    [
      "id",
      "ownerId",
      "runId",
      "stepRunId",
      "sessionId",
      "runnerQuestionId",
      "placement",
      "kind",
      "status",
      "createdAt",
      "answeredAt",
      "answeredBy",
      // The tool and action asked about, as configured: names and the action's description.
      "about",
      "proposalId",
      "consumedAt",
      "deliveredAt",
      "outcome",
      "input",
      "carriedIn",
      "transcriptInput",
      "orphaned",
      "apart",
      "rootId",
      "consultRunId",
      "decides",
      "addresseeAgentId",
      "addresseeId",
      "route",
      "answerBy",
      "grantId",
      "consent",
      // A run-less item's spending row: a run's own questions have none.
      "spendingId",
      // A plugin scan's notice: its plugin.
      "pluginId",
      // A page's request: its request row.
      "pageRequestId",
    ],
  ),
  // The agent's words leading its card go. Of its items, the workspace's configuration stays, and a row's or a memory's
  // write keeps where it wrote (`CONTENT_ITEMS`). A release-notes fix's texts before and after go too: a draft not yet
  // asked is then never asked.
  rows(
    proposals,
    ["outcome", "difference", "groups", "items", "notes", "setupNotes"],
    ["id", "ownerId", "runId", "agentId", "plugin", "status", "questionId", "createdAt", "settledAt"],
  ),
  // What the agent asked its person to do goes; that it did, and whether it was done, stays.
  rows(setupSteps, ["title", "note", "instructions", "otherwise", "manager"], ["id", "position", "runId", "required", "state", "createdAt", "changedAt"]),
  // A wait's filters hold values a person or the agent wrote, a pull request wait's repository and what GitHub showed of it
  // (`seen`) GitHub's words; the rest are ids, kinds, numbers, versions and times.
  rows(
    waits,
    ["filters", "repository", "seen"],
    [
      "id",
      "stepRunId",
      "runId",
      "workspaceId",
      "kind",
      "runIds",
      "match",
      "tableId",
      "rowId",
      "triggerId",
      "operation",
      "floor",
      "snapshot",
      "systemId",
      "delivered",
      "pullRequest",
      "until",
      "lookAt",
      "dueAt",
      "state",
      "metBy",
      "sessionId",
      "checkedAt",
      "createdAt",
      "settledAt",
    ],
  ),
] as const;

/**
 * Rows deleted with the content: the text still streaming into a message, a cloud session's
 * history as its model saw it (the step keeps its session's id and token counts), and the notes the
 * Job left its person (their `platform.call` Audit rows keep the ids), the names of the repositories it opened, the pushes it
 * staged (their packs, then named by no row, go with the file sweep's orphans), and its helpers (their Audit rows keep the ids).
 */
export const RUN_ROWS_DELETED = [messageParts, cloudSessions, notes, jobRepositories, jobNarrowings, stagedPushes, jobHelpers] as const;

/**
 * A run whose content its organization's period has passed: not emptied yet, and over and last
 * active before the period (`runPast`: a pending step of an ended run never starts). Once emptied,
 * nothing goes into it again (`continuationNode`, `reopen`, `Chats.chatInput`), so it is emptied once.
 */
export const runContentDue = (now: Date) => and(isNull(runs.contentRemovedAt), runPast(pastContentPeriod, now));

/** `payloadWithoutWords` (`words.ts`), in the database, so a run's questions are rewritten in one statement; `runs.test.ts` holds the two to the same result. */
const payloadKept = sql`case ${questions.payload}->>'kind'
  when 'choice' then jsonb_build_object('kind', 'choice', 'questions', '[]'::jsonb)
  when 'permission' then jsonb_build_object('kind', 'permission', 'toolName', ${questions.payload}->'toolName', 'input', '{}'::jsonb, 'canAlwaysAllow', ${questions.payload}->'canAlwaysAllow')
  when 'confirm-outputs' then jsonb_build_object('kind', 'confirm-outputs', 'values', '{}'::jsonb)
  when 'consult' then jsonb_build_object('kind', 'consult', 'agentId', ${questions.payload}->'agentId', 'question', '')
  else jsonb_build_object('kind', ${questions.payload}->'kind') end`;

/** `answerWithoutWords`, in the database. */
const answerKept = sql`case ${questions.answer}->>'kind'
  when 'choice' then jsonb_build_object('kind', 'choice', 'answers', '{}'::jsonb)
  when 'permission' then ${questions.answer} - 'message'
  when 'confirm-outputs' then ${questions.answer} - 'feedback'
  when 'consult' then jsonb_build_object('kind', 'consult', 'outcome', ${questions.answer}->'outcome', 'text', '')
  else jsonb_build_object('kind', ${questions.answer}->'kind') end`;

/** A proposal's items without the values its row and memory writes hold (`CONTENT_ITEMS`), each marked so; the others as they are. */
const itemsKept = sql`coalesce((select jsonb_agg(
  case when item->>'tool' in ${CONTENT_ITEMS}
    then item || jsonb_build_object('contentRemoved', true, 'input', (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from jsonb_each(item->'input') where key in ${CONTENT_ITEM_KEPT}))
    else item end order by at)
  from jsonb_array_elements(${proposals.items}) with ordinality as listed(item, at)), '[]'::jsonb)`;

/**
 * Empties the run's content, as `RUN_ROWS` and `RUN_ROWS_DELETED` say, with its Audit row (what the
 * run's page lists), in one transaction, while it is still due: the run locked first, as the engine
 * takes it (`lockRun`), and skipped while another transaction holds it (a chat reopening): a later
 * sweep takes it. Returns whether it was emptied.
 */
export async function removeRunContent(db: Db, runId: string, now: Date): Promise<boolean> {
  return db.transaction(async (tx: Tx) => {
    const [run] = await tx
      .select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId })
      .from(runs)
      .where(and(eq(runs.id, runId), runContentDue(now)))
      .for("no key update", { skipLocked: true });
    if (!run) return false;
    // Its questions still to answer, locked: an answer under way holds one, and the run waits for a
    // later sweep; once locked here, an answer waits for this one and finds the marker (`recordAnswer`).
    const pending = and(eq(questions.runId, runId), eq(questions.status, "pending"));
    const locked = await tx.select({ id: questions.id }).from(questions).where(pending).for("update", { skipLocked: true });
    const [all] = await tx.select({ n: count() }).from(questions).where(pending);
    if (all!.n > locked.length) return false;
    const steps = tx.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, runId));
    await tx.delete(messageParts).where(inArray(messageParts.messageId, tx.select({ id: messages.id }).from(messages).where(eq(messages.runId, runId))));
    await tx.update(messages).set({ text: "", files: null, toolCall: null, result: null, args: null }).where(eq(messages.runId, runId));
    await tx
      .update(chatQueue)
      .set({
        text: "",
        files: null,
        error: null,
        state: sql`case when ${chatQueue.state} in ('pending', 'steering') then 'removed' else ${chatQueue.state} end`,
      })
      .where(eq(chatQueue.runId, runId));
    await tx.update(artifacts).set({ title: "", code: "" }).where(eq(artifacts.runId, runId));
    // A question still to answer stays as it is: only a checkpoint's Approval outlives its run, and
    // it holds the root's kind, agents' names and counts (`roots.ts`); answered later, it keeps no
    // words either (`QuestionFlow.recordAnswer`).
    await tx
      .update(questions)
      .set({ payload: payloadKept, answer: sql`case when ${questions.answer} is null then null else ${answerKept} end`, remember: null })
      .where(and(eq(questions.runId, runId), ne(questions.status, "pending")));
    // Whatever its status: a run's end withdraws a proposal still asked (`withdrawProposal`), so none waits for an answer here.
    await tx
      .update(proposals)
      .set({ outcome: null, difference: null, groups: null, items: itemsKept, notes: null, setupNotes: null })
      .where(eq(proposals.runId, runId));
    await tx.update(setupSteps).set({ title: "", note: null, instructions: [], otherwise: null, manager: null }).where(eq(setupSteps.runId, runId));
    await tx.update(waits).set({ filters: null, repository: null, seen: null }).where(eq(waits.runId, runId));
    await tx.delete(cloudSessions).where(inArray(cloudSessions.stepRunId, steps));
    await tx.delete(notes).where(eq(notes.runId, runId));
    await tx.delete(jobRepositories).where(eq(jobRepositories.runId, runId));
    await tx.delete(jobNarrowings).where(eq(jobNarrowings.runId, runId));
    await tx.delete(stagedPushes).where(eq(stagedPushes.runId, runId));
    await tx.delete(jobHelpers).where(eq(jobHelpers.runId, runId));
    // No start left to resume: a reopened chat starts a fresh session, told only what is left.
    await tx.update(stepRuns).set({ start: null, outputs: null, error: null }).where(eq(stepRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        error: sql`case when ${inArray(runs.error, BY_HAND)} then ${runs.error} else null end`,
        trigger: sql`case when ${runs.trigger} -> 'outputs' is null then ${runs.trigger} else jsonb_set(${runs.trigger}, '{outputs}', '{}'::jsonb) end`,
        wouldHave: null,
        proof: sql`(select jsonb_agg(case when p ->> 'kind' <> 'check' then p when p ? 'expected' then jsonb_set(p - 'output', '{branch}', '""') - 'sentBack' || (case when p ? 'sentBack' then jsonb_build_object('sentBack', (select jsonb_agg(b || '{"guidance":""}' order by m) from jsonb_array_elements(p -> 'sentBack') with ordinality as g(b, m))) else '{}'::jsonb end) else p - 'output' - 'sentBack' || (case when p ? 'sentBack' then jsonb_build_object('sentBack', (select jsonb_agg(b || '{"guidance":""}' order by m) from jsonb_array_elements(p -> 'sentBack') with ordinality as g(b, m))) else '{}'::jsonb end) end order by n) from jsonb_array_elements(${runs.proof}) with ordinality as e(p, n) where p ->> 'kind' not in ('claim', 'published'))`,
        contentRemovedAt: now,
      })
      .where(eq(runs.id, runId));
    await recordAudit(tx, {
      workspaceId: run.workspaceId,
      jobId: runId,
      ownerId: run.ownerId,
      actor: { type: "scheduler" },
      agentId: null,
      action: "workspace.contentRemoved",
      resource: { type: "job", id: runId },
    });
    return true;
  });
}
