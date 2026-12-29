import { emitLog } from "./telemetry/index.ts";

// The domain's only logger. It logs a fixed whitelist and nothing derived from error text: Drizzle
// errors quote the SQL and its bound params (event payloads, tokens) in their message, params,
// cause and stack, and a runner-chosen value (a sessionId with "\nat …") can forge stack lines.
// So: the error's class name, its Postgres code and constraint, each only if it has the shape of
// one, and the runnerId.

const CLASS_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function shaped(value: unknown, shape: RegExp): string | undefined {
  return typeof value === "string" && shape.test(value) ? value : undefined;
}

function summarize(err: unknown) {
  if (!(err instanceof Error)) return { name: typeof err };
  const cause = (err as { cause?: unknown }).cause;
  const db = (cause instanceof Error ? cause : err) as Error & { code?: unknown; constraint?: unknown };
  return {
    name: shaped(err.name, CLASS_NAME) ?? "Error",
    ...(cause instanceof Error && { cause: shaped(cause.name, CLASS_NAME) ?? "Error" }),
    ...(shaped(db.code, SQLSTATE) && { code: db.code as string }),
    ...(shaped(db.constraint, IDENTIFIER) && { constraint: db.constraint as string }),
  };
}

/**
 * Logs `event` (a fixed string) with the runner it concerns, the server-made id of the row it
 * concerns (`ref`, never a runner-chosen value), the step that failed (`step`, a fixed string), and a data-free summary of `err`.
 */
export function logError(event: string, err: unknown, meta: { runnerId?: string; ref?: string; step?: string } = {}): void {
  const error = summarize(err);
  const ids = { ...(meta.runnerId && { runnerId: meta.runnerId }), ...(meta.ref && { ref: meta.ref }), ...(meta.step && { "dispand.step": meta.step }) };
  // A log record, with the trace, span and Job it happened in: telemetry prints it, and sends it
  // to the collector when there is one.
  emitLog("log", "error", event, {
    ...ids,
    "error.type": error.name,
    ...(error.cause && { "error.cause": error.cause }),
    // The SQLSTATE, under its semantic-convention name ("code" alone reads as a secret to redaction).
    ...(error.code && { "db.response.status_code": error.code }),
    ...(error.constraint && { "error.constraint": error.constraint }),
  });
}

/** An error's Postgres code (SQLSTATE), if it has the shape of one. */
export const errorCode = (err: unknown): string | undefined => summarize(err).code;

/** The data-free kind of an error, for a span (`recordError`): its class name, if it has the shape of one. */
export const errorKind = (err: unknown): string => summarize(err).name;
