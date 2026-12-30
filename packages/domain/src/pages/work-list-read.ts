import { limitsOpenToAll } from "../access/limits.ts";
import { everyone } from "../access/kinds.ts";
import { and, eq, isNull, not, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { reachOf, tableCaller } from "../data/table-access.ts";
import { inSnapshot } from "../db/client.ts";
import { agents, runs, TAKE_OUTCOMES, TAKE_STATES, triggers, user } from "../db/schema.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import { type Language, message, type MessageKey, rendered } from "../messages/index.ts";
import { takeList } from "../triggers/work-list.ts";
import type { PageRead } from "./reads.ts";

// A table's work lists, for a page that shows what a team of agents has to do: the lists `triggers.workList` gives its own
// screen, from the same function (`takeList`), so the same order and the same reasons. Never a private trigger's, nor a
// private agent's; a row's Job state only of a Job the page rule lets through (`visibleJobs`, no conversation's, none
// marked for managers, even for a manager).

const PageWorkList = z.object({
  triggerId: z.string(),
  triggerName: z.string(),
  agentId: z.string(),
  agentName: z.string().describe("Who takes its rows"),
  decision: z
    .object({
      outcome: z.enum(TAKE_OUTCOMES).describe("What the last pick decided: took a row, or why none was taken"),
      reason: z.string().describe("That decision in a sentence, as the table's Work list says it, in the opener's language"),
      until: z.date().nullable().describe("Held by a budget: until when, if it has an end"),
      places: z.number().int().nullable().describe("Null for an agent on tags: its places are spread over the harnesses they match"),
      working: z.number().int().nullable(),
      notGiven: z.boolean().describe("Refused because the agent wasn't given this table"),
      decidedAt: z.date(),
    })
    .nullable()
    .describe("Null before its first pick"),
  waiting: z.array(z.object({ rowId: z.string(), position: z.number().int().describe("1: the next taken"), waitingSince: z.date() })),
  taken: z.array(z.object({ rowId: z.string(), takenAt: z.date().nullable() })).describe("Being worked on, by its agent"),
  ended: z.array(z.object({ rowId: z.string(), state: z.enum(TAKE_STATES), takenAt: z.date().nullable() })).describe("The latest that ended"),
});

/** The lists a table's read gives at most: a table has few Take next triggers. */
const SHOWN_LISTS = 20;

type Decision = NonNullable<Awaited<ReturnType<typeof takeList>>["decision"]>;

/** A decision's sentence, as the Work list screen picks it (`WorkList.tsx`): a budget's without its date, which the page formats from `until`. */
function reasonOf(decision: Decision, rule: boolean): { key: MessageKey; values: Record<string, number> } {
  const at = "triggers.take.reason";
  if (decision.outcome === "budget") return { key: `${at}.budgetNoEnd`, values: {} };
  if (decision.outcome === "refused" && decision.notGiven) return { key: `${at}.notGiven`, values: {} };
  // On tags, the counts are the one harness the pick tried, not all those the tags match: none is said.
  if (decision.outcome === "full" && rule) return { key: `${at}.fullRule`, values: {} };
  if (decision.outcome === "took" && rule) return { key: `${at}.tookRule`, values: {} };
  return { key: `${at}.${decision.outcome}` as MessageKey, values: { working: decision.working, places: decision.places } };
}

/**
 * The Take next lists of a table the page's power names (`seeWorkLists`) and its opener may open: each of a workspace
 * trigger of a workspace agent, by name. What is next, what its agent works on since when, the latest that ended, and why
 * rows wait. Ids, positions, states, kinds, counts and times: never a value of a row (the page reads those with `read`).
 */
export const workListRead: PageRead = {
  name: "work_list",
  input: z.object({ tableId: z.string().max(64) }),
  output: z.array(PageWorkList),
  read: async (context, { tableId }: { tableId: string }) => {
    const { access } = context;
    const [person] = await context.db.select({ language: user.language }).from(user).where(eq(user.id, context.actorId));
    const language: Language = person?.language === "fr" ? "fr" : "en";
    const readable = and(
      visibleJobs({ ...context, job: undefined }),
      isNull(runs.conversationId),
      not(runs.managersOnly),
      limitsOpenToAll(context.db, runs, sql`${context.access.workspaceId}`),
    );
    // One snapshot: what may be read is checked with what is read, whatever changes meanwhile.
    return inSnapshot(context.db, async (tx) => {
      // One it doesn't name, or one its opener may not open, is not found, as opening the table isn't; "all" never reaches one only managers open.
      const { within, known } = await reachOf(tx, tableCaller(context), context.given as string[] | "all", [tableId]);
      if (!within || !known) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
      const taking = (
        await tx
          .select({ id: triggers.id, name: triggers.name, agentId: triggers.agentId, agentName: agents.name, config: triggers.config })
          .from(triggers)
          .innerJoin(agents, eq(agents.id, triggers.agentId))
          .where(and(eq(agents.workspaceId, access.workspaceId), everyone("trigger"), everyone("agent")))
          .orderBy(triggers.name, triggers.id)
      )
        .filter((t) => t.config.kind === "primitive" && !!t.config.take && t.config.tableId === tableId)
        .slice(0, SHOWN_LISTS);
      const lists = [];
      // One after another: a list ranks its rows, and a table's lists are few.
      for (const trigger of taking) {
        const { decision, rule, waiting, taken, ended } = await takeList(tx, trigger, tableId, readable);
        const reason = decision && reasonOf(decision, rule);
        lists.push({
          triggerId: trigger.id,
          triggerName: trigger.name,
          agentId: trigger.agentId,
          agentName: trigger.agentName,
          decision: decision && {
            outcome: decision.outcome,
            reason: rendered(language, reason!.key, reason!.values),
            until: decision.until,
            places: rule ? null : decision.places,
            working: rule ? null : decision.working,
            notGiven: decision.notGiven,
            decidedAt: decision.decidedAt,
          },
          waiting,
          taken,
          ended,
        });
      }
      return lists;
    });
  },
};
