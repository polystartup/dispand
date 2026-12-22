import { and, count, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, runners, stepRuns, subscriptionEnrollments, tools } from "../db/schema.ts";
import { credentialProblem } from "../engine/problems.ts";
import type { RunRow, StepRow } from "../engine/views.ts";
import type { Effort } from "../harnesses/model.ts";
import { stored } from "../messages/index.ts";
import { ownActor, placementFor } from "../runners/grants.ts";
import { budgetHolds } from "../spending/holds.ts";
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
 * held or waiting on a sign-in, the first one (its step queues there, as a Fixed step does). A problem when nothing
 * matches. `online`: whether a runner is connected, as the hub sees it.
 */
export async function resolveRule(
  db: Db | Tx,
  run: RunRow,
  step: Pick<StepRow, "id">,
  rule: ModelRule,
  { toolIds, online }: { toolIds: string[]; online: (runnerId: string) => boolean },
): Promise<{ matched: Matched } | { problem: string }> {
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
  const held = (await budgetHolds(db, step.id)) !== null;
  const facts: HarnessFacts[] = [];
  for (const { h, runner } of rows) {
    if (h.type !== "cloud" && (!runner || !h.permissionMode)) continue;
    if (bound.some((t) => t.runnerId !== h.runnerId)) continue;
    if (rule.effort && h.kind === "openai-compatible") continue;
    const [working] = await db
      .select({ n: count() })
      .from(stepRuns)
      .where(and(eq(stepRuns.harnessId, h.id), eq(stepRuns.working, true)));
    const placement = runner ? await placementFor(db, run, { kind: h.kind, runnerId: runner.id }) : null;
    const [enrolled] =
      placement?.kind === "personal"
        ? await db
            .select({ signInNeeded: subscriptionEnrollments.signInNeeded })
            .from(subscriptionEnrollments)
            .where(eq(subscriptionEnrollments.id, placement.enrollmentId))
        : [];
    facts.push({
      id: h.id,
      name: h.name,
      kind: h.kind,
      bypass: h.permissionMode === "bypassPermissions",
      model: h.model,
      online: !runner || online(runner.id),
      free: (working?.n ?? 0) < h.maxWorking,
      // A cloud harness is the workspace's own credential; a CLI's needs its runner's model key for its provider.
      key: !runner || !(await credentialProblem(db, h.kind, runner, { kind: "workspace" })),
      held,
      enrollment: enrolled ? (enrolled.signInNeeded ? "signIn" : "ok") : null,
    });
  }
  const candidates = matches(rule, facts);
  const chosen = candidates.find((c) => !c.blocked) ?? candidates[0];
  if (!chosen) {
    resolved.add(1, { "dispand.result": "no_match" });
    const subscriptionOnly = rule.billing.length === 1 && rule.billing[0] === "user";
    // A subscription-only rule matches nothing for work with no requester of its own (`ownActor`), whatever is enrolled.
    const asker = subscriptionOnly && ((await ownActor(db, run, "claude-code")) ?? (await ownActor(db, run, "codex")));
    const why = !subscriptionOnly ? "other" : asker ? "subscription" : "noRequester";
    spanEvent("models.rule", { "dispand.step.id": step.id, "dispand.result": "no_match" });
    emitLog("models", "info", "model rule matched nothing", { "dispand.step.id": step.id, "dispand.reason": why, "dispand.count": rows.length });
    return { problem: stored(`engine.fail.noMatch.${why}`) };
  }
  resolved.add(1, {
    "dispand.result": chosen.blocked ? (chosen.blocked === "budget" ? "held" : "waiting") : "chosen",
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
