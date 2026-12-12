import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  agents,
  agentTools,
  harnesses,
  messages,
  plugins,
  proposals,
  questions,
  runners,
  runs,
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
import { CREATES, generatedName } from "./proposals.ts";

// Whether what a conversation's applied proposals made can run (`setup_readiness`, the setup
// card). Read from the workspace's rows and which runners are connected, so the card says the
// same whatever the agent wrote. States only: ids, names and kinds, never a credential, a setting's value or an error's words.

const traces = tracer("platform");
const counts = meter("platform");

/**
 * One thing that stops the setup from running, with the action that clears it: a tool to sign in
 * to or set; an agent (`name`) that needs a model (`harness`) or Claude Code or Codex on a
 * connected runner (`runner`), drafted (`draft`) or made; a draft whose harness exists, to set up
 * (`set-up`, in its plugin).
 */
export type SetupStep =
  | { kind: "tool-sign-in" | "tool-settings"; toolId: string; name: string }
  | { kind: "harness" | "runner"; name: string; draft: boolean }
  | { kind: "set-up"; name: string; pluginId: string };

/** Where Readiness reads what runs now: the rows, and which runners are connected. */
type ReadinessApp = Pick<PlatformApp, "db" | "hub">;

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

/** What `runId`'s applied proposals made or changed, and what of it can't run yet. */
export function setupReadiness(app: ReadinessApp, workspaceId: string, runId: string): Promise<Readiness> {
  const { db } = app;
  return inSpan(traces, "platform.setup_readiness", { "dispand.job.id": runId }, errorKind, async (span) => {
    const applied = await db
      .select({ items: proposals.items, plugin: proposals.plugin })
      .from(proposals)
      .where(and(eq(proposals.runId, runId), eq(proposals.status, "approved")))
      .orderBy(asc(proposals.createdAt), asc(proposals.id));
    const agentIds = new Set<string>();
    const toolIds = new Set<string>();
    const triggerIds = new Set<string>();
    const drafts: { plugin: string; name: unknown }[] = [];
    let title: string | null = null;
    let first: string | null = null;
    let made = false;
    for (const proposal of applied) {
      // Made: taken and ended without a refusal (an item still being made is `pending`).
      const done = proposal.items.filter((item) => item.usedAt !== undefined && !item.failed && !item.pending);
      if (done.length === 0) continue;
      made = true;
      first ??= proposal.plugin;
      if (title === null && done.some((item) => item.tool === "agents_draft" || ["agent", "table", "trigger"].includes(CREATES[item.tool] ?? "")))
        title = proposal.plugin;
      for (const item of done) {
        const kind = CREATES[item.tool];
        if (item.tool === "agents_draft") drafts.push(item.input as (typeof drafts)[number]);
        if (kind === "agent" && item.createdId) agentIds.add(item.createdId);
        else if (kind === "tool" && item.createdId) toolIds.add(item.createdId);
        else if (kind === "trigger" && item.createdId) triggerIds.add(item.createdId);
        else if (item.tool === "agents_update" || item.tool === "agents_set_tool_permission") {
          const agent = named(proposal.items, item.input, "id") ?? named(proposal.items, item.input, "agentId");
          if (agent) agentIds.add(agent);
        }
      }
    }
    // A draft is set up once its plugin records an agent made for it (by an approved proposal or a manager's setup): that agent counts as made.
    const draftPlugins = drafts.length
      ? await db
          .select({ id: plugins.id, name: plugins.name, created: plugins.created, definitions: plugins.definitions })
          .from(plugins)
          .where(
            and(
              eq(plugins.workspaceId, workspaceId),
              eq(plugins.source, "generated"),
              inArray(plugins.name, [...new Set(drafts.map((d) => generatedName(d.plugin)))]),
            ),
          )
      : [];
    // Set up while the agent its plugin records for it is there; deleted since, it is a draft again.
    const recorded = draftPlugins.flatMap((p) => Object.values(p.created.from ?? {}));
    const live = recorded.length
      ? new Set(
          (
            await db
              .select({ id: agents.id })
              .from(agents)
              .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, recorded)))
          ).map((a) => a.id),
        )
      : new Set<string>();
    const waitingDrafts: { name: string; harness: "cli" | "cloud"; pluginId: string }[] = [];
    for (const draft of drafts) {
      const plugin = draftPlugins.find((p) => p.name === generatedName(draft.plugin));
      const definition = plugin?.definitions.agents.find((d) => typeof draft.name === "string" && d.name.toLowerCase() === draft.name.toLowerCase());
      // Its plugin or definition removed by a manager: nothing waits for it.
      if (!plugin || !definition) continue;
      const setUp = plugin.created.from?.[`agent:${definition.name}`];
      if (setUp && live.has(setUp)) agentIds.add(setUp);
      else if (!waitingDrafts.some((d) => d.pluginId === plugin.id && d.name === definition.name))
        // What it needs as the definition says now: a later draft of that name replaced it.
        waitingDrafts.push({ name: definition.name, harness: definition.harness ?? "cloud", pluginId: plugin.id });
    }
    // The triggers it made: a poll's tool counts, and so do the tools of the agent each starts, whoever made that agent.
    const createdTriggers = triggerIds.size
      ? await db
          .select({ agentId: triggers.agentId, config: triggers.config })
          .from(triggers)
          .where(inArray(triggers.id, [...triggerIds]))
      : [];
    for (const t of createdTriggers) {
      agentIds.add(t.agentId);
      const toolId = id((t.config as { toolId?: unknown } | null)?.toolId);
      if (toolId) toolIds.add(toolId);
    }
    const held = agentIds.size
      ? await db
          .select({ toolId: agentTools.toolId })
          .from(agentTools)
          .where(inArray(agentTools.agentId, [...agentIds]))
      : [];
    for (const h of held) toolIds.add(h.toolId);
    const [rows, open, models, madeAgents] = await Promise.all([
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
      db
        .select({ id: harnesses.id, type: harnesses.type, runnerId: harnesses.runnerId, revokedAt: runners.revokedAt })
        .from(harnesses)
        .leftJoin(runners, eq(runners.id, harnesses.runnerId))
        .where(eq(harnesses.workspaceId, workspaceId)),
      agentIds.size
        ? db
            .select({ name: agents.name, harnessId: agents.harnessId })
            .from(agents)
            .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, [...agentIds])))
            .orderBy(asc(agents.name), asc(agents.id))
        : [],
    ]);
    // A harness runs now when it is a cloud provider's, or a CLI whose runner is connected (as `harnesses_limits` says).
    const runsNow = (h: (typeof models)[number]) => h.type === "cloud" || (h.runnerId !== null && h.revokedAt === null && app.hub.isOnline(h.runnerId));
    const cliRuns = models.some((h) => h.type === "cli" && runsNow(h));
    const anyRuns = models.some(runsNow);
    const steps: SetupStep[] = [
      // An agent made on a harness that can't run now: its CLI's runner isn't connected.
      ...madeAgents.flatMap((a): SetupStep[] => {
        const harness = models.find((h) => h.id === a.harnessId);
        return harness && !runsNow(harness) ? [{ kind: "runner", name: a.name, draft: false }] : [];
      }),
      ...waitingDrafts.map((d): SetupStep =>
        d.harness === "cli" && !cliRuns
          ? { kind: "runner", name: d.name, draft: true }
          : d.harness === "cloud" && !anyRuns
            ? { kind: "harness", name: d.name, draft: true }
            : { kind: "set-up", name: d.name, pluginId: d.pluginId },
      ),
    ];
    steps.push(
      ...rows
        // Not signed in or set, or set but refused (401, 403) when its actions were listed: a wrong key. A timeout isn't a step.
        .filter((t) => signInOf(t) === "needed" || refusedListing(t.actionsError))
        .map((t): SetupStep => ({ kind: t.auth === "oauth" ? "tool-sign-in" : "tool-settings", toolId: t.id, name: t.name })),
    );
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
