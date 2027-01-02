import { everyone } from "../access/kinds.ts";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { openAgent } from "../triggers/access.ts";
import { openAccount } from "../tools/access.ts";
import {
  agents,
  agentSkills,
  agentTools,
  harnesses,
  messages,
  plugins,
  proposals,
  questions,
  runners,
  runs,
  setupSteps,
  skillPackageTools,
  stepRuns,
  tools,
  triggers,
  type ManagerStep,
  type ProposalItem,
} from "../db/schema.ts";
import { inRunScope } from "../db/scope.ts";
import type { Engine } from "../engine/engine.ts";
import { messageView } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import type { SetupRef } from "../messages/record-result.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { type Mine, type ProvidesClient, signInOf } from "../tools/catalog.ts";
import { refusedListing } from "../tools/mcp.ts";
import { signInsOf } from "../tools/store.ts";
import type { JobIdentity, PlatformApp } from "./call.ts";
import { CREATES, generatedName, managersOf } from "./proposals.ts";

// Whether what a conversation's applied proposals made can run (`setup_readiness`, the setup
// card). Read from the workspace's rows and which runners are connected, so the card says the
// same whatever the agent wrote. States only: ids, names and kinds, never a credential, a setting's value or an error's words.

const traces = tracer("platform");
const counts = meter("platform");

/** An item a restart cut in its call: it may have been made, which the agent settles by its proposal and index (`settleInterrupted`). */
type Interrupted = { interrupted: true; proposalId: string; item: number };

/**
 * One thing that stops the setup from running, with the action that clears it: a tool to sign in
 * to or set; an agent (`name`) that needs a model (`harness`) or Claude Code or Codex on a
 * connected runner (`runner`), drafted (`draft`) or made; a draft whose harness exists, to set up
 * (`set-up`, in its plugin). An item of an applied proposal that wasn't made: refused, or not made
 * yet (still being made, or after the one that stopped the apply). `refused`: the tool is signed in or set, and turned
 * that sign-in or key down.
 */
export type SetupStep =
  | { kind: "tool-sign-in" | "tool-settings"; toolId: string; name: string; refused?: true; own?: true }
  | ({ kind: "item-refused" | "item-not-made"; tool: string; name: string | null } & Partial<Interrupted>)
  | { kind: "harness" | "runner"; name: string; draft: boolean; pluginId?: string; runnerId?: string }
  | { kind: "set-up"; name: string; pluginId: string };

/** A step Dispand sees done: a tool signed in or set, or a draft set up, and when (null when it isn't recorded). */
export type DoneStep = { kind: "tool" | "draft"; id: string; name: string; at: Date | null };

/**
 * A step the agent asked of its person (`setup_steps`): the agent's words, and the person's own word on whether it is done.
 * A manager's step (`platform/manager-steps.ts`) is Dispand's, done once a manager approved it: `manager` gives who may
 * approve it now and, while its Approval waits, whom it was sent to.
 */
export type AskedStep = Pick<typeof setupSteps.$inferSelect, "id" | "title" | "note" | "instructions" | "otherwise" | "required" | "state" | "changedAt"> & {
  manager: { managers: { userId: string; name: string }[]; sentTo: string | null } | null;
};

/** Whether an asked step still holds the setup back: a required one not done, unless its person can't and the agent said what it does instead. */
export const holdsBack = (s: AskedStep): boolean => s.required && s.state !== "done" && !(s.state === "cant" && s.otherwise !== null);

/**
 * Where a manager's step sent (`sendManagerStep`) stands: its Approval `waiting`; `approved`, its items being made or
 * left unmade by an apply cut short (sending it again makes them); or `free` to send, never sent, declined or stopped.
 */
export const sentState = (manager: ManagerStep, status: string | undefined): "waiting" | "approved" | "free" =>
  !manager.proposalId ? "free" : status === "asked" ? "waiting" : status === "approved" && !manager.stopped ? "approved" : "free";

/** The asked steps of these runs, a manager's with who manages the workspace now and whom it is out with. */
async function askedSteps(db: PlatformApp["db"], runIds: string[]): Promise<(AskedStep & { runId: string })[]> {
  const rows = await stepRows(db, runIds);
  const sent = rows.flatMap((r) => (r.manager?.proposalId ? [r.manager.proposalId] : []));
  const status = new Map(
    sent.length
      ? (await db.select({ id: proposals.id, status: proposals.status }).from(proposals).where(inArray(proposals.id, sent))).map((p) => [p.id, p.status])
      : [],
  );
  // Each manager's step offered to whoever holds every permission its items need, read once per set of them.
  const byNeeds = new Map<string, Promise<{ userId: string; name: string }[]>>();
  const holders = async (runId: string, held: ManagerStep) => {
    // Loaded here: the step's module reads this one.
    const needs = await (await import("./manager-steps.ts")).stepPermissions(db, held);
    const key = `${runId} ${needs.join(",")}`;
    if (!byNeeds.has(key)) byNeeds.set(key, managersOf(db, runId, needs));
    return byNeeds.get(key)!;
  };
  return Promise.all(
    rows.map(async ({ manager, ...r }) => {
      const managing = manager ? await holders(r.runId, manager) : [];
      return {
        ...r,
        manager: manager
          ? {
              managers: managing,
              sentTo:
                sentState(manager, status.get(manager.proposalId ?? "")) === "waiting" && managing.some((m) => m.userId === manager.to)
                  ? (manager.to ?? null)
                  : null,
            }
          : null,
      };
    }),
  );
}

const stepRows = (db: PlatformApp["db"], runIds: string[]) =>
  db
    .select({
      runId: setupSteps.runId,
      id: setupSteps.id,
      title: setupSteps.title,
      note: setupSteps.note,
      instructions: setupSteps.instructions,
      otherwise: setupSteps.otherwise,
      required: setupSteps.required,
      state: setupSteps.state,
      changedAt: setupSteps.changedAt,
      manager: setupSteps.manager,
    })
    .from(setupSteps)
    .where(inArray(setupSteps.runId, runIds))
    .orderBy(asc(setupSteps.position));

/** Where Readiness reads what runs now: the rows, which runners are connected, and which sign-ins the install provides a client for. */
type ReadinessApp = Pick<PlatformApp, "db"> & { tools: ProvidesClient; hub: Pick<PlatformApp["hub"], "isOnline"> };

export type Readiness = {
  /** Whether any proposal of the conversation made something: without one, there is no setup. */
  made: boolean;
  /** The setup's name: the business name of its first applied proposal that creates an agent, table or trigger, else of its first. */
  title: string | null;
  steps: SetupStep[];
  /** The steps already done, which nobody has to do any more. */
  done: DoneStep[];
  /** What the agent asked its person to do, in its order, done or not: each that holds the setup back (`holdsBack`) is a step left too. */
  asked: AskedStep[];
  /** The conversation's Questions and Approvals still waiting: each is a step too. */
  waiting: number;
  ready: boolean;
  /** Whether a trigger it made or changed starts Jobs by itself (anything but a button) and is on: its person is offered notifications on the card. */
  startsAlone: boolean;
};

const id = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** What an item is about, when a made item may replace an unmade one only of the same: a workflow save's workflow, by its id, or its name when it is new. */
const aboutOf = (tool: string, input: unknown): string | null => {
  const { id: workflow, name } = (input ?? {}) as { id?: unknown; name?: unknown };
  return tool === "workflows_save" ? (id(workflow) ?? `name:${id(name)}`) : null;
};

/** The id an item's input names under `key`, an earlier item's reference resolved to what it created. */
function named(items: ProposalItem[], input: unknown, key: string): string | null {
  const value = (input as Record<string, unknown> | null)?.[key];
  const ref = (value as { $item?: unknown } | null)?.$item;
  return typeof ref === "number" ? (items[ref]?.createdId ?? null) : id(value);
}

/** Whether tool `t` is a setup's step: not signed in or set, or set but refused (401, 403) when its actions were listed (a wrong key). A timeout isn't one. `mine`: as its person finds it (`signInOf`). */
export const blocksSetup = (t: Parameters<typeof signInOf>[0] & { actionsError: string | null }, provides: ProvidesClient = {}, mine?: Mine): boolean =>
  signInOf(t, provides, mine) === "needed" || refusedListing(t.actionsError);

const toolStep = (t: typeof tools.$inferSelect, signIn: ReturnType<typeof signInOf>): SetupStep => ({
  kind: t.auth === "oauth" ? "tool-sign-in" : "tool-settings",
  toolId: t.id,
  name: t.name,
  ...(signIn === "connected" ? { refused: true as const } : {}),
  // A person's own mailbox: theirs to connect, as a sign-in is (`setup-next.ts`).
  ...(t.auth !== "oauth" && t.signInMode === "private" ? { own: true as const } : {}),
});

type Draft = { plugin: string; name: unknown };

/** The generated plugins that hold `drafts`, and when each agent their setups recorded, if still there, was made. */
async function draftPluginsOf(db: ReadinessApp["db"], workspaceId: string, drafts: Draft[]) {
  if (drafts.length === 0) return { plugins: [], live: new Map<string, Date>() };
  const rows = await db
    .select({ id: plugins.id, name: plugins.name, created: plugins.created, definitions: plugins.definitions })
    .from(plugins)
    .where(
      and(
        eq(plugins.workspaceId, workspaceId),
        eq(plugins.source, "generated"),
        inArray(plugins.name, [...new Set(drafts.map((d) => generatedName(d.plugin)))]),
      ),
    );
  // Set up while the agent its plugin records for it is there; deleted since, it is a draft again.
  const recorded = rows.flatMap((p) => Object.values(p.created.from ?? {}));
  const live = recorded.length
    ? await db
        .select({ id: agents.id, createdAt: agents.createdAt })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, recorded)))
    : [];
  return { plugins: rows, live: new Map(live.map((a) => [a.id, a.createdAt] as const)) };
}

/**
 * The drafts of `drafts` (`agents_draft` items) still waiting: a draft is set up while its plugin
 * records a live agent made for it (by an approved proposal or a manager's setup), and that agent then counts as made
 * (added to `agentIds`) and its draft as `done`.
 */
function draftsWaiting(drafts: Draft[], held: Awaited<ReturnType<typeof draftPluginsOf>>, agentIds: Set<string>, done: DoneStep[]) {
  const waitingDrafts: { name: string; harness: "cli" | "cloud"; pluginId: string }[] = [];
  for (const draft of drafts) {
    const plugin = held.plugins.find((p) => p.name === generatedName(draft.plugin));
    const definition = plugin?.definitions.agents.find((d) => typeof draft.name === "string" && d.name.toLowerCase() === draft.name.toLowerCase());
    // Its plugin or definition removed by a manager: nothing waits for it.
    if (!plugin || !definition) continue;
    const setUp = plugin.created.from?.[`agent:${definition.name}`];
    const madeAt = setUp && held.live.get(setUp);
    if (setUp && madeAt) {
      agentIds.add(setUp);
      if (!done.some((d) => d.id === setUp)) done.push({ kind: "draft", id: setUp, name: definition.name, at: madeAt });
    } else if (!waitingDrafts.some((d) => d.pluginId === plugin.id && d.name === definition.name))
      // What it needs as the definition says now: a later draft of that name replaced it.
      waitingDrafts.push({ name: definition.name, harness: definition.harness ?? "cloud", pluginId: plugin.id });
  }
  return waitingDrafts;
}

/** What the items of a conversation's applied proposals, oldest first, made or changed, and which weren't made. */
function appliedItems(applied: Pick<typeof proposals.$inferSelect, "id" | "items" | "plugin">[]) {
  const agentIds = new Set<string>();
  const toolIds = new Set<string>();
  const triggerIds = new Set<string>();
  const drafts: { plugin: string; name: unknown }[] = [];
  let title: string | null = null;
  let first: string | null = null;
  let made = false;
  // Unmade items, as of their proposal's last apply (`since`), and made items, as of their own.
  const unmade: { tool: string; about: string | null; name: string | null; refused: boolean; interrupted?: Interrupted; since: string; proposal: number }[] =
    [];
  const madeItems: { tool: string; about: string | null; usedAt: string; proposal: number }[] = [];
  for (const [index, proposal] of applied.entries()) {
    const { items } = proposal;
    // Applied: one item at least taken, by proposal_apply or a direct call.
    const since = items.reduce((last, item) => (item.usedAt && item.usedAt > last ? item.usedAt : last), "");
    if (!since) continue;
    // Made: taken and ended without a refusal (an item still being made is `pending`).
    const done = items.filter((item) => item.usedAt !== undefined && !item.failed && !item.pending);
    for (const [at, item] of items.entries())
      if (done.includes(item)) madeItems.push({ tool: item.tool, about: aboutOf(item.tool, item.input), usedAt: item.usedAt!, proposal: index });
      // A refusal stands as of its own apply; a later item of the proposal applied after it doesn't move it.
      else
        unmade.push({
          tool: item.tool,
          about: aboutOf(item.tool, item.input),
          name: id((item.input as { name?: unknown } | null)?.name),
          refused: item.failed === true,
          ...(item.interrupted ? { interrupted: { interrupted: true as const, proposalId: proposal.id, item: at } } : {}),
          since: (item.failed && item.usedAt) || since,
          proposal: index,
        });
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
      else if (item.tool === "triggers_update") {
        const trigger = named(proposal.items, item.input, "id");
        if (trigger) triggerIds.add(trigger);
      } else if (item.tool === "agents_update" || item.tool === "agents_set_tool_permission") {
        const agent = named(proposal.items, item.input, "id") ?? named(proposal.items, item.input, "agentId");
        if (agent) agentIds.add(agent);
      }
    }
  }
  return { agentIds, toolIds, triggerIds, drafts, title: title ?? first, made, unmade, madeItems };
}

/** The tool accounts open to everyone, or to one of these people: as agents (`keepOpen`), a restricted one is told only to who may use it. */
const openToOne = (db: ReadinessApp["db"], personIds: string[]) => or(everyone("account"), ...personIds.map((ownerId) => openAccount({ db, ownerId })));

/** Leaves in these setups the agents that are open to one of these people, or to everyone. */
async function keepOpen(db: ReadinessApp["db"], setups: { agentIds: Set<string> }[], personIds: string[]): Promise<void> {
  const agentIds = setups.flatMap((s) => [...s.agentIds]);
  if (!agentIds.length) return;
  const open = or(everyone("agent"), ...personIds.map((ownerId) => openAgent({ db, ownerId })));
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(inArray(agents.id, agentIds), open));
  for (const s of setups) for (const id of s.agentIds) if (!rows.some((a) => a.id === id)) s.agentIds.delete(id);
}

/** What `runId`'s applied proposals made or changed, and what of it can't run yet, as `readerId` is told it (`readinessOf`). */
export function setupReadiness(app: ReadinessApp, workspaceId: string, runId: string, readerId?: string): Promise<Readiness> {
  return inSpan(traces, "platform.setup_readiness", { "dispand.job.id": runId }, errorKind, async (span) => {
    const read = (await readinessOf(app, workspaceId, [runId], readerId)).get(runId)!;
    span.setAttributes({ "dispand.setup.steps": read.steps.length + read.asked.filter(holdsBack).length, "dispand.setup.waiting": read.waiting });
    counts.counter("dispand.setup.readiness").add(1, { "dispand.result": !read.made && !read.asked.length ? "none" : read.ready ? "ready" : "steps" });
    return read;
  });
}

/**
 * `setupReadiness` of each of these conversations of the workspace, in as many reads as for one. How their person's private account stands
 * counts only where nobody else reads it: in a conversation they haven't shared, or for them, as `readerId`. Anyone else, a Job
 * included (none given), is told how the tool stands for the workspace.
 */
export async function readinessOf(
  { db, hub, tools: provides }: ReadinessApp,
  workspaceId: string,
  runIds: string[],
  readerId?: string,
): Promise<Map<string, Readiness>> {
  if (runIds.length === 0) return new Map();
  const applied = await db
    .select({ id: proposals.id, runId: proposals.runId, items: proposals.items, plugin: proposals.plugin })
    .from(proposals)
    .where(and(inArray(proposals.runId, runIds), eq(proposals.status, "approved")))
    .orderBy(asc(proposals.createdAt), asc(proposals.id));
  const setups = runIds.map((runId) => ({ runId, done: [] as DoneStep[], ...appliedItems(applied.filter((p) => p.runId === runId)) }));
  const drafted = await draftPluginsOf(
    db,
    workspaceId,
    setups.flatMap((s) => s.drafts),
  );
  const waitingDrafts = new Map(setups.map((s) => [s.runId, draftsWaiting(s.drafts, drafted, s.agentIds, s.done)]));
  // The triggers it made or changed, while on: a poll's tool counts, and so do the tools of the agent each starts, whoever made that agent.
  const triggerIds = setups.flatMap((s) => [...s.triggerIds]);
  const createdTriggers = triggerIds.length
    ? await db
        .select({ id: triggers.id, agentId: triggers.agentId, config: triggers.config, enabled: triggers.enabled })
        .from(triggers)
        .where(inArray(triggers.id, triggerIds))
    : [];
  for (const s of setups)
    for (const t of createdTriggers.filter((t) => t.enabled && s.triggerIds.has(t.id))) {
      s.agentIds.add(t.agentId);
      const toolId = id((t.config as { toolId?: unknown } | null)?.toolId);
      if (toolId) s.toolIds.add(toolId);
    }
  // On a tool of private accounts, the step is the conversation's person's: done once their own account is connected.
  const conversation = alias(runs, "conversation");
  const people = await db
    .select({ runId: runs.id, ownerId: runs.ownerId, unshared: sql<boolean>`${conversation.id} is not null and ${conversation.sharedAt} is null` })
    .from(runs)
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(inArray(runs.id, runIds));
  const personOf = (runId: string) => people.find((p) => p.runId === runId && (p.unshared || p.ownerId === readerId))?.ownerId;
  // Its agents, but someone's private one: neither it nor what it uses is told to anyone else.
  const persons = [...new Set(runIds.flatMap((runId) => personOf(runId) ?? []))];
  await keepOpen(db, setups, persons);
  // Its agents' tools: chosen, and those their skill packages bring.
  const agentIds = [...new Set(setups.flatMap((s) => [...s.agentIds]))];
  const held = agentIds.length
    ? await Promise.all([
        db.select({ agentId: agentTools.agentId, toolId: agentTools.toolId }).from(agentTools).where(inArray(agentTools.agentId, agentIds)),
        db
          .select({ agentId: agentSkills.agentId, toolId: skillPackageTools.toolId })
          .from(agentSkills)
          .innerJoin(skillPackageTools, eq(skillPackageTools.packageId, agentSkills.packageId))
          .where(inArray(agentSkills.agentId, agentIds)),
      ])
    : [];
  for (const s of setups) for (const h of held.flat()) if (s.agentIds.has(h.agentId)) s.toolIds.add(h.toolId);
  const toolIds = [...new Set(setups.flatMap((s) => [...s.toolIds]))];
  const [toolRows, open, models, madeAgents, askedRows] = await Promise.all([
    toolIds.length
      ? db
          .select()
          .from(tools)
          .where(and(eq(tools.workspaceId, workspaceId), inArray(tools.id, toolIds), openToOne(db, persons)))
          .orderBy(asc(tools.name), asc(tools.id))
      : [],
    db
      .select({ runId: questions.runId })
      .from(questions)
      .where(
        and(
          inArray(questions.runId, runIds),
          eq(questions.status, "pending"),
          inArray(questions.kind, ["question", "approval"]),
          // A manager's step sent waits on that manager, not on the conversation's person: its step says so.
          sql`NOT EXISTS (SELECT 1 FROM ${setupSteps} WHERE ${setupSteps.runId} = ${questions.runId} AND ${setupSteps.manager} ->> 'proposalId' = ${questions.proposalId})`,
        ),
      ),
    db
      .select({ id: harnesses.id, type: harnesses.type, runnerId: harnesses.runnerId, revokedAt: runners.revokedAt })
      .from(harnesses)
      .leftJoin(runners, eq(runners.id, harnesses.runnerId))
      .where(eq(harnesses.workspaceId, workspaceId)),
    agentIds.length
      ? db
          .select({ id: agents.id, name: agents.name, harnessId: agents.harnessId })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, agentIds)))
          .orderBy(asc(agents.name), asc(agents.id))
      : [],
    askedSteps(db, runIds),
  ]);
  const mine = await signInsOf(
    db,
    toolRows,
    people.flatMap((p) => p.ownerId ?? []),
  );
  // A harness runs now when it is a cloud provider's, or a CLI whose runner is connected (as `harnesses_limits` says).
  const runsNow = (h: (typeof models)[number]) => h.type === "cloud" || (h.runnerId !== null && h.revokedAt === null && hub.isOnline(h.runnerId));
  const cliRuns = models.some((h) => h.type === "cli" && runsNow(h));
  const anyRuns = models.some(runsNow);
  return new Map(
    setups.map(({ runId, made, title, unmade, madeItems, done, ...s }) => {
      // An item another proposal made after an apply left one of its kind (a workflow save: the same workflow) unmade replaces that one, and one only: how the agent is told to go on after a refusal.
      // Matched in time order, each to the earliest replacement after it, so none is used up on a later one; the steps keep the proposals' order.
      const replacing = madeItems.toSorted((a, b) => a.usedAt.localeCompare(b.usedAt));
      const replaced = new Set(
        unmade
          .toSorted((a, b) => a.since.localeCompare(b.since))
          .filter((u) => {
            // A restart's marker stays until the agent settles it: another item of its kind doesn't say whether it was made.
            if (u.interrupted) return false;
            const by = replacing.findIndex((m) => m.tool === u.tool && m.about === u.about && m.proposal !== u.proposal && m.usedAt > u.since);
            if (by >= 0) replacing.splice(by, 1);
            return by >= 0;
          }),
      );
      const left = unmade.filter((u) => !replaced.has(u));
      const rows = toolRows.filter((t) => s.toolIds.has(t.id));
      const person = personOf(runId);
      const theirs = (t: (typeof rows)[number]) => (person ? mine(t.id, person) : undefined);
      const steps: SetupStep[] = [
        ...left.map((u): SetupStep => ({
          kind: u.refused ? "item-refused" : "item-not-made",
          tool: u.tool,
          name: u.name,
          ...u.interrupted,
        })),
        // An agent made on a harness that can't run now: its CLI's runner isn't connected.
        ...madeAgents.flatMap((a): SetupStep[] => {
          const harness = s.agentIds.has(a.id) && models.find((h) => h.id === a.harnessId);
          return harness && !runsNow(harness)
            ? [{ kind: "runner", name: a.name, draft: false, ...(harness.runnerId ? { runnerId: harness.runnerId } : {}) }]
            : [];
        }),
        ...waitingDrafts
          .get(runId)!
          .map((d): SetupStep =>
            d.harness === "cli" && !cliRuns
              ? { kind: "runner", name: d.name, draft: true, pluginId: d.pluginId }
              : d.harness === "cloud" && !anyRuns
                ? { kind: "harness", name: d.name, draft: true, pluginId: d.pluginId }
                : { kind: "set-up", name: d.name, pluginId: d.pluginId },
          ),
        ...rows.filter((t) => blocksSetup(t, provides, theirs(t))).map((t) => toolStep(t, signInOf(t, provides, theirs(t)))),
      ];
      for (const t of rows)
        if (!blocksSetup(t, provides, theirs(t)) && signInOf(t, provides, theirs(t)) === "connected")
          done.push({ kind: "tool", id: t.id, name: t.name, at: t.signInMode === "private" ? null : t.signedInAt });
      const asked = askedRows.filter((a) => a.runId === runId).map(({ runId: _run, ...a }) => a);
      const waiting = open.filter((q) => q.runId === runId).length;
      const ready = (made || asked.length > 0) && steps.length === 0 && !asked.some(holdsBack) && waiting === 0;
      // Off too: an agent makes its self-starting trigger off, and it starts Jobs by itself once its person turns it on.
      const startsAlone = createdTriggers.some((t) => s.triggerIds.has(t.id) && (t.config as { kind?: unknown } | null)?.kind !== "manual");
      return [runId, { made, title, steps, done, asked, waiting, ready, startsAlone }];
    }),
  );
}

/**
 * Adds the conversation's setup card, once: when an item of an applied proposal is made, or the agent asks its person
 * to do something (`setup_steps`), whatever it writes after it. The card holds the run's id only; a later proposal
 * changes what it reads, not the card.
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
    // The Job's step: the one whose session calls; none in a conversation held in an AI host.
    const [step] = await tx
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, job.runId), isNotNull(stepRuns.sessionId)))
      .limit(1);
    const result: SetupRef = { kind: "setup", runId: job.runId };
    const [message] = await tx
      .insert(messages)
      .values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step?.id ?? null, role: "tool", text: "setup", result })
      .returning();
    return message!;
  });
  if (!made) return;
  counts.counter("dispand.setup.cards").add(1);
  app.engine.settled([{ type: "message", message: messageView(made) }]);
}

/**
 * Once runner `runnerId` connects, wakes each conversation whose setup card waited on it (`Engine.wakeChat`): a
 * conversation of the person who saved a CLI harness on it, whose readiness had a `runner` step this connection
 * cleared. Once per harness: a conversation its event already woke isn't woken again by a later reconnect. Not a
 * personal subscription's chat: its turns are its subscriber's to start.
 */
export async function wakeSetupsOnRunner(app: Omit<ReadinessApp, "tools"> & { engine: Pick<Engine, "wakeChat"> }, runnerId: string): Promise<void> {
  // In the runner's workspace, its connection's scope (`RunnerHub`), where every harness on it is: its CLI harnesses, newest
  // first, and their owners' running conversations with a setup card.
  const candidates = await app.db
    .selectDistinct({
      runId: runs.id,
      workspaceId: runs.workspaceId,
      ownerId: runs.ownerId,
      harnessId: harnesses.id,
      createdAt: harnesses.createdAt,
    })
    .from(harnesses)
    .innerJoin(runs, and(eq(runs.workspaceId, harnesses.workspaceId), eq(runs.ownerId, harnesses.ownerId), eq(runs.status, "running")))
    .innerJoin(messages, and(eq(messages.runId, runs.id), eq(messages.role, "tool"), sql`${messages.result}->>'kind' = 'setup'`))
    .where(and(eq(harnesses.runnerId, runnerId), eq(harnesses.type, "cli")))
    .orderBy(desc(harnesses.createdAt), asc(harnesses.id));
  // Only `runner` steps are compared below: a tool's sign-in changes none.
  const online = { ...app, tools: {} };
  const offline = { ...online, hub: { isOnline: (id: string) => id !== runnerId && app.hub.isOnline(id) } };
  const runnerSteps = (r: Readiness) => r.steps.filter((s) => s.kind === "runner").length;
  for (const runId of new Set(candidates.map((c) => c.runId))) {
    const mine = candidates.filter((c) => c.runId === runId);
    const { workspaceId, ownerId } = mine[0]!;
    await inRunScope(app.db, runId, async () => {
      // The harnesses whose event already woke it: none of them wakes it again.
      const woken = await app.db
        .select({ harnessId: sql<string>`${messages.result}->>'harnessId'` })
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.role, "user"), sql`${messages.result}->>'event' = 'runner-connected'`));
      const harness = mine.find((c) => !woken.some((w) => w.harnessId === c.harnessId));
      if (!harness) return;
      // A personal subscription's chat takes a new turn only from its subscriber, never from a runner connecting.
      const [chat] = await app.db
        .select({ placement: stepRuns.placement })
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
      if (chat?.placement?.kind === "personal") return;
      const [now, before] = await Promise.all([setupReadiness(online, workspaceId, runId), setupReadiness(offline, workspaceId, runId)]);
      if (runnerSteps(now) >= runnerSteps(before)) return;
      // Its name read in the run's scope; deleted meanwhile, there is nothing to announce. Its person is the harness's owner, as the join matched them.
      const named = await app.db.select({ name: harnesses.name }).from(harnesses).where(eq(harnesses.id, harness.harnessId));
      for (const { name } of named)
        await app.engine
          .wakeChat(runId, { kind: "event", event: "runner-connected", harnessId: harness.harnessId, name }, ownerId!)
          .catch((error: unknown) => logError("setup wake failed", error, { ref: runId }));
    });
  }
}
