import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { questions, runs, workflowVersions } from "../db/schema.ts";
import { idleChatTurn, noQueuedChatInput } from "../engine/discovery.ts";
import { qualifies } from "../engine/routing.ts";
import { logError } from "../log.ts";
import { STOPPED } from "../engine/errors.ts";
import { CLOUD_SOURCE } from "../engine/harness.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { awaitingPersonalConsent } from "../questions/consent.ts";
import { listedEscalations } from "../questions/procedures.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { StorableText } from "../text.ts";
import { triggerReader } from "../triggers/access.ts";
import { readableRun } from "../workspace/access.ts";
import { hasRole } from "../workspace/authorize.ts";
import { unlessHeld } from "../workspace/gate.ts";

/** How much of the first user message names a conversation in history and search. */
export const TITLE_LENGTH = 80;
/** What a conversation may be doing, or be left in, as its lists say it. */
export const STATES = ["approval", "question", "failed", "working", "completed", "paused", "queued", "stopped", "waiting", "idle"] as const;
/** How many of their own conversations a person's list gives at most, and of those others share. */
const OWN_MAX = 1000;
const OTHERS_MAX = 100;
type Conversation = {
  id: string;
  scope: "personal" | "workspace";
  state: (typeof STATES)[number];
  title: string | null;
  agentName: string | null;
  agentId: string | null;
  triggerId: string | null;
  /** Whether the workspace reads it: always, for someone else's. */
  shared: boolean;
  /** Whose it is, for someone else's: null once they may no longer open its workspace. Always null for the reader's own. */
  startedBy: string | null;
  canContinue: boolean;
  /** For a conversation held in an AI host, its client's label (`connector/`), never its URL: listed "From {{client}}". */
  client: string | null;
  activityAt: Date;
};

/** The runs with a decision waiting for `personId`. */
// The AI host a connector conversation is held in, by its grant's label.
const clientOf = sql`(select connector_grants.label from connector_grants
  where runs.trigger->>'type' = 'connector' and connector_grants.id = runs.trigger->>'grantId')`;

const asking = (db: Db, personId: string) =>
  db
    .select({ id: questions.runId })
    .from(questions)
    .where(and(eq(questions.addresseeId, personId), eq(questions.status, "pending"), inArray(questions.kind, ["question", "approval"])));

/**
 * A person's own conversations in the selected workspace, and those others share with it, by whose they are. Filter and
 * rank before applying each audience's limit. Without a search, every one of the person's own is in the list, whatever
 * state it is left in: `own` of them at a time, as the sidebar shows more; `others` of those others share.
 */
export const conversations = memberProcedure
  .use(notJob)
  .input(
    z.object({
      query: StorableText(120).trim().min(1).optional(),
      states: z.array(z.enum(STATES)).max(STATES.length).optional(),
      runId: z.string().min(1).optional(),
      own: z.number().int().min(1).max(OWN_MAX).default(10),
      others: z.number().int().min(1).max(OTHERS_MAX).default(3),
    }),
  )
  .handler(async ({ context, input }) => {
    const { db, access, actorId } = context;
    const readable = readableRun({ db, ownerId: actorId });
    const field = sql`coalesce(runs.def, workflow_versions.def)->'trigger'->'field'`;
    const visibleChat = and(eq(runs.workspaceId, access.workspaceId), readable, sql`(${field})->>'type' = 'chat'`);
    const savedVersion = and(eq(workflowVersions.workflowId, runs.workflowId), eq(workflowVersions.version, runs.version));
    const visibleIds = db.select({ id: runs.id }).from(runs).leftJoin(workflowVersions, savedVersion).where(visibleChat);
    const consent = awaitingPersonalConsent(actorId);
    const search = input.query;
    const searchText = search
      ? sql`strpos(lower(title), lower(${search})) > 0 or strpos(lower("agentName"), lower(${search})) > 0 or strpos(lower("startedBy"), lower(${search})) > 0`
      : undefined;
    const selected = input.states?.length ? inArray(sql`state`, input.states) : undefined;
    const filter = or(searchText, selected);
    // Without a search, only open runs, those with a decision waiting for the reader (a stopped chat keeps its
    // checkpoint's) and each audience's latest ended ones (the reader's own failures first, as they rank) can reach the
    // top of its list: summarizing every readable run would grow with the history.
    // `workspace`: someone else's conversation, read once they share it.
    const workspaceScope = sql`(${runs.ownerId} is distinct from ${actorId})`;
    const latestEnded = (inWorkspace: boolean) =>
      db
        .select({ id: runs.id })
        .from(runs)
        .leftJoin(workflowVersions, savedVersion)
        .where(
          and(
            visibleChat,
            inArray(runs.status, ["succeeded", "failed"]),
            // Someone else's stopped one never ranks (below): it takes no place of one that does.
            inWorkspace ? and(workspaceScope, sql`${runs.error} is distinct from ${STOPPED}`) : sql`not ${workspaceScope}`,
          ),
        )
        .orderBy(
          ...(inWorkspace ? [] : [sql`(${runs.status} = 'failed' and ${runs.error} is distinct from ${STOPPED}) desc`]),
          sql`coalesce(${runs.finishedAt}, ${runs.createdAt}) desc`,
        )
        // shortcut: cut by the end, while the list orders by the latest activity, which may follow it (a late answer); a
        // hundred more than shown cover that. Past it, such a one shows further down: keep each run's latest activity then.
        .limit((inWorkspace ? input.others : input.own) + 100);
    // One run asked by id (a conversation outside the lists) skips the shortlist and the ranking cut.
    const shortlist =
      filter || input.runId
        ? undefined
        : or(
            inArray(runs.status, ["running", "waiting"]),
            inArray(runs.id, asking(db, actorId)),
            inArray(runs.id, latestEnded(true)),
            inArray(runs.id, latestEnded(false)),
          );
    const stale: string[] = [];
    // The hop check and ranking see one snapshot. A failed check hides just that decision.
    const result = await db.transaction(
      async (tx) => {
        const routed = await listedEscalations(
          tx,
          actorId,
          access.workspaceId,
          and(inArray(questions.runId, visibleIds), input.runId ? eq(questions.runId, input.runId) : undefined),
        );
        const eligible: string[] = [];
        for (const question of routed) {
          if (!question.runId) continue;
          const escalation = { ...question, runId: question.runId };
          try {
            if (await tx.transaction((savepoint) => qualifies(savepoint, escalation))) eligible.push(question.id);
            else stale.push(question.id);
          } catch (error) {
            logError("conversation escalation check failed", error, { ref: question.id });
          }
        }
        const verified = eligible.length ? sql`questions.id in (select jsonb_array_elements_text(${JSON.stringify(eligible)}::jsonb))` : sql`false`;
        return tx.execute(sql`
      with summary as (
        select runs.id,
          case when ${workspaceScope} then 'workspace' else 'personal' end as scope,
          runs.shared_at is not null as shared, starter.name as "startedBy",
          runs.agent_id as "agentId", runs.trigger_id as "triggerId", ${clientOf} as client,
          coalesce(${jobAgentNameFor(triggerReader(context))}, field_agent.name) as "agentName",
          coalesce(runs.content_removed_at is null and runs.owner_id = ${actorId} and agents.id = triggers.agent_id and triggers.enabled and triggers.kind = 'manual'
            and triggers.config->>'placement' = 'chat' and triggers.id = (${field})->>'id'
            and agents.id = (${field})->>'agentId'
            and (steps.chat_open or (steps.chat_ended_with_run and not steps.other_failure)), false) as "canContinue",
          coalesce(nullif(trim(regexp_replace((select left(text, ${TITLE_LENGTH}) from messages
            where run_id = runs.id and role = 'user' order by position limit 1), '[[:space:]]+', ' ', 'g')), ''), (${field})->>'label') as title,
          greatest(runs.created_at, runs.finished_at, turns.latest, decisions.latest, steps.latest) as "activityAt",
          case
            when decisions.approval then 'approval'
            when decisions.question then 'question'
            when runs.status = 'failed' then case when runs.error = ${STOPPED} then 'stopped' else 'failed' end
            when runs.status = 'succeeded' then 'completed'
            when roots.state = 'paused' then 'paused'
            when steps.working then 'working'
            when steps.paused then 'paused'
            when steps.queued then 'queued'
            when runs.status = 'running' and turns.last_assistant > coalesce(turns.last_user, 0) and steps.done_reply then 'completed'
            when runs.status = 'waiting' or steps.waiting then 'waiting'
            else 'idle' end as state
        from runs
        left join workflow_versions on ${savedVersion}
        left join agents on agents.id = runs.agent_id
        left join agents field_agent on runs.source = 'workflow' and field_agent.id = (${field})->>'agentId'
          and field_agent.workspace_id = runs.workspace_id
        left join triggers on triggers.id = runs.trigger_id
        left join roots on roots.id = runs.root_id
        left join "user" starter on starter.id = runs.owner_id and starter.id <> ${actorId} and ${hasRole(db, runs.ownerId, runs.workspaceId)}
        cross join lateral (
          select max(created_at) as latest, max(position) filter (where role = 'assistant') as last_assistant,
            max(position) filter (where role = 'user') as last_user
          from messages where run_id = runs.id and role in ('assistant','user')
        ) turns
        cross join lateral (
          select bool_or((questions.kind = 'approval' and questions.status = 'pending') or (${consent})) as approval,
            bool_or(questions.kind = 'question' and questions.status = 'pending') as question,
            greatest(max(questions.created_at),max(questions.answered_at)) as latest
          from questions left join step_runs on step_runs.id = questions.step_run_id
          where questions.run_id = runs.id and questions.kind in ('question','approval')
            and ((questions.addressee_id = ${actorId} and (questions.status <> 'pending' or questions.route is null or ${verified})) or (${consent}))
        ) decisions
        cross join lateral (
          select bool_or(node_id = runs.trigger_id and status in ('pending','running','waiting') and runs.status in ('running','waiting')) as chat_open,
            bool_or(node_id = runs.trigger_id and status = runs.status and runs.status in ('failed','succeeded')) as chat_ended_with_run,
            bool_or(node_id <> runs.trigger_id and status = 'failed' and started_at is not null) as other_failure,
            bool_or(status = 'running' and queued_at is null and pending_action->>'paused' is null and
            (working or (pending_action is null and session_id is not null and runner_id <> ${CLOUD_SOURCE} and turn_status = 'running')
              or (session_id is null and started_at is not null and exists (
              select 1 from jsonb_array_elements(coalesce(runs.def, workflow_versions.def)->'steps') node
              where node->>'id' = step_runs.node_id and node->>'type' in ('data','tool')
            )))) as working,
            bool_or(status in ('pending','running','waiting') and not working and queued_at is null and pending_action->>'paused' is not null) as paused,
            bool_or(queued_at is not null) as queued, bool_or(status = 'waiting') as waiting,
            bool_or(${idleChatTurn} and (runs.owner_id is distinct from ${actorId} or ${noQueuedChatInput})) as done_reply, greatest(max(started_at), max(finished_at), max(queued_at), max(idle_since)) as latest
          from step_runs where step_runs.run_id = runs.id
        ) steps
        where ${and(visibleChat, shortlist, input.runId ? eq(runs.id, input.runId) : undefined)}
      ), prioritized as (
        -- Someone else's failure is theirs to see to: to this reader, one more ended conversation. Only someone else's leaves
        -- the list for its state (6).
        select summary.*, case when state = 'approval' then 1 when state = 'question' then 2 when state = 'failed' and scope = 'personal' then 3
          when state = 'working' then 4 when state in ('completed', 'failed') or scope = 'personal' then 5 else 6 end as priority from summary
      ), ranked as (
        select prioritized.*, row_number() over (partition by scope order by
          ${filter ? sql`` : sql`priority,`} "activityAt" desc, id desc) as position
        from prioritized where ${input.runId ? sql`true` : (filter ?? sql`priority < 6`)}
      )
      select id, scope, state, title, "agentName", "agentId", "triggerId", shared, "startedBy", "canContinue", client, "activityAt"
      from ranked where position <= ${input.runId || filter ? sql`10` : sql`case when scope = 'personal' then ${input.own}::int else ${input.others}::int end`} order by scope, position
    `);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    // The engine rechecks under its run lock before moving a stale hop. Never nest that write inside the read transaction.
    for (const id of stale) {
      try {
        await unlessHeld(() => context.engine.checkEscalation(id, { type: "user", userId: actorId }));
      } catch (error) {
        logError("conversation escalation reroute failed", error, { ref: id });
      }
    }
    return (result as unknown as { rows: Conversation[] }).rows.map((row) => ({ ...row, activityAt: new Date(row.activityAt) }));
  });
