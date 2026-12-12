import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  agentSkills,
  agentTools,
  messages,
  proposals,
  questions,
  runs,
  skillPackageTools,
  stepRuns,
  tools,
  triggers,
  type ProposalItem,
} from "../db/schema.ts";
import { messageView } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import type { SetupRef } from "../messages/record-result.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { signInOf } from "../tools/catalog.ts";
import { refusedListing } from "../tools/mcp.ts";
import type { JobIdentity, PlatformApp } from "./call.ts";
import { CREATES } from "./proposals.ts";

// Whether what a conversation's applied proposals made can run (`setup_readiness`, the setup
// card). Read from the workspace's rows alone, so the card says the same whatever the agent
// wrote. States only: ids, names and kinds, never a credential, a setting's value or an error's words.

const traces = tracer("platform");
const counts = meter("platform");

/**
 * One thing that stops the setup from running, with the action that clears it. Harness and runner steps come as more kinds.
 * An item of an applied proposal that wasn't made: refused, or not made yet (still being made, or after the one that stopped the apply).
 */
export type SetupStep =
  { kind: "tool-sign-in" | "tool-settings"; toolId: string; name: string } | { kind: "item-refused" | "item-not-made"; tool: string; name: string | null };

export type Readiness = {
  /** Whether any proposal of the conversation made something: without one, there is no setup. */
  made: boolean;
  /** The setup's name: the business name of its first applied proposal that creates an agent, table or trigger, else of its first. */
  title: string | null;
  steps: SetupStep[];
  /** The conversation's Questions and Approvals still waiting: each is a step too. */
  waiting: number;
  ready: boolean;
};

const id = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The id an item's input names under `key`, an earlier item's reference resolved to what it created. */
function named(items: ProposalItem[], input: unknown, key: string): string | null {
  const value = (input as Record<string, unknown> | null)?.[key];
  const ref = (value as { $item?: unknown } | null)?.$item;
  return typeof ref === "number" ? (items[ref]?.createdId ?? null) : id(value);
}

/** Whether tool `t` is a setup's step: not signed in or set, or set but refused (401, 403) when its actions were listed (a wrong key). A timeout isn't one. */
export const blocksSetup = (t: Parameters<typeof signInOf>[0] & { actionsError: string | null }): boolean =>
  signInOf(t) === "needed" || refusedListing(t.actionsError);

/** What `runId`'s applied proposals made or changed, and what of it can't run yet. */
export function setupReadiness(db: Db, workspaceId: string, runId: string): Promise<Readiness> {
  return inSpan(traces, "platform.setup_readiness", { "dispand.job.id": runId }, errorKind, async (span) => {
    const applied = await db
      .select({ items: proposals.items, plugin: proposals.plugin })
      .from(proposals)
      .where(and(eq(proposals.runId, runId), eq(proposals.status, "approved")))
      .orderBy(asc(proposals.createdAt), asc(proposals.id));
    const agentIds = new Set<string>();
    const toolIds = new Set<string>();
    const triggerIds = new Set<string>();
    let title: string | null = null;
    let first: string | null = null;
    let made = false;
    // Unmade items, as of their proposal's last apply (`since`), and made items, as of their own.
    const unmade: { tool: string; name: string | null; refused: boolean; since: string }[] = [];
    const madeItems: { tool: string; usedAt: string }[] = [];
    for (const proposal of applied) {
      // Applied: one item at least taken, by proposal_apply or a direct call.
      const since = proposal.items.reduce((last, item) => (item.usedAt && item.usedAt > last ? item.usedAt : last), "");
      if (!since) continue;
      // Made: taken and ended without a refusal (an item still being made is `pending`).
      const done = proposal.items.filter((item) => item.usedAt !== undefined && !item.failed && !item.pending);
      for (const item of proposal.items)
        if (done.includes(item)) madeItems.push({ tool: item.tool, usedAt: item.usedAt! });
        else unmade.push({ tool: item.tool, name: id((item.input as { name?: unknown } | null)?.name), refused: item.failed === true, since });
      if (done.length === 0) continue;
      made = true;
      first ??= proposal.plugin;
      if (title === null && done.some((item) => ["agent", "table", "trigger"].includes(CREATES[item.tool] ?? ""))) title = proposal.plugin;
      for (const item of done) {
        const kind = CREATES[item.tool];
        if (kind === "agent" && item.createdId) agentIds.add(item.createdId);
        else if (kind === "tool" && item.createdId) toolIds.add(item.createdId);
        else if (kind === "trigger" && item.createdId) triggerIds.add(item.createdId);
        else if (item.tool === "triggers_update") {
          const trigger = named(proposal.items, item.input, "id");
          if (trigger) triggerIds.add(trigger);
        } else if (item.tool === "agents_update" || item.tool === "agents_set_tool_permission") {
          const agent = named(proposal.items, item.input, "id") ?? named(proposal.items, item.input, "agentId");
          if (agent) agentIds.add(agent);
        }
      }
    }
    // The triggers it made or changed, while on: a poll's tool counts, and so do the tools of the agent each starts, whoever made that agent.
    const createdTriggers = triggerIds.size
      ? await db
          .select({ agentId: triggers.agentId, config: triggers.config })
          .from(triggers)
          .where(and(inArray(triggers.id, [...triggerIds]), eq(triggers.enabled, true)))
      : [];
    for (const t of createdTriggers) {
      agentIds.add(t.agentId);
      const toolId = id((t.config as { toolId?: unknown } | null)?.toolId);
      if (toolId) toolIds.add(toolId);
    }
    // Its agents' tools: chosen, and those their skill packages bring.
    const held = agentIds.size
      ? await Promise.all([
          db
            .select({ toolId: agentTools.toolId })
            .from(agentTools)
            .where(inArray(agentTools.agentId, [...agentIds])),
          db
            .select({ toolId: skillPackageTools.toolId })
            .from(agentSkills)
            .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
            .where(inArray(agentSkills.agentId, [...agentIds])),
        ])
      : [];
    for (const h of held.flat()) toolIds.add(h.toolId);
    const [rows, open] = await Promise.all([
      toolIds.size
        ? db
            .select()
            .from(tools)
            .where(and(eq(tools.workspaceId, workspaceId), inArray(tools.id, [...toolIds])))
            .orderBy(asc(tools.name), asc(tools.id))
        : [],
      db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, "pending"), inArray(questions.kind, ["question", "approval"]))),
    ]);
    // An item made after an apply left one of its kind unmade replaces that one, and one only: how the agent is told to go on after a refusal.
    const replacing = [...madeItems];
    const left = unmade.filter((u) => {
      const by = replacing.findIndex((m) => m.tool === u.tool && m.usedAt > u.since);
      if (by >= 0) replacing.splice(by, 1);
      return by < 0;
    });
    const steps: SetupStep[] = [
      ...left.map((u): SetupStep => ({ kind: u.refused ? "item-refused" : "item-not-made", tool: u.tool, name: u.name })),
      ...rows
        .filter(blocksSetup)
        .map((t): SetupStep => ({ kind: t.auth === "oauth" ? "tool-sign-in" : "tool-settings", toolId: t.id, name: t.name })),
    ];
    const ready = made && steps.length === 0 && open.length === 0;
    span.setAttributes({ "dispand.setup.steps": steps.length, "dispand.setup.waiting": open.length });
    counts.counter("dispand.setup.readiness").add(1, { "dispand.result": !made ? "none" : ready ? "ready" : "steps" });
    return { made, title: title ?? first, steps, waiting: open.length, ready };
  });
}

/**
 * Adds the conversation's setup card, once: when an item of an applied proposal is made, whatever
 * the agent writes after it. The card holds the run's id only; a later proposal changes what it
 * reads, not the card.
 */
export async function addSetupCard(app: PlatformApp, job: JobIdentity): Promise<void> {
  const made = await app.db.transaction(async (tx) => {
    // Under the run's lock: of two items made at once, one adds it.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, job.runId)).for("update");
    const [shown] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.runId, job.runId), eq(messages.role, "tool"), sql`${messages.result}->>'kind' = 'setup'`))
      .limit(1);
    if (shown) return null;
    // The Job's step: the one whose session calls.
    const [step] = await tx
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, job.runId), isNotNull(stepRuns.sessionId)))
      .limit(1);
    if (!step) return null;
    const result: SetupRef = { kind: "setup", runId: job.runId };
    const [message] = await tx
      .insert(messages)
      .values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step.id, role: "tool", text: "setup", result })
      .returning();
    return message!;
  });
  if (!made) return;
  counts.counter("dispand.setup.cards").add(1);
  app.engine.settled([{ type: "message", message: messageView(made) }]);
}
