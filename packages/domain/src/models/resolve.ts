import { and, count, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runners, stepRuns, subscriptionEnrollments, tools } from "../db/schema.ts";
import { credentialProblem } from "../engine/problems.ts";
import type { RunRow, StepRow } from "../engine/views.ts";
import type { Effort } from "../harnesses/model.ts";
import { stored } from "../messages/index.ts";
import { ownActor, placementFor, type RunFacts } from "../runners/grants.ts";
import { budgetHolds } from "../spending/holds.ts";
import { chargesNothing } from "../spending/prices.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { classOf } from "./catalog.ts";
import { matches, type Candidate, type HarnessFacts, type ModelRule } from "./match.ts";

// A "Match tags" agent's step picks its connection here, at its first slot request, and keeps it (`stepRuns.matched`):
// every later start, resume or reopening of that step reads the pin, never the rule again. The rule only filters the
// workspace's harnesses, each passing what a Fixed choice passes (`checkChatSelection`).

/** The connection a rule chose for a step: its harness, model (null: the harness's default), effort and who pays. */
export type Matched = { harnessId: string; model: string | null; effort: Effort | null; billing: Candidate["billing"] };

const resolved = meter("models").counter("dispand.model_rule.resolved");

/**
 * The connection `rule` gives this step now: the first available candidate, or, when every one is busy, offline,
 * held or waiting on a sign-in, the first one neither a budget nor a sign-in blocks, else the first one no budget holds, else
 * the first (its step queues there, as a Fixed step does). A problem when nothing matches. `online`: whether a runner is connected, as the hub sees it.
 */
export async function resolveRule(
  db: Db | Tx,
  run: RunRow,
  step: Pick<StepRow, "id">,
  rule: ModelRule,
  { toolIds, online }: { toolIds: string[]; online?: (runnerId: string) => boolean },
): Promise<{ matched: Matched } | { problem: string }> {
  const facts = await factsOf(db, run, rule, { toolIds, online, held: (await budgetHolds(db, step.id)) !== null });
  const candidates = matches(rule, facts);
  // None free now: one that waits for its slot or its runner first, as it gets one without a person, then one that waits for
  // a sign-in, then one that waits for a budget's reset.
  const chosen =
    candidates.find((c) => !c.blocked) ??
    candidates.find((c) => c.blocked !== "budget" && c.blocked !== "signIn") ??
    candidates.find((c) => c.blocked !== "budget") ??
    candidates[0];
  if (!chosen) {
    const why = await noMatchReason(db, run, rule);
    resolved.add(1, { "dispand.result": "no_match" });
    spanEvent("models.rule", { "dispand.step.id": step.id, "dispand.result": "no_match" });
    emitLog("models", "info", "model rule matched nothing", { "dispand.step.id": step.id, "dispand.reason": why, "dispand.count": facts.length });
    return { problem: stored(`engine.fail.noMatch.${why}`) };
  }
  resolved.add(1, {
    "dispand.result": outcome(chosen),
    "dispand.billing.kind": chosen.billing,
    "dispand.model.class": classOf(chosen.model ?? "") ?? "none",
  });
  spanEvent("models.rule", { "dispand.step.id": step.id, "dispand.harness.id": chosen.harnessId, "dispand.result": chosen.blocked ?? "chosen" });
  emitLog("models", "info", "model rule chose", {
    "dispand.step.id": step.id,
    "dispand.harness.id": chosen.harnessId,
    "dispand.billing.kind": chosen.billing,
    "dispand.count": candidates.length,
  });
  return { matched: { harnessId: chosen.harnessId, model: chosen.model, effort: rule.effort, billing: chosen.billing } };
}

/**
 * Whether, with a budget spent, `rule` leaves this work only connections that budget holds. Any other (its person's own
 * subscription, an endpoint that doesn't charge) is the one `resolveRule` then takes. A subscription to sign in to again
 * is no way past the budget while the rule has another connection: the work would stay on it for good.
 */
export async function ruleHeld(db: Db | Tx, run: RunFacts, rule: ModelRule, toolIds: string[]): Promise<boolean> {
  const all = matches(rule, await factsOf(db, run, rule, { toolIds, held: true }));
  const usable = all.filter((c) => c.blocked !== "signIn");
  return (usable.length ? usable : all).every((c) => c.blocked === "budget");
}

/** How the choice went, for its counter: taken now, waiting for its harness, or held by a budget. */
function outcome(chosen: Candidate): "chosen" | "waiting" | "held" {
  if (!chosen.blocked) return "chosen";
  return chosen.blocked === "budget" ? "held" : "waiting";
}

/** Why nothing matched, as the person can fix it. */
async function noMatchReason(db: Db | Tx, run: RunRow, rule: ModelRule): Promise<"other" | "subscription" | "noRequester"> {
  if (rule.billing.length !== 1 || rule.billing[0] !== "user") return "other";
  // A subscription-only rule matches nothing for work with no requester of its own (`ownActor`), whatever is enrolled.
  const asker = (await ownActor(db, run, "claude-code")) ?? (await ownActor(db, run, "codex"));
  return asker ? "subscription" : "noRequester";
}

/** The workspace's harnesses that pass what a Fixed choice passes, each as the match needs it, read now. */
async function factsOf(
  db: Db | Tx,
  run: RunFacts,
  rule: ModelRule,
  { toolIds, online, held }: { toolIds: string[]; online?: (runnerId: string) => boolean; held: boolean },
): Promise<HarnessFacts[]> {
  const rows = await db
    .select({ h: harnesses, runner: runners })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(
      and(
        eq(harnesses.workspaceId, run.workspaceId),
        or(eq(harnesses.type, "cloud"), and(isNull(runners.revokedAt), eq(runners.workspaceId, run.workspaceId))),
      ),
    );
  // Its runner-bound tools run only on their own runner: only a CLI there can take it.
  const bound = toolIds.length
    ? await db
        .select({ runnerId: tools.runnerId })
        .from(tools)
        .where(and(eq(tools.workspaceId, run.workspaceId), eq(tools.kind, "runner"), inArray(tools.id, toolIds)))
    : [];
  const facts: HarnessFacts[] = [];
  for (const { h, runner } of rows) {
    if (h.type !== "cloud" && (!runner || !h.permissionMode)) continue;
    if (bound.some((t) => t.runnerId !== h.runnerId)) continue;
    if (rule.effort && h.kind === "openai-compatible") continue;
    facts.push({
      id: h.id,
      name: h.name,
      kind: h.kind,
      bypass: h.permissionMode === "bypassPermissions",
      model: h.model,
      // Absent: no hub to ask (a reopening), so taken as connected.
      online: !runner || (online?.(runner.id) ?? true),
      free: (await workingOn(db, h.id)) < h.maxWorking,
      // A cloud harness is the workspace's own credential; a CLI's needs its runner's model key for its provider.
      key: !runner || !(await credentialProblem(db, h.kind, runner, { kind: "workspace" })),
      held: held && !(await chargesNothing(db, h.id, h.model)),
      enrollment: runner ? await enrollmentOf(db, run, h.kind, runner.id) : null,
    });
  }
  return facts;
}

async function workingOn(db: Db | Tx, harnessId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(stepRuns)
    .where(and(eq(stepRuns.harnessId, harnessId), eq(stepRuns.working, true)));
  return row?.n ?? 0;
}

/** The requester's live enrollment on this runner's CLI (`placementFor`, so only their own work's): usable, to sign in again, or none. */
async function enrollmentOf(db: Db | Tx, run: RunFacts, kind: string, runnerId: string): Promise<HarnessFacts["enrollment"]> {
  const placement = await placementFor(db, run, { kind, runnerId });
  if (placement.kind !== "personal") return null;
  const [enrolled] = await db
    .select({ signInNeeded: subscriptionEnrollments.signInNeeded })
    .from(subscriptionEnrollments)
    .where(eq(subscriptionEnrollments.id, placement.enrollmentId));
  if (!enrolled) return null;
  return enrolled.signInNeeded ? "signIn" : "ok";
}
