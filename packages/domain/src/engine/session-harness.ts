import { everyone, openToAll, ownersAloneAt } from "../access/kinds.ts";
import { and, eq, exists, isNull, or, type Placeholder } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { AgentSnapshot } from "../db/jsonb.ts";
import { agents, harnesses, runLimits, runners, runs, stepRuns, workflows } from "../db/schema.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import type { WorkflowNode } from "../workflows/model.ts";
import { CLOUD_SOURCE, type CliHarness, type Harness } from "./harness.ts";
import { stored } from "../messages/index.ts";
import { RUNNER_REVOKED, STATE_UNREADABLE } from "./errors.ts";
import { caseOf } from "./kept-input.ts";
import { credentialProblem } from "./problems.ts";
import { placementFor } from "../runners/grants.ts";
import type { Placement } from "../db/schema.ts";
import type { RunRow, StepRow } from "./views.ts";
import { resolveRule, type Matched, type Waiting } from "../models/resolve.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import { withAdditional } from "../agents/template.ts";
import { harnessServes, holdsRun, servedFor, serves } from "../runners/serves.ts";
import { openAgent, runReader } from "../triggers/access.ts";

const WORKSPACE: Placement = { kind: "workspace" };

/** Whether the run being read belongs to this runner. Cloud sessions use the internal source. */
export function runnerForRun(db: Db | Tx, runnerId: string | Placeholder | typeof stepRuns.runnerId) {
  return exists(
    db
      .select({ id: runners.id })
      .from(runners)
      .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, runs.workspaceId), isNull(runners.revokedAt))),
  );
}

/** The persisted session and its job must both belong to the source of a runner event. */
export function sessionSource(db: Db | Tx, runnerId: string | Placeholder) {
  return and(
    eq(stepRuns.runnerId, runnerId),
    runnerId === CLOUD_SOURCE
      ? undefined
      : exists(
          db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.id, stepRuns.runId), runnerForRun(db, runnerId))),
        ),
  );
}

type HarnessRow = typeof harnesses.$inferSelect;
type RunnerRow = typeof runners.$inferSelect;

/**
 * What a step's session runs on: its agent's instructions, its harness's row and the harness as
 * the session gets it (with its runner's row, on a runner); or why it can't run, which fails it.
 */
export async function sessionHarness(
  db: Db,
  run: RunRow,
  node: WorkflowNode,
  step: StepRow,
  /** Whether a runner is connected, as the hub sees it: a "Match tags" step prefers one that is. */
  online?: (runnerId: string) => boolean,
): Promise<
  | { systemPrompt: string; h: HarnessRow; harness: Harness; runnerRow?: RunnerRow; placement: Placement; matched?: Matched }
  | { waiting: Waiting[]; wake: string[] }
  | { problem: string }
> {
  // A snapshot no writer makes (a bug, a migration) fails the step rather than run on a guess.
  if (run.snapshot && !AgentSnapshot.safeParse(run.snapshot).success) return { problem: STATE_UNREADABLE };
  // A Job runs the agent as it was when the Job was created, while its person may open it; a workflow run, as it is now,
  // while everyone may: its runs are the workspace's, its chat included. Read in the one statement that checks it.
  const [current] = run.snapshot
    ? []
    : await db
        .select({
          systemPrompt: agents.systemPrompt,
          extraInstructions: agents.extraInstructions,
          model: agents.model,
          effort: agents.effort,
          harnessId: agents.harnessId,
          modelRule: agents.modelRule,
        })
        .from(agents)
        .where(
          and(
            eq(agents.id, node.agentId ?? ""),
            eq(agents.workspaceId, run.workspaceId),
            run.source === "workflow" ? workflowAgent(db, run) : openAgent(runReader(db, run)),
          ),
        );
  if (!run.snapshot && !current && node.agentId && (await agentThere(db, run.workspaceId, node.agentId))) return { problem: stored("agent.closed") };
  // A Job of a deleted agent never runs again: its step fails as one whose agent is gone.
  const baseAgent =
    run.source === "agent" && !run.agentId
      ? undefined
      : run.snapshot
        ? { ...run.snapshot, model: run.snapshot.model ?? null }
        : current && { ...current, systemPrompt: withAdditional(current.systemPrompt, current.extraInstructions) };
  // A "Match tags" agent's step runs where its rule chose, once, at its first start (`models/resolve.ts`); a person's
  // choice for the conversation is a Fixed one and wins.
  const rule = baseAgent && !step.chatSelection ? baseAgent.modelRule : undefined;
  let matched: Matched | undefined;
  // Only a step holding or waiting for no slot: one queued on or holding a harness's slot from before the rule stays as it went.
  if (rule && !step.matched && !step.working && !step.queuedAt) {
    const toolIds = (run.snapshot?.tools ?? (await skillsAndTools(db, node.agentId ?? "")).tools).map((t) => t.toolId);
    const got = await resolveRule(db, run, step, rule, { toolIds, online });
    // Every connection it matches is taken: it waits on them all (`SessionStarts.wait`).
    if (!("matched" in got)) return got;
    matched = got.matched;
  }
  // A pin outlives the rule: a workflow step whose agent went back to Fixed meanwhile keeps what was chosen for it.
  const pin = step.chatSelection ? undefined : (step.matched ?? matched);
  const agent = baseAgent && chosenFor(baseAgent, pin, step.chatSelection);
  // The agent's harness as read here takes the slot and runs the session; a step handed a slot
  // keeps the harness it queued on, wherever its agent went since.
  const harnessId = step.working && step.harnessId ? step.harnessId : agent?.harnessId;
  const [h] = harnessId
    ? await db
        .select()
        .from(harnesses)
        .where(and(eq(harnesses.id, harnessId), eq(harnesses.workspaceId, run.workspaceId)))
    : [];
  if (!agent || !h) return { problem: stored("engine.fail.agentGone") };
  // A Private harness or runner serves only its owner's own work (`runners/serves.ts`), read at each start.
  const person = openToAll(h) ? null : await servedFor(db, run.id);
  if (!(await harnessServes(db, h, run.id, person))) return { problem: stored("engine.fail.notServed") };
  if (h.type === "cloud") {
    // The harness's settings and key are read at each model call: only explicit agent overrides are kept.
    return {
      systemPrompt: agent.systemPrompt,
      h,
      harness: {
        id: h.id,
        type: "cloud",
        kind: h.kind as CloudKind,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.effort ? { effort: agent.effort } : {}),
      },
      placement: WORKSPACE,
      ...(matched ? { matched } : {}),
    };
  }
  // A case run stops at its first change or question: only a session on a model's API stops there before it acts.
  if (caseOf(run.trigger)) return { problem: stored("cases.runner") };
  // A revoked runner never comes back: the step would wait forever.
  const [runner] = h.runnerId
    ? await db
        .select()
        .from(runners)
        .where(and(eq(runners.id, h.runnerId), eq(runners.workspaceId, run.workspaceId)))
    : [];
  if (!runner || runner.revokedAt || !h.permissionMode) return { problem: RUNNER_REVOKED };
  if (!serves(runner, openToAll(runner) ? null : (person ?? (await servedFor(db, run.id))))) return { problem: stored("engine.fail.notServed") };
  if (!(await holdsRun(db, run.id, runner.id))) return { problem: stored("engine.fail.notHeld") };
  // A pin made before its step first started (Take next's claim, a start held at a checkpoint) was matched on the harness as
  // it was then: one switched since to skip approvals, which its rule doesn't name, is no harness the rule would choose.
  if (rule && pin && !matched && !step.startedAt && h.permissionMode === "bypassPermissions" && !rule.harness.includes(h.id))
    return { problem: stored("engine.fail.noMatch.other") };
  // Its credential, chosen once (`runners/grants.ts`): a step already placed keeps its placement.
  // A rule's choice says who pays: a metered choice never moves onto a subscription, nor a subscription onto a key.
  // A choice made now says its own credential, whatever an earlier read left on the step.
  const placement =
    (!matched && step.placement) || (pin?.billing === "workspace" ? WORKSPACE : await placementFor(db, run, { kind: h.kind, runnerId: runner.id }));
  if (pin?.billing === "user" && placement.kind !== "personal") return { problem: stored("engine.fail.noMatch.subscription") };
  const problem = await credentialProblem(db, h.kind, runner, placement);
  if (problem) return { problem };
  const model = agent.model ?? h.model;
  const effort = agent.effort ?? h.effort;
  const harness = {
    id: h.id,
    runnerId: h.runnerId!,
    kind: h.kind,
    permissionMode: h.permissionMode,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  } as CliHarness;
  return { systemPrompt: agent.systemPrompt, h, harness, runnerRow: runner, placement, ...(matched ? { matched } : {}) };
}

/** The agent as this step runs it: on its rule's pin, else on the person's choice for the conversation, else as it is. */
function chosenFor<A extends { harnessId: string }>(agent: A, pin: Matched | undefined, selection: StepRow["chatSelection"]) {
  if (pin) return { ...agent, harnessId: pin.harnessId, model: pin.model ?? undefined, effort: pin.effort ?? undefined };
  return selection ? { ...agent, ...selection } : agent;
}

/** Whether the agent is there, whoever may open it. */
const agentThere = async (db: Db | Tx, workspaceId: string, agentId: string) =>
  (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
  ).length > 0;

/**
 * Which agent a workflow run's step may run, as a condition on its row: one everyone may open, or the run's person's own that its
 * start kept as a limit, as a Private workflow's run does (`limitWorkflowRun`): who reads the run must open it too. Only a run its workflow
 * is a limit of, while that workflow is Private still: a Workspace or Custom one keeps an agent only to close the run to readers,
 * never to run one made private since, nor does one made Private after the start. A workflow chat has no workflow.
 */
const workflowAgent = (db: Db | Tx, run: Pick<RunRow, "id" | "workflowId" | "ownerId">) =>
  run.workflowId && run.ownerId
    ? or(
        everyone("agent"),
        and(
          eq(agents.ownerId, run.ownerId),
          exists(
            db
              .select({ id: runLimits.runId })
              .from(runLimits)
              .where(and(eq(runLimits.runId, run.id), eq(runLimits.itemType, "agent"), eq(runLimits.itemId, agents.id))),
          ),
          exists(
            db
              .select({ id: runLimits.runId })
              .from(runLimits)
              .where(and(eq(runLimits.runId, run.id), eq(runLimits.itemType, "workflow"))),
          ),
          exists(
            db
              .select({ id: workflows.id })
              .from(workflows)
              .where(and(eq(workflows.id, run.workflowId), ownersAloneAt(workflows.access))),
          ),
        ),
      )
    : everyone("agent");
