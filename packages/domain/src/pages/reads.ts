import { limitsOpenToAll } from "../access/limits.ts";
import { and, desc, eq, gte, isNull, lt, not, sql } from "drizzle-orm";
import type { SecretBox } from "../secrets.ts";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, questions, RUN_STATUSES, runs, spendingCalls, TRIGGER_KINDS, triggers } from "../db/schema.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { startedBy, switchable, type Switched } from "./acts.ts";
import { JOBS_PAGE, visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { AuditDetails } from "../audit/model.ts";
import { AuditCursorError, AuditListInput, listAudit } from "../audit/list.ts";
import { ORPCError } from "@orpc/server";
import { message } from "../messages/index.ts";
import { personScope } from "../data/table-access.ts";
import { can } from "../workspace/permissions.ts";
import { add, NONE, type Spend, spendColumns, spendOf, total } from "../spending/rows.ts";
import { workspaceSpending } from "../spending/settings.ts";
import { isRestricted } from "../access/kinds.ts";
import { closedAgentName, triggerReader } from "../triggers/access.ts";
import { agentsOverview } from "./agent-acts.ts";
import { budgetsOverview, pricesOverview } from "./budget-acts.ts";
import { peopleList, teamsOverview } from "./people-acts.ts";
import { INVITE_READS } from "./invite-acts.ts";
import { PLUGIN_READS } from "./plugin-acts.ts";
import { toolPermissions } from "./tool-acts.ts";
import { approvalsMine } from "./requests.ts";
import { timelineRead } from "./timeline-read.ts";
import { triggerEventsRead } from "./trigger-events-read.ts";
import { workListRead } from "./work-list-read.ts";

// What a page reads of Dispand itself, beyond its tables. A page's code is someone else's, approved by someone else, and
// it may send what it holds anywhere: so, as the read API's (`api/router.ts`), each read answers its output schema alone,
// and never a run of a conversation, the reader's own included (a chat, what it consulted, a private agent's or trigger's
// Job), nor a run marked for managers: a manager opening a page reads there what any member reads.

const Id = z.string().max(64);

const PageJob = z.object({
  id: z.string(),
  agentId: z.string().nullable().describe("Null once the agent was deleted"),
  agentName: z.string().nullable(),
  triggerId: z.string().nullable(),
  status: z.enum(RUN_STATUSES),
  cause: z.string().nullable().describe("What started it: user, schedule, event, poll, webhook, consult, page..."),
  createdAt: z.date(),
  finishedAt: z.date().nullable(),
  waiting: z.number().int().describe("Its Questions and Approvals still waiting for a person"),
  mine: z.boolean().describe("The person who has the page open started it themselves: theirs to stop"),
});

/**
 * A read a page makes: its input, read as a procedure's (a published page may send fields it ignores), and what it answers,
 * with what its power names (`given`).
 */
export type PageRead = {
  name: string;
  input: z.ZodType;
  output: z.ZodType;
  /** `pageId`: the page whose power allows the read; `secrets`: to key a digest, never to open a secret. */
  read: (context: { db: Db; secrets: SecretBox; given: unknown; pageId: string } & Pick<Admitted, "actorId" | "access">, input: never) => Promise<unknown>;
};

/**
 * The workspace's latest Jobs, newest first, of one agent or trigger or with one status if given: what started each, how it
 * goes, and how many of its Questions and Approvals wait. Never what it was told, what it said, or its error's words.
 */
const jobsList: PageRead = {
  name: "jobs_list",
  input: z.object({ agentId: Id.optional(), triggerId: Id.optional(), status: z.enum(RUN_STATUSES).optional() }),
  output: z.array(PageJob),
  read: async (context, input: { agentId?: string; triggerId?: string; status?: (typeof RUN_STATUSES)[number] }) => {
    // Counted in the statement that checks the Job may be read: one asked apart is its person's own, in their Inbox (`tools/ask-later.ts`).
    const waiting = sql<number>`(select count(*)::int from ${questions} where ${questions.runId} = ${runs.id} and ${questions.status} = 'pending' and not ${questions.apart})`;
    const jobs = await context.db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        agentName: jobAgentNameFor(triggerReader(context)),
        triggerId: runs.triggerId,
        status: runs.status,
        cause: runs.cause,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
        waiting,
        mine: startedBy(context.actorId),
      })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(
        and(
          visibleJobs(context),
          isNull(runs.conversationId),
          not(runs.managersOnly),
          limitsOpenToAll(context.db, runs, sql`${context.access.workspaceId}`),
          input.agentId ? eq(runs.agentId, input.agentId) : undefined,
          input.triggerId ? eq(runs.triggerId, input.triggerId) : undefined,
          input.status ? eq(runs.status, input.status) : undefined,
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(JOBS_PAGE);
    return jobs.map(({ cause, ...job }) => ({ ...job, cause: cause?.kind ?? null }));
  },
};

const Micros = z.number().int().describe("Millionths of the workspace's currency");

/**
 * What the workspace spent this month: its total against its budget, and by agent, most spent first. As a member reads it in
 * the app, even for a manager (a page's powers never carry the opener's manager reach): the reader's own private agents' work
 * is one unnamed line (`private: true`), and another person's, or one deleted while private, is only in the total, never
 * told apart. Never by person: a person's own subscription costs nothing and isn't here.
 */
const spendingMonth: PageRead = {
  name: "spending_month",
  input: z.object({}),
  output: z.object({
    month: z.object({
      start: z.date(),
      end: z.date(),
      estimatedMicros: Micros.describe("Charged, as estimated from each call's price"),
      subscriptionMicros: Micros.describe("Used through a runner's plan login, which no bill charges"),
      limitMicros: Micros.nullable().describe("The month's budget; null when it has none"),
      reached: z.boolean(),
    }),
    agents: z.array(
      z.object({
        agentId: z.string().nullable().describe("Null for your private work, and once the agent was deleted"),
        name: z.string().nullable().describe("Null for your private work"),
        private: z.boolean().describe("Your own private agents' work, in one line"),
        estimatedMicros: Micros,
        subscriptionMicros: Micros,
      }),
    ),
  }),
  read: async ({ db, actorId, access }) =>
    // One snapshot: the total and what each agent spent agree, whatever is recorded meanwhile.
    db.transaction(
      async (tx) => {
        const { month } = await workspaceSpending(tx, access.workspaceId, new Date());
        const rows = await tx
          .select({
            agentId: spendingCalls.agentId,
            recorded: spendingCalls.agentName,
            live: sql<boolean>`${agents.id} is not null`,
            name: agents.name,
            access: agents.access,
            ownerId: agents.ownerId,
            ...spendColumns,
          })
          .from(spendingCalls)
          .leftJoin(agents, eq(agents.id, spendingCalls.agentId))
          .where(
            and(
              eq(spendingCalls.workspaceId, access.workspaceId),
              gte(spendingCalls.at, month.start),
              lt(spendingCalls.at, month.end),
              eq(spendingCalls.personal, false),
            ),
          )
          .groupBy(spendingCalls.agentId, spendingCalls.agentName, agents.id, agents.name, agents.access, agents.ownerId);
        // A deleted agent is private if any of its calls recorded it so, whatever it was called before (`monthReads`).
        const wasPrivate = new Set(rows.flatMap((r) => (!r.live && closedAgentName(r.recorded) ? [r.agentId ?? ""] : [])));
        const lines = new Map<string, { agentId: string | null; name: string | null; private: boolean; spend: Spend }>();
        for (const row of rows) {
          const isPrivate = row.live ? isRestricted({ access: row.access ?? "" }) : wasPrivate.has(row.agentId ?? "");
          // Another person's, or one deleted while private: in the total alone.
          if (isPrivate && !(row.live && row.ownerId === actorId)) continue;
          const key = isPrivate ? "private" : (row.agentId ?? `name:${row.recorded ?? ""}`);
          const line =
            lines.get(key) ??
            lines
              .set(
                key,
                isPrivate
                  ? { agentId: null, name: null, private: true, spend: NONE }
                  : { agentId: row.live ? row.agentId : null, name: row.name ?? row.recorded, private: false, spend: NONE },
              )
              .get(key)!;
          line.spend = add(line.spend, spendOf(row));
        }
        return {
          month: {
            start: month.start,
            end: month.end,
            estimatedMicros: month.estimatedMicros,
            subscriptionMicros: month.subscriptionMicros,
            limitMicros: month.limitMicros,
            reached: month.reached,
          },
          agents: [...lines.values()]
            .sort((x, y) => total(y.spend) - total(x.spend) || (x.name ?? "").localeCompare(y.name ?? ""))
            .map(({ spend, ...line }) => ({ ...line, ...spend })),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
};

/** The triggers a page turns on and off (`switchTriggers`), by agent then name: whether each is on, never its instructions or settings. */
const triggersStatus: PageRead = {
  name: "triggers_status",
  input: z.object({}),
  output: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      agentId: z.string(),
      agentName: z.string(),
      kind: z.enum(TRIGGER_KINDS),
      enabled: z.boolean(),
    }),
  ),
  read: (context) =>
    context.db
      .select({ id: triggers.id, name: triggers.name, agentId: agents.id, agentName: agents.name, kind: triggers.kind, enabled: triggers.enabled })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(switchable(context.access.workspaceId, context.given as Switched))
      .orderBy(agents.name, triggers.name, triggers.id),
};

/**
 * The workspace's Audit, newest first, a page at a time, as its manager reads it in Dispand (`readAudit`, manager rights): what
 * each person, Job, agent and the scheduler did, on what, how it ended, ids, names, counts and kinds; never people's sign-ins,
 * password changes or two-factor (`ACCOUNT_ACTIONS`), as for a Job. Filtered as an agent's `audit_list`, never by person.
 */
const auditList: PageRead = {
  name: "audit_list",
  input: AuditListInput,
  output: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        at: z.string(),
        action: z.string(),
        result: z.string(),
        actorType: z.string(),
        actorName: z.string().nullable().describe("A person's name as it is now"),
        agentName: z.string().nullable(),
        jobId: z.string().nullable(),
        resourceType: z.string().nullable(),
        resourceId: z.string().nullable(),
        details: AuditDetails,
      }),
    ),
    next: z.string().nullable().describe("Give it as cursor for the next page"),
  }),
  read: async (context, { cursor, ...filter }: z.infer<typeof AuditListInput>) => {
    const { workspaceId } = context.access;
    // Read the Audit, held now; and, as the app's own list, no row of a table only managers open unless the person manages.
    if (!(await can(context.db, workspaceId, context.actorId, "audit"))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
    const tables = await personScope(context.db, workspaceId, context.actorId);
    const listed = await listAudit(context.db, { id: context.actorId, noAccounts: true }, workspaceId, filter, cursor, tables).catch((err: unknown) => {
      // As the app's own list says it (`auditPage`).
      if (err instanceof AuditCursorError) throw new ORPCError("BAD_REQUEST", message("audit.badCursor"));
      throw err;
    });
    const { rows, next } = listed;
    return {
      rows: rows.map((r) => ({
        id: r.id,
        at: r.at,
        action: r.action,
        result: r.result,
        actorType: r.actor.type,
        actorName: r.actorName,
        agentName: r.agentName,
        jobId: r.jobId,
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        details: r.details,
      })),
      next,
    };
  },
};

/** Every read a page makes of Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_READS: PageRead[] = [
  jobsList,
  spendingMonth,
  triggersStatus,
  auditList,
  approvalsMine,
  agentsOverview,
  budgetsOverview,
  pricesOverview,
  teamsOverview,
  toolPermissions,
  ...PLUGIN_READS,
  ...INVITE_READS,
  peopleList,
  workListRead,
  triggerEventsRead,
  timelineRead,
];
