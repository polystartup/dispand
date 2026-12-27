import { and, count, desc, eq, inArray, isNull, not } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, questions, RUN_STATUSES, runs } from "../db/schema.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { JOBS_PAGE, visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { triggerReader } from "../triggers/access.ts";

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
    const { db } = context;
    const jobs = await db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        agentName: jobAgentNameFor(triggerReader(context)),
        triggerId: runs.triggerId,
        status: runs.status,
        cause: runs.cause,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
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
    const ids = jobs.map((j) => j.id);
    // One asked apart is its person's own, in their Inbox (`tools/ask-later.ts`): no Job waits for it.
    const open = ids.length
      ? await db
          .select({ runId: questions.runId, n: count() })
          .from(questions)
          .where(and(inArray(questions.runId, ids), eq(questions.status, "pending"), eq(questions.apart, false)))
          .groupBy(questions.runId)
      : [];
    return jobs.map(({ cause, ...job }) => ({ ...job, cause: cause?.kind ?? null, waiting: open.find((o) => o.runId === job.id)?.n ?? 0 }));
  },
};

/** Every read a page makes of Dispand itself, by its call's name: each given by one power (`pages/powers.ts`). */
export const PAGE_READS: PageRead[] = [jobsList];
