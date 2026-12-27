import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { z } from "zod";
import { DailyRange } from "../audit/daily.ts";
import { auditDays, AuditPageInput, auditPage } from "../audit/procedures.ts";
import type { Db } from "../db/client.ts";
import { pollItems, RUN_STATUSES, runs, stepRuns, triggers } from "../db/schema.ts";
import { FIELD_TYPES } from "../data/fields.ts";
import { listRows, MAX_PAGE } from "../data/rows.ts";
import { tableCaller } from "../data/table-access.ts";
import { listTables } from "../data/tables.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import type { Admitted } from "../rpc/context.ts";
import { ofHiddenAgent } from "../spending/rows.ts";
import { openTrigger, triggerReader } from "../triggers/access.ts";
import { UsageRange, workspaceUsage } from "../spending/usage.ts";
import { runNotFound } from "../workspace/access.ts";
import { api } from "./gate.ts";

// The read API's calls, each running the read the app's own procedure runs, as the token's person in the token's
// workspace. They only read. What each returns is its output schema: a column added to a read stays out until it is there.

const Id = z.string().min(1).max(200);

const Job = z.object({
  id: z.string(),
  status: z.enum(RUN_STATUSES),
  startedAt: z.date().describe("When the Job was created"),
  finishedAt: z.date().nullable(),
  outputs: z
    .record(z.string(), z.string())
    .nullable()
    .describe("What the agent gave once it succeeded: `result` is its last message. Null until then, and once retention removed it"),
});

/**
 * The Job `which` names, as a person reads the workspace's Jobs (`visibleJobs`), but never one in a conversation, theirs or
 * shared included: a token is for scripts. Its agent's outputs only: what its trigger was told may be a row's values.
 */
async function readJob(context: { db: Db } & Pick<Admitted, "actorId" | "access">, which: SQL): Promise<z.infer<typeof Job>> {
  const [job] = await context.db
    .select({ id: runs.id, status: runs.status, startedAt: runs.createdAt, finishedAt: runs.finishedAt, outputs: stepRuns.outputs })
    .from(runs)
    .leftJoin(stepRuns, and(eq(stepRuns.runId, runs.id), eq(stepRuns.nodeId, JOB_STEP)))
    .where(and(which, visibleJobs(context), isNull(runs.conversationId)));
  if (!job) throw runNotFound();
  return job;
}

const job = api("jobs")
  .route({ method: "GET", path: "/jobs/{id}", summary: "Read a Job", tags: ["jobs"] })
  .input(z.object({ id: Id }))
  .output(Job)
  .handler(({ input, context }) => readJob(context, eq(runs.id, input.id)));

const delivery = api("jobs")
  .route({
    method: "GET",
    path: "/triggers/{triggerId}/deliveries/{key}",
    summary: "Read the Job a webhook delivery started",
    description:
      "`key` is the delivery's id: Stripe's event `id`, the Standard Webhooks `webhook-id`, else `X-GitHub-Delivery`, else `Idempotency-Key`. Not found until its Job has started.",
    tags: ["jobs"],
  })
  .input(z.object({ triggerId: Id, key: Id }))
  .output(Job)
  .handler(({ input, context }) => {
    // The delivery as it is stored (`triggers/webhooks.ts`), of a trigger its person may open, found by its unique key: `runs.cause_item_id` names it too, with no index.
    const stored = and(eq(pollItems.triggerId, input.triggerId), eq(pollItems.itemId, `key:${input.key}`));
    const found = context.db.select({ id: pollItems.runId }).from(pollItems).innerJoin(triggers, eq(triggers.id, pollItems.triggerId));
    return readJob(context, inArray(runs.id, found.where(and(stored, openTrigger(triggerReader(context))))));
  });

const tables = api("rows")
  .route({ method: "GET", path: "/tables", summary: "List the workspace's tables", tags: ["rows"] })
  .output(
    z.object({
      tables: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          plugin: z.string().nullable().describe("The plugin it is a table of"),
          rowCount: z.number().int(),
          updatedAt: z.date(),
        }),
      ),
    }),
  )
  .handler(async ({ context }) => ({
    tables: (await listTables(context.db, tableCaller(context))).map((t) => ({ ...t, plugin: t.plugin?.name ?? null })),
  }));

const rows = api("rows")
  .route({ method: "GET", path: "/tables/{tableId}/rows", summary: "List a table's rows, oldest first, a page at a time", tags: ["rows"] })
  .input(
    z.object({
      tableId: Id,
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
      limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(100),
    }),
  )
  .output(
    z.object({
      fields: z.array(
        z.object({ id: z.string(), name: z.string(), type: z.enum(FIELD_TYPES), choices: z.array(z.object({ id: z.string(), label: z.string() })) }),
      ),
      rows: z.array(
        z.object({
          id: z.string(),
          values: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
            .describe("By field id. A choice is its id, a reference a row's id, a file its id"),
          createdAt: z.date(),
          updatedAt: z.date(),
        }),
      ),
      total: z.number().int(),
    }),
  )
  .handler(({ input, context }) => listRows(context.db, tableCaller(context), input));

const audit = api("audit")
  .route({ method: "GET", path: "/audit", summary: "List the workspace's Audit, newest first, a page at a time", tags: ["audit"] })
  .input(AuditPageInput)
  .output(
    z.object({
      rows: z.array(
        z.object({
          id: z.string(),
          at: z.string(),
          actor: z.object({ type: z.string(), userId: z.string().optional(), runId: z.string().optional(), agentId: z.string().optional() }),
          actorName: z.string().nullable(),
          agentName: z.string().nullable(),
          action: z.string(),
          result: z.string(),
          jobId: z.string().nullable(),
          resourceType: z.string(),
          resourceId: z.string().nullable(),
          details: z.record(z.string(), z.unknown()),
        }),
      ),
      next: z.string().nullable().describe("The `cursor` of the next page, null on the last"),
    }),
  )
  .handler(({ input, context }) => auditPage(context, input));

const daily = api("audit")
  .route({ method: "GET", path: "/audit/daily", summary: "Count the workspace's Audit per day", tags: ["audit"] })
  .input(DailyRange)
  .output(
    z.object({
      timeZone: z.string(),
      days: z.array(
        z.object({
          date: z.string(),
          counts: z.object({
            jobsFinished: z.number().int(),
            jobsFailed: z.number().int(),
            questionsAsked: z.number().int(),
            approvalsGranted: z.number().int(),
            approvalsDenied: z.number().int(),
          }),
        }),
      ),
    }),
  )
  .handler(({ input, context }) => auditDays(context, input));

const usage = api("usage")
  .route({
    method: "GET",
    path: "/usage",
    summary: "Read the workspace's usage by day, harness, model and credential",
    description: "Days are in the workspace's budget time zone, amounts in millionths of a dollar. Days before `keptFrom` are no longer kept.",
    tags: ["usage"],
  })
  .input(UsageRange)
  .output(
    z.object({
      timeZone: z.string(),
      from: z.string(),
      to: z.string(),
      keptFrom: z.string(),
      rows: z.array(
        z.object({
          day: z.string(),
          harnessId: z.string().nullable(),
          harnessName: z.string().nullable(),
          provider: z.string().nullable(),
          model: z.string(),
          credential: z.enum(["key", "shared", "personal", "unknown"]),
          calls: z.number().int(),
          inputTokens: z.number().int().describe("Cached ones included"),
          cachedTokens: z.number().int(),
          outputTokens: z.number().int(),
          costMicros: z.number().int().describe("What the calls count toward the workspace's budgets"),
          valueMicros: z.number().int().describe("The tokens at list prices, whoever pays"),
          unpricedCalls: z.number().int(),
          estimatedCalls: z.number().int(),
        }),
      ),
    }),
  )
  // The gate let in a manager only, who reads every harness but those of private agents that aren't theirs (`spending.usage`).
  .handler(({ input, context }) =>
    workspaceUsage(context.db, context.access.workspaceId, { everyone: true, hidden: ofHiddenAgent(triggerReader(context)) }, input, new Date()),
  );

export const apiRouter = { jobs: { get: job, delivery }, tables: { list: tables, rows }, audit: { list: audit, daily }, usage };
