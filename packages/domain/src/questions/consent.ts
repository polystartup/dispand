import { and, inArray, isNull, sql } from "drizzle-orm";
import { questions, stepRuns } from "../db/schema.ts";

/** The SQL counterpart of awaitsConsentOf, with the question's step joined. */
export const awaitingPersonalConsent = (actorId: string) =>
  and(
    sql`${questions.consent}->>'state' = 'awaiting'`,
    isNull(questions.deliveredAt),
    inArray(stepRuns.status, ["pending", "running", "waiting"]),
    sql`${stepRuns.placement}->>'kind' = 'personal'`,
    sql`${stepRuns.placement}->>'actorId' = ${actorId}`,
    sql`${stepRuns.placement}->>'enrollmentId' = ${questions.consent}->>'enrollmentId'`,
  );
