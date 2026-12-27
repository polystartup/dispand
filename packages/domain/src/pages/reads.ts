import { and, desc, eq, gte, isNull, lt, not, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, questions, RUN_STATUSES, runs, spendingCalls } from "../db/schema.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { JOBS_PAGE, visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { add, NONE, type Spend, spendColumns, spendOf, total } from "../spending/rows.ts";
import { workspaceSpending } from "../spending/settings.ts";
import { PRIVATE_AGENT, triggerReader } from "../triggers/access.ts";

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
});

/** A read a page makes: its input, read as a procedure's (a published page may send fields it ignores), and what it answers. */
export type PageRead = {
  name: string;
  input: z.ZodType;
  output: z.ZodType;
  read: (context: { db: Db } & Pick<Admitted, "actorId" | "access">, input: never) => Promise<unknown>;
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
      })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(
        and(
          visibleJobs(context),
          isNull(runs.conversationId),
          not(runs.managersOnly),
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
 * What the workspace spent this month: its total against its budget, and by agent, most spent first. Every private agent's
 * work, the reader's own included, is one unnamed line (`private: true`), even to a manager: a page never tells whose private
 * agent spends, nor what. Never by person: a person's own subscription costs nothing and isn't here.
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
        agentId: z.string().nullable().describe("Null for private work, and once the agent was deleted"),
        name: z.string().nullable().describe("Null for private work"),
        private: z.boolean(),
        estimatedMicros: Micros,
        subscriptionMicros: Micros,
      }),
    ),
  }),
  read: async ({ db, access }) => {
    const { month } = await workspaceSpending(db, access.workspaceId, new Date());
    // Private as the agent is now, or, once it is deleted, as its calls recorded it.
    const rows = await db
      .select({
        agentId: spendingCalls.agentId,
        name: sql<string | null>`coalesce(${agents.name}, ${spendingCalls.agentName})`,
        private: sql<boolean>`coalesce(${agents.access} <> 'workspace', ${spendingCalls.agentName} = ${PRIVATE_AGENT}, false)`,
        live: sql<boolean>`${agents.id} is not null`,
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
      .groupBy(spendingCalls.agentId, spendingCalls.agentName, agents.id, agents.name, agents.access);
    const lines = new Map<string, { agentId: string | null; name: string | null; private: boolean; spend: Spend }>();
    for (const row of rows) {
      const key = row.private ? "private" : (row.agentId ?? `name:${row.name ?? ""}`);
      const line =
        lines.get(key) ??
        lines
          .set(
            key,
            row.private
              ? { agentId: null, name: null, private: true, spend: NONE }
              : { agentId: row.live ? row.agentId : null, name: row.name, private: false, spend: NONE },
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
        .sort((a, b) => total(b.spend) - total(a.spend) || (a.name ?? "").localeCompare(b.name ?? ""))
        .map(({ spend, ...line }) => ({ ...line, ...spend })),
    };
  },
};

/** Every read a page makes of Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_READS: PageRead[] = [jobsList, spendingMonth];
