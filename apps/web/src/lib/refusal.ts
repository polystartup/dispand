/** Why the server refused, when its error has one of `codes` (those whose message is written for a person); else `fallback`. */
export function refusal(e: unknown, fallback: string, codes: readonly string[] = ["BAD_REQUEST", "CONFLICT", "FORBIDDEN", "NOT_FOUND"]): string {
  const { code, message } = (typeof e === "object" && e !== null ? e : {}) as { code?: unknown; message?: unknown };
  return typeof code === "string" && codes.includes(code) && typeof message === "string" ? message : fallback;
}

/** "Already answered by Ana.", when another person answered an Inbox item first; else null. */
export const answeredFirst = (e: unknown): string | null =>
  (e as { data?: { key?: unknown } } | null)?.data?.key === "questions.answer.answeredBy" ? (e as Error).message : null;

/** Hears what an action on a notice did, or that another person answered it first (`first`), for the Inbox to say: the item moves to Done. */
export type OnDone = (said: string, first?: boolean) => void;

/** Says on the page that another person answered a notice first. */
export const answeredByAnother = (onDone?: OnDone) => (error: unknown) => {
  const by = answeredFirst(error);
  if (by) onDone?.(by, true);
};

/** Whether the server says there is no such thing, or not for this person: what was read of it before must go from the screen. */
export const isNotFound = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === "NOT_FOUND";
