import { openToAll } from "../access/kinds.ts";
import { and, count, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { harnesses, modelPrices, runners, stepRuns, subscriptionEnrollments, tools, type Placement } from "../db/schema.ts";
import { credentialProblem } from "../engine/problems.ts";
import type { RunRow, StepRow } from "../engine/views.ts";
import type { Effort } from "../harnesses/model.ts";
import { stored } from "../messages/index.ts";
import { ownActor, placementFor, type RunFacts } from "../runners/grants.ts";
import { budgetHolds } from "../spending/holds.ts";
import { billingOf, paysAsChosen } from "../spending/own-key.ts";
import { chargesNothing } from "../spending/prices.ts";
import { loginHold, nobodyWaits, planHold } from "../spending/plan-holds.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { harnessServes, holdsRun, servedFor, serves, servesRow } from "../runners/serves.ts";
import { classOf } from "./catalog.ts";
import { matches, type Candidate, type HarnessFacts, type ModelRule } from "./match.ts";

// A "Match tags" agent's step picks its connection here, at its first slot request, and keeps it (`stepRuns.matched`):
// every later start, resume or reopening of that step reads the pin, never the rule again. The rule only filters the
// workspace's harnesses, each passing what a Fixed choice passes (`checkChatSelection`).

/** The connection a rule chose for a step: its harness, model (null: the harness's default), effort and who pays. */
export type Matched = { harnessId: string; model: string | null; effort: Effort | null; billing: Candidate["billing"] };
/** A connection a waiting step may be handed (`engine/slots.ts`), with its harness's runner and mode when it matched: a harness moved or switched since is passed over. */
export type Waiting = Matched & { runnerId: string | null; bypass: boolean };

const resolved = meter("models").counter("dispand.model_rule.resolved");
const WORKSPACE: Placement = { kind: "workspace" };

/**
 * The connection `rule` gives this step now: the first available candidate. When none is, every candidate, for the
 * step to wait on them all (`engine/slots.ts`); but when budgets hold every one, or plan limits do (the requester's own,
 * or a manager's on a runner's login), the first, for its pause until the budget's day or the window's reset (a subscription-only rule never uses a metered key).
 * A problem when nothing matches. `online`: whether a runner is connected, as the hub sees it.
 */
export async function resolveRule(
  db: Db | Tx,
  run: RunRow,
  step: Pick<StepRow, "id">,
  rule: ModelRule,
  { toolIds, online }: { toolIds: string[]; online?: (runnerId: string) => boolean },
): Promise<{ matched: Matched } | { waiting: Waiting[]; wake: string[] } | { problem: string }> {
  // Of metered work: a plan limit is its subscription's alone (`enrollmentOf`).
  // Read for the workspace, whatever harness it started on: each candidate its owner pays for is let off itself (`factsOf`).
  const hold = await budgetHolds(db, step.id, new Date(), false, { kind: "workspace" });
  const facts = await factsOf(db, run, rule, { toolIds, online, held: hold !== null && hold !== "planLimit", job: run.id });
  const candidates = matches(rule, facts);
  // Held all for one reason, the first pauses until it ends; held for two, a budget raised or a window reset each frees
  // some, so the step waits on them all.
  const held = candidates[0]?.blocked;
  const chosen =
    candidates.find((c) => !c.blocked) ??
    ((held === "budget" || held === "planLimit") && candidates.every((c) => c.blocked === held) ? candidates[0] : undefined);
  const pinned = (c: Candidate): Matched => ({ harnessId: c.harnessId, model: c.model, effort: rule.effort, billing: c.billing });
  if (!chosen && candidates.length) {
    resolved.add(1, { "dispand.result": "waiting" });
    spanEvent("models.rule", { "dispand.step.id": step.id, "dispand.result": "waiting" });
    emitLog("models", "info", "model rule waits", { "dispand.step.id": step.id, "dispand.count": candidates.length });
    // `wake`: the harnesses to offer it a slot freed since the match; an offline runner's wait for its hello.
    const wake = [...new Set(candidates.filter((c) => c.blocked !== "offline").map((c) => c.harnessId))];
    const ids = [...new Set(candidates.map((c) => c.harnessId))];
    const runnerOf = new Map(
      (await db.select({ id: harnesses.id, runnerId: harnesses.runnerId }).from(harnesses).where(inArray(harnesses.id, ids))).map((h) => [h.id, h.runnerId]),
    );
    const bypassed = new Set(facts.filter((f) => f.bypass).map((f) => f.id));
    const waiting = candidates.map((c) => ({ ...pinned(c), runnerId: runnerOf.get(c.harnessId) ?? null, bypass: bypassed.has(c.harnessId) }));
    return { waiting, wake };
  }
  if (!chosen) {
    // Read as if nobody were enrolled: a failure others read never tells where its person's subscription is.
    const missing = toolIds.length ? await missingCopies(db, run, rule, toolIds, { matched: new Set(), enrollments: false }) : [];
    const why = missing.length ? "runnerTools" : await noMatchReason(db, run, rule);
    resolved.add(1, { "dispand.result": "no_match" });
    spanEvent("models.rule", { "dispand.step.id": step.id, "dispand.result": "no_match" });
    emitLog("models", "info", "model rule matched nothing", { "dispand.step.id": step.id, "dispand.reason": why, "dispand.count": facts.length });
    // The tools whose copy a matching CLI's runner lacks; never the harnesses, which could tell whose subscription is enrolled where.
    const values = missing.length ? { missing: [...new Set(missing.flatMap((m) => m.tools))].join(", ") } : undefined;
    return { problem: stored(`engine.fail.noMatch.${why}`, values) };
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
  return { matched: pinned(chosen) };
}

/**
 * Whether, with a budget spent, `rule` leaves this work only connections that budget holds. Any other (its person's own
 * subscription, an endpoint that doesn't charge) is the one `resolveRule` then takes. A subscription to sign in to again
 * is no way past the budget while the rule has another connection: the work would stay on it for good.
 */
export async function ruleHeld(db: Db | Tx, run: RunFacts, rule: ModelRule, toolIds: string[]): Promise<boolean> {
  const all = matches(rule, await factsOf(db, run, rule, { toolIds, held: true }));
  const usable = all.filter((c) => c.blocked !== "signIn");
  // A rule that matches nothing is no budget's to hold: its work starts and says so.
  return all.length > 0 && (usable.length ? usable : all).every((c) => c.blocked === "budget");
}

/**
 * What `rule` gives a trigger's next Job before it is made (Take next's pick, `engine/take-next.ts`): every connection
 * it matches, in its order, available or why not, read as `resolveRule` reads them for a Job nobody waits for, plan
 * limits included. `held`: a budget holds the trigger's metered work; `free`: whether a harness has a place for it, as
 * the pick counts its places.
 */
export async function ruleCandidates(
  db: Db | Tx,
  run: RunFacts,
  rule: ModelRule,
  { toolIds, online, held, free }: { toolIds: string[]; online: (runnerId: string) => boolean; held: boolean; free: (harnessId: string) => Promise<boolean> },
): Promise<(Candidate & { runnerId: string | null; bypass: boolean })[]> {
  const facts = await factsOf(db, run, rule, { toolIds, online, held, free, job: null });
  // With its harness's runner and mode as the match read them: a harness moved or switched before the Job is pinned is passed over (`availableNow`).
  const byId = new Map(facts.map((f) => [f.id, f]));
  return matches(rule, facts).map((c) => ({ ...c, runnerId: byId.get(c.harnessId)!.runnerId ?? null, bypass: byId.get(c.harnessId)!.bypass }));
}

/** How the choice went, for its counter: taken now, or held by a budget or a plan limit. */
function outcome(chosen: Candidate): "chosen" | "held" {
  return chosen.blocked ? "held" : "chosen";
}

/**
 * Whether a waiting step's candidate is still available, but for the slot its harness is handing (`engine/slots.ts`):
 * the credential it would run on, or null to pass it over. Read in the handing transaction. Whether its runner is
 * connected is not asked: a start waits for the runner's return, as a Fixed step's does.
 */
export async function availableNow(db: Db | Tx, run: RunRow, stepId: string, c: Waiting): Promise<Placement | null> {
  const [row] = await db
    .select({ h: harnesses, runner: runners })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(and(eq(harnesses.id, c.harnessId), eq(harnesses.workspaceId, run.workspaceId)));
  if (!row) return null;
  const { h, runner } = row;
  // What the match read of it then: a harness moved to another runner (its runner-bound tools stay behind) or switched
  // into or out of skipping approvals (matched only when named) is no longer what the rule chose.
  if (h.runnerId !== c.runnerId || (h.permissionMode === "bypassPermissions") !== c.bypass) return null;
  // A Private harness or runner serves only its owner's own work, read again as the slot is handed (`runners/serves.ts`).
  const person = openToAll(h) && (!runner || openToAll(runner)) ? null : await servedFor(db, run);
  if (!(await harnessServes(db, h, run, person)) || (runner && !serves(runner, person))) return null;
  if (runner && !(await holdsRun(db, run.id, runner.id))) return null;
  // Read for the workspace's money alone: a candidate its owner pays for never asks a budget.
  const held = async () => (await budgetHolds(db, stepId, new Date(), false, { kind: "workspace" })) !== null && !(await chargesNothing(db, h.id, c.model));
  if (!runner) {
    // Paid for otherwise than when it was chosen: passed over, never spent on so.
    if (h.type !== "cloud" || !paysAsChosen(h, c.billing)) return null;
    return c.billing === "user" || !(await held()) ? WORKSPACE : null;
  }
  if (runner.revokedAt || runner.workspaceId !== run.workspaceId || !h.permissionMode) return null;
  if (c.billing === "user") {
    const placement = await placementFor(db, run, { kind: h.kind, runnerId: runner.id });
    return placement.kind === "personal" && (await signInState(db, placement.enrollmentId, run.id)) === "ok" ? placement : null;
  }
  if (await held()) return null;
  // A runner's login at its manager's limit takes no work nobody waits for.
  if (loginHold(runner, h.kind) && (await nobodyWaits(db, run.id))) return null;
  return (await credentialProblem(db, h.kind, runner, WORKSPACE)) ? null : WORKSPACE;
}

/**
 * Whether a waiting step's cloud candidate is paid for otherwise than its rule chose it (`paysAsChosen`): a key added or
 * removed, or the harness made Private or Workspace, since. Dropped, never spent on so (`engine/slots.ts`).
 */
export async function payerChanged(db: Db | Tx, c: Pick<Waiting, "harnessId" | "billing">): Promise<boolean> {
  const [h] = await db
    .select({ type: harnesses.type, access: harnesses.access, apiKeySealed: harnesses.apiKeySealed })
    .from(harnesses)
    .where(eq(harnesses.id, c.harnessId));
  return !!h && h.type === "cloud" && !paysAsChosen(h, c.billing);
}

/** Why nothing matched, as the person can fix it. */
async function noMatchReason(db: Db | Tx, run: RunRow, rule: ModelRule): Promise<"other" | "subscription" | "noRequester"> {
  if (rule.billing.length !== 1 || rule.billing[0] !== "user") return "other";
  // A subscription-only rule matches nothing for work with no requester of its own (`ownActor`), whatever is enrolled.
  const asker = (await ownActor(db, run, "claude-code")) ?? (await ownActor(db, run, "codex"));
  return asker ? "subscription" : "noRequester";
}

/** A runner tool as the match reads it: its runner, and the server it is a copy of. */
export type BoundTool = {
  id: string;
  name: string;
  runnerId: string | null;
  pluginId: string | null;
  pluginComponent: string | null;
  runnerTool: string | null;
};

/** Of `toolIds`, the runner tools of the workspace. */
export async function boundTools(db: Db | Tx, workspaceId: string, toolIds: string[]): Promise<BoundTool[]> {
  if (!toolIds.length) return [];
  return (
    db
      .select({
        id: tools.id,
        name: tools.name,
        runnerId: tools.runnerId,
        pluginId: tools.pluginId,
        pluginComponent: tools.pluginComponent,
        runnerTool: tools.runnerTool,
      })
      .from(tools)
      .where(and(eq(tools.workspaceId, workspaceId), eq(tools.kind, "runner"), inArray(tools.id, toolIds)))
      // By name: a server's first copy (`notes`) before the ones named for their runner (`notes (Laptop)`), which names it in `missingOn`.
      .orderBy(tools.name, tools.id)
  );
}

/**
 * The tools `runnerId` lacks, one name per server: a plugin's server on several runners is one tool per runner, its
 * copies (`addRunnerServer`), and an agent given them runs where it has one; any other runner tool is its own server.
 */
export function missingOn(bound: BoundTool[], runnerId: string | null): string[] {
  const servers = new Map<string, { name: string; here: boolean }>();
  for (const t of bound) {
    const key = t.pluginId && t.pluginComponent && t.runnerTool === null ? `plugin:${t.pluginId}:${t.pluginComponent}` : t.id;
    const seen = servers.get(key) ?? { name: t.name, here: false };
    servers.set(key, { name: seen.name, here: seen.here || (runnerId !== null && t.runnerId === runnerId) });
  }
  return [...servers.values()].filter((s) => !s.here).map((s) => s.name);
}

/** The workspace's harnesses that pass what a Fixed choice passes, each as the match needs it, read now. */
async function factsOf(
  db: Db | Tx,
  run: RunFacts,
  rule: ModelRule,
  {
    toolIds,
    online,
    held,
    job,
    free,
    enrollments = true,
  }: {
    toolIds: string[];
    online?: (runnerId: string) => boolean;
    held: boolean;
    /** A Job's facts: its id, null for one not made yet (nobody waits for it); absent, a preview's or a gate's. */
    job?: string | null;
    free?: (harnessId: string) => Promise<boolean>;
    enrollments?: boolean;
  },
): Promise<HarnessFacts[]> {
  const person = await servedFor(db, run);
  const listed = await db
    .select({ h: harnesses, runner: runners })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(
      and(
        eq(harnesses.workspaceId, run.workspaceId),
        or(eq(harnesses.type, "cloud"), and(isNull(runners.revokedAt), eq(runners.workspaceId, run.workspaceId))),
        // Private ones only for their owner's own work (`runners/serves.ts`), a Job not made yet's as it will be.
        servesRow(person),
      ),
    );
  // A runner only for work its registrant may open (`holdsRun`), a Job not made yet's as it will be, so a rule passes over one for the next.
  const holding = await Promise.all(listed.map(async ({ runner }) => !runner || holdsRun(db, run, runner.id)));
  const rows = listed.filter((_, i) => holding[i]);
  // Its runner-bound tools run only on their own runner: only a CLI on a runner with a copy of each can take it.
  const bound = await boundTools(db, run.workspaceId, toolIds);
  // Only a Job's (`resolveRule`): a preview is of work started by hand, which somebody waits for.
  const unattended = job === null ? true : job ? await nobodyWaits(db, job) : false;
  // What each endpoint charges nothing for, by model: a budget holds none of those (`matches`), as at its start (`availableNow`).
  const ids = rows.map((r) => r.h.id);
  const priced =
    held && ids.length
      ? await db
          .select({ harnessId: modelPrices.harnessId, model: modelPrices.model })
          .from(modelPrices)
          .where(and(inArray(modelPrices.harnessId, ids), eq(modelPrices.free, true)))
      : [];
  const facts: HarnessFacts[] = [];
  for (const { h, runner } of rows) {
    if (h.type !== "cloud" && (!runner || !h.permissionMode)) continue;
    // One on its owner's own key only for work that key may pay for (`harnessServes`).
    if (!(await harnessServes(db, h, run, person))) continue;
    if (missingOn(bound, h.runnerId).length) continue;
    facts.push({
      id: h.id,
      name: h.name,
      kind: h.kind,
      runnerId: h.runnerId,
      bypass: h.permissionMode === "bypassPermissions",
      model: h.model,
      // Absent: no hub to ask (a reopening), so taken as connected.
      online: !runner || (online?.(runner.id) ?? true),
      free: free ? await free(h.id) : (await workingOn(db, h.id)) < h.maxWorking,
      // A cloud harness runs on its own key, none needed by an OpenAI-compatible endpoint; a CLI's needs its runner's model key for its provider.
      key: runner ? !(await credentialProblem(db, h.kind, runner, { kind: "workspace" })) : h.apiKeySealed !== null || h.kind === "openai-compatible",
      // Who pays for its key is its candidates' billing: its owner's own key is theirs, held by no budget (`matches`).
      keyPayer: billingOf(h),
      held,
      freeModels: priced.filter((f) => f.harnessId === h.id).map((f) => f.model),
      loginHeld: unattended && !!runner && !!loginHold(runner, h.kind),
      // With a Job's id only (`resolveRule`): neither a preview nor a trigger's gate (`ruleHeld`) reads a plan limit.
      enrollment: runner && enrollments ? await enrollmentOf(db, run, h.kind, runner.id, job) : null,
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

/**
 * The requester's live enrollment on this runner's CLI (`placementFor`, so only their own work's): usable, to sign in
 * again, held at their own limit for `job` (null: a Job not made yet), or none. No Job: a plan limit is not read, as a budget isn't.
 */
async function enrollmentOf(db: Db | Tx, run: RunFacts, kind: string, runnerId: string, job: string | null | undefined): Promise<HarnessFacts["enrollment"]> {
  const placement = await placementFor(db, run, { kind, runnerId });
  return placement.kind === "personal" ? signInState(db, placement.enrollmentId, job) : null;
}

async function signInState(db: Db | Tx, enrollmentId: string, job: string | null | undefined): Promise<HarnessFacts["enrollment"]> {
  const [enrolled] = await db
    .select({ signInNeeded: subscriptionEnrollments.signInNeeded })
    .from(subscriptionEnrollments)
    .where(eq(subscriptionEnrollments.id, enrollmentId));
  if (!enrolled) return null;
  if (enrolled.signInNeeded) return "signIn";
  return job !== undefined && (await planHold(db, job, enrollmentId)) ? "planLimit" : "ok";
}

/** One connection the rule matches for the viewer, in the rule's order: available now, or why not. */
export type PreviewRow = {
  harnessId: string;
  harnessName: string;
  kind: HarnessFacts["kind"];
  model: string | null;
  billing: Candidate["billing"];
  blocked: Candidate["blocked"] | null;
};

/**
 * What `rule` matches for work the viewer starts by hand, read now (`agents.previewRule`): only the viewer's own
 * enrollments count, so nobody else's subscription is ever listed. `connect`: the CLI harnesses where enrolling the
 * viewer's subscription would add a match. A budget hold is a Job's: not read here.
 */
export async function previewRule(
  db: Db | Tx,
  viewer: { userId: string; workspaceId: string },
  rule: ModelRule,
  { toolIds, online }: { toolIds: string[]; online?: (runnerId: string) => boolean },
): Promise<{
  rows: PreviewRow[];
  connect: { harnessId: string; harnessName: string; runnerId: string }[];
  /** The harnesses the rule matches but for its runner tools: each with the tools its runner has no copy of. */
  missing: { harnessId: string; harnessName: string; tools: string[] }[];
}> {
  const asker: RunFacts = {
    source: "agent",
    cause: { kind: "user", depth: 0 },
    trigger: { type: "manual" },
    ownerId: viewer.userId,
    workspaceId: viewer.workspaceId,
    triggerId: null,
    workflowId: null,
  };
  const facts = await factsOf(db, asker, rule, { toolIds, online, held: false });
  const byId = new Map(facts.map((f) => [f.id, f]));
  const rows = matches(rule, facts).map((c) => ({
    harnessId: c.harnessId,
    harnessName: byId.get(c.harnessId)!.name,
    kind: byId.get(c.harnessId)!.kind,
    model: c.model,
    billing: c.billing,
    blocked: c.blocked ?? null,
  }));
  // As if enrolled wherever the viewer isn't: the subscriptions that would match once connected.
  const unenrolled = facts.filter((f) => !f.enrollment && (f.kind === "claude-code" || f.kind === "codex"));
  const would = matches(
    rule,
    unenrolled.map((f) => ({ ...f, enrollment: "ok" as const })),
  ).filter((c) => c.billing === "user");
  const ids = [...new Set(would.map((c) => c.harnessId))];
  const runnerOf = new Map(
    ids.length
      ? (await db.select({ id: harnesses.id, runnerId: harnesses.runnerId }).from(harnesses).where(inArray(harnesses.id, ids))).map((h) => [h.id, h.runnerId!])
      : [],
  );
  return {
    rows,
    connect: ids.map((id) => ({ harnessId: id, harnessName: byId.get(id)!.name, runnerId: runnerOf.get(id)! })),
    missing: await missingCopies(db, asker, rule, toolIds, { matched: new Set(rows.map((r) => r.harnessId)) }),
  };
}

/** The harnesses `rule` would match but for `toolIds`'s runner tools, outside `matched`, with the copies their runner lacks. */
async function missingCopies(
  db: Db | Tx,
  run: RunFacts | RunRow,
  rule: ModelRule,
  toolIds: string[],
  { matched, enrollments = true }: { matched: Set<string>; enrollments?: boolean },
) {
  const bound = await boundTools(db, run.workspaceId, toolIds);
  if (!bound.length) return [];
  const all = await factsOf(db, run, rule, { toolIds: [], held: false, enrollments });
  const names = new Map(all.map((f) => [f.id, f.name]));
  const ids = [...new Set(matches(rule, all).map((c) => c.harnessId))].filter((id) => !matched.has(id));
  if (!ids.length) return [];
  const runnerOf = new Map(
    (await db.select({ id: harnesses.id, runnerId: harnesses.runnerId }).from(harnesses).where(inArray(harnesses.id, ids))).map((h) => [h.id, h.runnerId]),
  );
  // A cloud harness never runs a runner tool: no copy to add there.
  return ids
    .filter((id) => runnerOf.get(id))
    .map((id) => ({ harnessId: id, harnessName: names.get(id)!, tools: missingOn(bound, runnerOf.get(id)!) }))
    .filter((m) => m.tools.length);
}
