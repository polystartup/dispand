import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { audit, organizations, questions, runs, workspaces } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";

const traces = tracer("agents");
const WINDOW_DAYS = 30;
const WINDOW_MS = WINDOW_DAYS * 86_400_000;

/**
 * An action's use by one agent in the last 30 days. `people`: how many answered. `ran`: its calls made without asking;
 * null when that isn't known.
 */
export type ActionCounts = { asked: number; allowed: number; declined: number; people: number; ran: number | null };

const counted = (where: ReturnType<typeof sql>) => sql<number>`(count(*) filter (where ${where}))::int`;

/**
 * How each action of these tools was answered and ran in the agent's Jobs in the last 30 days, private conversations'
 * included: whoever reads the agent sees them, so numbers only, never a name, an id or a word of a Job.
 */
export function actionCounts(
  db: Db,
  agent: { id: string; workspaceId: string },
  tools: { id: string; kind: string }[],
): Promise<(toolId: string, action: string) => ActionCounts> {
  return inSpan(traces, "agents.action_counts", { "dispand.agent.id": agent.id }, errorKind, async () => {
    const ids = tools.map((t) => t.id);
    const since = new Date(Date.now() - WINDOW_MS);
    const askedTool = sql<string>`${questions.about}->>'toolId'`;
    const askedAction = sql<string>`${questions.about}->>'action'`;
    const decision = sql`${questions.answer}->>'decision'`;
    const asked = ids.length
      ? await db
          .select({
            toolId: askedTool,
            action: askedAction,
            asked: sql<number>`count(*)::int`,
            allowed: counted(sql`${decision} in ('allow', 'allow-always')`),
            declined: counted(sql`${decision} = 'deny'`),
            people: sql<number>`(count(distinct ${questions.answeredBy}->>'userId'))::int`,
          })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .where(and(eq(runs.agentId, agent.id), eq(runs.workspaceId, agent.workspaceId), gte(questions.createdAt, since), inArray(askedTool, ids)))
          .groupBy(sql`1`, sql`2`)
      : [];
    const calledAction = sql<string>`${audit.details}->>'action'`;
    const calls = ids.length
      ? await db
          .select({
            toolId: audit.resourceId,
            action: calledAction,
            ran: counted(sql`${audit.details}->>'personAsked' = 'no'`),
            // Rows from before `personAsked` was kept don't say.
            unknown: counted(sql`${audit.details}->>'personAsked' is null and ${audit.result} <> 'refused'`),
          })
          .from(audit)
          .where(
            and(
              eq(audit.workspaceId, agent.workspaceId),
              eq(audit.action, "tool.call"),
              gte(audit.at, since),
              eq(audit.actorAgentId, agent.id),
              inArray(audit.resourceId, ids),
            ),
          )
          .groupBy(audit.resourceId, sql`2`)
      : [];
    // An Audit kept for less has already lost some of these calls.
    const [org] = await db
      .select({ days: organizations.auditRetentionDays })
      .from(workspaces)
      .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
      .where(eq(workspaces.id, agent.workspaceId));
    const kept = !!org && org.days >= WINDOW_DAYS;
    // A runner tool's calls go from the CLI to its runner: the server records none.
    const onRunner = new Set(tools.filter((t) => t.kind === "runner").map((t) => t.id));
    return (toolId, action) => {
      const q = asked.find((r) => r.toolId === toolId && r.action === action);
      const c = calls.find((r) => r.toolId === toolId && r.action === action);
      return {
        asked: q?.asked ?? 0,
        allowed: q?.allowed ?? 0,
        declined: q?.declined ?? 0,
        people: q?.people ?? 0,
        ran: !kept || onRunner.has(toolId) || c?.unknown ? null : (c?.ran ?? 0),
      };
    };
  });
}
