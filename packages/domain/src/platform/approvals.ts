import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { questions, runs } from "../db/schema.ts";
import type { JobIdentity } from "./call.ts";
import { createHash } from "node:crypto";

// Approvals an endpoint can act on. A CLI session asks the owner before it calls a tool; the
// question and its answer are rows of `questions`. A server-side call that must have been
// approved looks its approval up here and uses it up: the server reads its own record of the
// owner's "yes", for those exact arguments, once.

/** `value` as JSON text with every object's keys sorted: equal content gives equal text, whatever the key order. */
export function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sorted(value)) ?? "null";
}

/** The SHA-256 of `canonical(value)`, in hex: what a review token is. */
export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

const answeredByPerson = (person: string) => sql`${questions.answeredBy} ->> 'type' = 'user' and ${questions.answeredBy} ->> 'userId' = ${person}`;

/** Whether `person` is who gave the cloud session its last approval of this action under `mark`: a call with their own sign-in is theirs alone to allow. */
export async function approvedBy(db: Db, sessionId: string, mark: string, action: string, person: string): Promise<boolean> {
  const [last] = await db
    .select({ theirs: sql<boolean>`${answeredByPerson(person)}` })
    .from(questions)
    .where(
      and(
        eq(questions.sessionId, sessionId),
        eq(questions.kind, "approval"),
        eq(questions.status, "answered"),
        sql`${questions.remember} ->> 'mark' = ${mark}`,
        sql`${questions.remember} -> 'subject' ->> 'action' = ${action}`,
      ),
    )
    .orderBy(desc(questions.answeredAt), desc(questions.id))
    .limit(1);
  return last?.theirs === true;
}

/**
 * Uses up one approval of the Job for `toolName` called with `input`: a question of the Job's
 * run, still going, that asked permission for that tool with the same input (key order aside),
 * was answered with an allowance, and wasn't used yet. An "always allow" answer counts once,
 * like an allowance. False when there is none: the call was not approved, or not with these
 * arguments, or the tool changed since it was asked about (`mark`: `toolMark` of the tool that will be called), or,
 * when the call would use a person's own sign-in (`person`), someone else answered.
 */
export async function takeApproval(
  db: Db,
  job: JobIdentity,
  toolName: string,
  input: unknown,
  { mark, person }: { mark: string; person?: string },
): Promise<boolean> {
  const candidates = await db
    .select({ id: questions.id, payload: questions.payload, answer: questions.answer })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(
      and(
        eq(questions.runId, job.runId),
        eq(runs.workspaceId, job.workspaceId),
        eq(runs.agentId, job.agentId),
        eq(runs.source, "agent"),
        inArray(runs.status, ["running", "waiting"]),
        eq(questions.kind, "approval"),
        eq(questions.status, "answered"),
        isNull(questions.consumedAt),
        // Only this tool's approvals are read: a long Job has many others.
        sql`${questions.payload} ->> 'toolName' = ${toolName}`,
        sql`${questions.remember} ->> 'mark' = ${mark}`,
        person === undefined ? undefined : answeredByPerson(person),
      ),
    )
    .orderBy(desc(questions.answeredAt), desc(questions.id));
  const wanted = canonical(input);
  for (const q of candidates) {
    if (q.payload.kind !== "permission" || q.payload.toolName !== toolName) continue;
    if (q.answer?.kind !== "permission" || q.answer.decision === "deny") continue;
    if (canonical(q.payload.input) !== wanted) continue;
    // Atomic: of two calls that found the same approval, one takes it.
    const [taken] = await db
      .update(questions)
      .set({ consumedAt: new Date() })
      .where(and(eq(questions.id, q.id), isNull(questions.consumedAt)))
      .returning({ id: questions.id });
    if (taken) return true;
  }
  return false;
}
