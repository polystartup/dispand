import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { runs } from "../db/schema.ts";
import { DAY_MS, DEFAULT_WAIT_DAYS, MAX_WAIT_DAYS, WAITING_TEXT } from "../engine/waits.ts";
import { meter } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";

// `jobs_wait`: a Job's agent waits for a time, or for other Jobs to end, holding no place and no
// session meanwhile (`Engine.waitFor`). Only Jobs it may read, as `jobs_show` checks; its turn ends there.

const counts = meter("platform");

export const WaitInput = z.strictObject({
  until: z.iso.datetime({ offset: true }).optional().describe("Go on at this time (ISO 8601). Give this or jobs."),
  jobs: z.array(z.string().min(1).max(ID)).min(1).max(50).optional().describe("Go on once these Jobs (their ids) end. Give this or until."),
  all: z.boolean().optional().describe("With jobs: true (the default) to wait for all of them, false for the first one to end."),
  deadline: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(`With jobs: when to go on anyway (ISO 8601). By default in ${DEFAULT_WAIT_DAYS} days, at most ${MAX_WAIT_DAYS}.`),
});

export const WAIT_DESCRIPTION = `Waits, holding nothing, until a time comes (until) or until other Jobs end (jobs, all or any of them), then goes on in this same Job, told what happened: which Jobs ended and how (done, failed, stopped), or that the deadline passed. Calling it ends your turn: stop working after it. Every wait has a deadline, ${DEFAULT_WAIT_DAYS} days by default and at most ${MAX_WAIT_DAYS} days away. Use it instead of checking again and again.`;

/** The same answer for every Job it may not wait for, so a Job learns nothing about what it can't read. */
const NOT_FOUND = "Not found: jobs names a Job you may not read";
const FULL = "This workspace has too many waits open: go on without waiting, or check again later";
const BOTH = "Give either until or jobs, not both";
const OUT_OF_RANGE = `Pick a time between now and ${MAX_WAIT_DAYS} days from now`;
const NOT_HERE = "This Job can't wait: a conversation goes on with its person's next message";
const SELF = "jobs names this Job itself: it can't end while it waits";

export async function waitTool(app: PlatformApp, job: JobIdentity, input: z.infer<typeof WaitInput>): Promise<ToolResult> {
  const refuse = (result: string, error: string): ToolResult => {
    counts.counter("dispand.waits.calls").add(1, { "dispand.result": result });
    return { ok: false, error };
  };
  if (Boolean(input.until) === Boolean(input.jobs) || (input.until && (input.deadline || input.all !== undefined))) return refuse("invalid", BOTH);
  const now = Date.now();
  const dueAt = new Date(input.until ?? input.deadline ?? now + DEFAULT_WAIT_DAYS * DAY_MS);
  if (dueAt.getTime() > now + MAX_WAIT_DAYS * DAY_MS || (input.deadline && dueAt.getTime() <= now)) return refuse("invalid", OUT_OF_RANGE);
  const ids = [...new Set(input.jobs ?? [])];
  if (ids.includes(job.runId)) return refuse("invalid", SELF);
  if (ids.length) {
    // What this Job may read (`readableRun`), as `jobs_show` reads it: hidden and missing answer alike.
    const seen = await app.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(inArray(runs.id, ids), eq(runs.source, "agent"), readableRun({ db: app.db, ownerId: job.ownerId, job })));
    if (seen.length !== ids.length) return refuse("not-found", NOT_FOUND);
  }
  const outcome = await app.engine.waitFor(
    job.runId,
    ids.length ? { kind: "linked", runIds: ids, match: input.all === false ? "any" : "all", dueAt } : { kind: "time", runIds: null, match: null, dueAt },
  );
  if (outcome === "full") return refuse("full", FULL);
  if (outcome === "none") return refuse("not-here", NOT_HERE);
  counts.counter("dispand.waits.calls").add(1, { "dispand.result": outcome });
  return { ok: true, output: outcome === "met" ? { waiting: false, text: "Already happened: go on with your work." } : { waiting: true, text: WAITING_TEXT } };
}
