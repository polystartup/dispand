import { and, eq, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { pageRequests, questions, runs, spending, workspaces } from "../db/schema.ts";
import { type Language, rendered } from "../messages/index.ts";
import { hiddenSource, withOwnNames } from "../spending/items.ts";

// What a notice tells of, by push (`push/sender.ts`) or by e-mail (`notifications/email.ts`).

/**
 * A pending Inbox item, never a consult, nor a check's end-of-tries Question while its trigger's decider still looks at it
 * (`engine/check-decider.ts`): told once it left it, or its time is up. Of the notices, only a reached budget's item and a limit-per-Job item.
 */
export const asked = and(
  eq(questions.status, "pending"),
  ne(questions.kind, "consult"),
  sql`not exists (select 1 from ${questions} as "deciding" where "deciding"."decides" = ${questions.id} and "deciding"."status" = 'pending')`,
);
export const toldKinds = or(ne(questions.kind, "notice"), sql`${questions.payload}->>'notice' in ('reached', 'jobLimit')`);
/** An item's workspace: its run's, for a notice its spending row's, or for a page's request its page's (each joined by its query). */
export const ofItem = eq(workspaces.id, sql`coalesce(${runs.workspaceId}, ${spending.workspaceId}, ${pageRequests.workspaceId})`);

/** A waiting Inbox item as a push or an e-mail names it. */
type Item = {
  kind: string;
  payload: typeof questions.$inferSelect.payload;
  spendingId?: string | null;
  pageRequestId?: string | null;
  ownerId: string;
  agentName: string | null;
  workflowName: string | null;
  trial?: boolean;
};

/**
 * What a push for `count` items says, by the newest: whose budget holds work or whose limit per Job is reached, never an amount nor whether a budget was spent, nor a Job hidden from its recipient.
 * `label`: how a name a member wrote is put in it (an e-mail's `mailLabel`).
 */
export async function itemText(
  db: Db,
  { kind, payload: stored, spendingId, pageRequestId, ownerId, agentName, workflowName, trial }: Item,
  language: Language,
  count: number,
  label = (name: string) => name,
): Promise<string> {
  // A page's request: never who asked, the page's title nor what it changes, which a person or an agent wrote; the Inbox shows them.
  if (pageRequestId) return rendered(language, "push.pageRequest", { count });
  const payload = stored.kind === "notice" && spendingId ? await withOwnNames(db, spendingId, stored) : stored;
  if (payload.kind === "notice" && payload.notice === "reached")
    return rendered(language, `inbox.budget.push.${payload.scope}`, {
      // By its agent's name then.
      agent: label((payload.scope === "trigger" ? payload.agentName : payload.name) ?? ""),
      count,
    });
  if (payload.kind === "notice" && payload.notice === "jobLimit") {
    const hidden = await hiddenSource(db, payload, ownerId);
    if (hidden) return rendered(language, hidden === "gone" ? "inbox.jobLimit.pushGone" : "inbox.jobLimit.pushPrivate", { count });
    return rendered(language, "inbox.jobLimit.push", { agent: label(payload.agentName ?? ""), count });
  }
  return rendered(language, `push.${kind === "approval" ? (trial ? "trialApproval" : "approval") : "question"}`, {
    agent: label(agentName ?? workflowName ?? ""),
    count,
  });
}
