import { and, count, eq, min, not, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { questions, stepRuns } from "../db/schema.ts";
import { forManagers } from "../engine/discovery.ts";
import { isManager } from "../workspace/authorize.ts";
import { inbox, ofWorkspace } from "./answer.ts";
import { awaitingPersonalConsent } from "./consent.ts";

// What waits for a person: one predicate for the Inbox's list, the bell, a push's badge, an e-mail and the away summary.

/**
 * Another person's answers to the caller's own personal actions, waiting for their consent
 * (`awaitsConsentOf`, the same rule as `Engine.consent`). Read on a query that joins each question's step.
 */
export const awaitingConsentOf = (db: Db, userId: string, workspaceId: string) =>
  and(awaitingPersonalConsent(userId), ofWorkspace(db, workspaceId), or(not(forManagers), isManager(db, userId, workspaceId)));

/**
 * Questions that wait for the owner. Chat questions count too: a chat the owner isn't looking at
 * would block silently. They show inline in their chat as well; answering in either place works.
 */
export const waiting = (db: Db, userId: string, workspaceId: string) => and(inbox(db, userId, workspaceId), eq(questions.status, "pending"));

/** What waits for the person, as the Inbox lists it and the bell counts it: their pending items, and the answers awaiting their consent. */
export const waitingFor = (db: Db, userId: string, workspaceId: string) => or(waiting(db, userId, workspaceId), awaitingConsentOf(db, userId, workspaceId));

/** How many items wait for the person in the workspace, the Inbox's own items only (no failures, no setups), and when the oldest was asked. */
export async function waitingOf(db: Db, userId: string, workspaceId: string): Promise<{ count: number; oldestAt: Date | null }> {
  const [row] = await db
    .select({ count: count(), oldestAt: min(questions.createdAt) })
    .from(questions)
    .leftJoin(stepRuns, eq(stepRuns.id, questions.stepRunId))
    .where(waitingFor(db, userId, workspaceId));
  return row!;
}

/** `waitingOf`'s count: a push's badge. */
export const waitingTotal = async (db: Db, userId: string, workspaceId: string): Promise<number> => (await waitingOf(db, userId, workspaceId)).count;
