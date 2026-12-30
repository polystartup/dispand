import { asc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { jobHelpers, stepRuns } from "../db/schema.ts";
import { costOf, pricesOf } from "../spending/prices.ts";

/**
 * The helpers of one Job, in the order they started, for whoever its caller checked may read that Job: what each was asked,
 * the end of what it wrote, its counts, and what its own tokens cost at its harness's prices (its Job's spending already counts
 * them). One still running once its Job ended ended with it: its runner stopped it, and its end came too late to be kept.
 */
export async function helpersOfJob(db: Db | Tx, run: { id: string; finishedAt: Date | null }) {
  const rows = await db
    .select({ helper: jobHelpers, harnessId: stepRuns.harnessId, harness: stepRuns.harness, placement: stepRuns.placement })
    .from(jobHelpers)
    .innerJoin(stepRuns, eq(stepRuns.id, jobHelpers.stepRunId))
    .where(eq(jobHelpers.runId, run.id))
    .orderBy(asc(jobHelpers.startedAt), asc(jobHelpers.id));
  const ids = new Map(rows.map(({ helper: h }) => [`${h.stepRunId}/${h.key}`, h.id]));
  // Each CLI's calls take its provider's prices, as its usage reports do (`spending/cli.ts`).
  const harnessIds = [...new Set(rows.flatMap((r) => (r.harnessId ? [r.harnessId] : [])))];
  const priceOf = { anthropic: await pricesOf(db, "anthropic", harnessIds), openai: await pricesOf(db, "openai", harnessIds) };
  const views = [];
  for (const { helper: h, harnessId, harness, placement } of rows) {
    const price = priceOf[harness?.kind === "codex" ? "openai" : "anthropic"];
    let costMicros = 0;
    // On a personal subscription its Job spends nothing (`spending/ledger.ts`): neither does its helper.
    if (harnessId && placement?.kind !== "personal")
      // Each call judged on its share of the prompt for a long-context rate, as its Job's spending is.
      for (const u of h.usage) costMicros += costOf(price(harnessId, u.model), u, u.calls ?? 1);
    views.push({
      id: h.id,
      parentId: (h.parentKey && ids.get(`${h.stepRunId}/${h.parentKey}`)) || null,
      status: h.status === "running" && run.finishedAt ? ("stopped" as const) : h.status,
      description: h.description,
      prompt: h.prompt,
      text: h.text,
      toolCalls: h.toolCalls,
      durationMs: h.durationMs,
      model: h.usage[0]?.model ?? null,
      costMicros,
      startedAt: h.startedAt,
      endedAt: h.endedAt ?? (h.status === "running" ? run.finishedAt : null),
    });
  }
  return views;
}
