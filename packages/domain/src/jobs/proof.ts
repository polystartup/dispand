import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import { type JobCheckProof, type JobProof, runs } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { lockRun } from "../engine/step-rows.ts";
import { errorKind } from "../log.ts";
import { isConversation } from "../platform/manager-items.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";

// A Job's proof (`runs.proof`): what the server checked of its result as it ended (`engine/done-when.ts`), and what its
// agent says it checked (`report_proof`), shown as the agent's own words and never counted.

const traces = tracer("platform");
const counts = meter("platform");

/** Claims one Job may report. */
export const MAX_CLAIMS = 10;
/** Characters a claim may hold. */
export const MAX_CLAIM = 500;

/** Adds `items` to the end of the run's proof, in `tx`: one statement, so two writers never lose each other's. */
export async function addProof(tx: Tx, runId: string, items: JobProof[]) {
  if (!items.length) return;
  await tx
    .update(runs)
    .set({ proof: sql`coalesce(${runs.proof}, '[]'::jsonb) || ${JSON.stringify(items)}::jsonb` })
    .where(eq(runs.id, runId));
}

/** Replaces the run's check of `requestId` with `item`, in `tx`, which holds the run's lock (`lockRun`). */
export async function setCheck(tx: Tx, runId: string, requestId: string, item: JobCheckProof) {
  const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
  const proof = (run?.proof ?? []).map((p) => (p.kind === "check" && p.requestId === requestId ? item : p));
  await tx.update(runs).set({ proof }).where(eq(runs.id, runId));
}

/**
 * A list's word for a Job's proof: `checked` when the server checked something and all of it passed, `notChecked` when
 * its agent only says so, else none (a failed check fails the Job, which its status says). One whose check also waits for
 * GitHub's (`github`) is checking, not checked, until GitHub's part is there.
 */
export function proofWord(proof: JobProof[] | null, github = false): "checked" | "notChecked" | "checking" | null {
  // Its agent's early checks (`check_now`) only tell it: its end goes by the others.
  // A published branch is what the Job sent, never a check.
  proof = proof?.filter((p) => (p.kind !== "check" || !p.early) && p.kind !== "published") ?? null;
  if (proof?.some((p) => p.kind === "check" && p.at === null)) return "checking";
  // Only the last runner check counts: an earlier one was cut and ran again.
  const last = proof?.findLast((p) => p.kind === "check");
  if (github && last?.kind === "check" && last.passed && !last.github) return "checking";
  const checks = (proof ?? []).filter(
    (p): p is Exclude<JobProof, { kind: "claim" | "published" }> => p.kind !== "claim" && p.kind !== "published" && (p.kind !== "check" || p === last),
  );
  // An imported workspace's GitHub check is its file's word, which this install never read: never checked here.
  if (checks.length) return checks.every((p) => p.passed && !(p.kind === "check" && p.github?.imported)) ? "checked" : null;
  return proof?.length ? "notChecked" : null;
}

export const ReportProofInput = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .max(MAX_CLAIM)
    .describe("What you checked and what it showed, in plain text: ran `pnpm test` on commit a1b2c3d: 412 passed, 0 failed."),
});

export const REPORT_PROOF_DESCRIPTION = `Reports what you checked of your work and what it showed (the tests you ran, their result, the commit), shown to your person on the Job as your own words: "The agent says: …". Nothing counts it as checked; only Dispand's own checks do. Use it when you have checked something, once per check. Plain text, at most ${MAX_CLAIM} characters and ${MAX_CLAIMS} reports a Job. Refused in a conversation: say it in the chat instead.`;

/** `report_proof`: a claim added to the Job's own proof, while it runs, refused in a conversation and past `MAX_CLAIMS`. */
export function reportProof(app: PlatformApp, job: JobIdentity, input: z.infer<typeof ReportProofInput>): Promise<ToolResult> {
  return inSpan(traces, "platform.report_proof", { "dispand.job.id": job.runId }, errorKind, async (span): Promise<ToolResult> => {
    const error = await app.db.transaction(async (tx): Promise<string | null> => {
      // Locked, so two calls at once never pass the cap together, and none lands after the Job's end.
      const run = await lockRun(tx, job.runId);
      if (!run || !ACTIVE_RUN.includes(run.status)) return "This Job is over";
      if (run.conversationId || (await isConversation(tx, job.runId))) return "A conversation talks to its person in the chat: say it there instead";
      if ((run.proof ?? []).filter((p) => p.kind === "claim").length >= MAX_CLAIMS)
        return `This Job reported its ${MAX_CLAIMS} checks already: put what is left in a note or your last message`;
      await addProof(tx, job.runId, [{ kind: "claim", text: input.text, at: new Date().toISOString() }]);
      return null;
    });
    const outcome = error ? "refused" : "ok";
    span.setAttribute("dispand.result", outcome);
    counts.counter("dispand.proof.claims").add(1, { "dispand.result": outcome });
    if (error) return { ok: false, error };
    return { ok: true, output: { next: "Reported, as your own words. Go on with your work, or end it." } };
  });
}

/** Its Audit row's details: nothing of its words, which the Job's proof keeps. */
export const reportProofDetails = () => ({});
