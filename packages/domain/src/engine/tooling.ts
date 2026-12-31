import { usableBy } from "../tools/access.ts";
import { createHash } from "node:crypto";
import { GIT_RELAY_PROTOCOL, JOB_SERVER_NAME, JOB_TOOLS_SERVER, type PluginServer } from "@dispand/runner-protocol";
import { isServed, PUBLISH_BRANCH, servedActions } from "../git/actions.ts";
import { runnerTarget } from "../plugins/runner-servers.ts";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { RememberedPermissions } from "../agents/remember.ts";
import { judge, type LimitsNow } from "../agents/limits.ts";
import { savedPermissions, toolPermissionTarget } from "../agents/tool-ask.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import { closedSkills, unheldSkills } from "../skills/access.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agentNativePlugins,
  agents,
  organizationMembers,
  plugins,
  runners,
  runs,
  skillPackages,
  stepRuns,
  tools,
  workflowVersions,
  workspaces,
  type AgentSnapshot,
} from "../db/schema.ts";
import { type NoSignIn, type SignIn, signInFor } from "../tools/sign-in-for.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import { markSteered, toolsAskAlways, UNSTEERED_SESSION } from "./steering.ts";
import { ACTIVE_STEP } from "./step-status.ts";

// What a session's agent gives it: its skill packages and its tools. For a Job, what its
// snapshot holds and the agent still has, plus installed packages the person explicitly
// invoked in that conversation; for a workflow run, the agent's as they are.

type ToolRow = typeof tools.$inferSelect;

export type Tooling = {
  invokedSkills?: string[];
  skills: { packageId: string; name: string }[];
  /**
   * Tools that run on a runner: `tool` is the name of the runner's own MCP server, or for a
   * plugin's stdio server (`plugin`) the tool's id. `unasked` names the actions allowed by
   * current agent permissions or remembered for this run.
   */
  runnerTools: {
    id: string;
    name: string;
    tool: string;
    plugin?: PluginServer;
    runnerId: string;
    actions: ToolRow["actions"];
    unasked: string[];
    denied: string[];
    runUnasked?: string[];
  }[];
  /**
   * Tools reached by URL: called on the server only, where their sealed headers stay. `unasked`
   * names the actions allowed by current agent permissions or remembered for this run; `limits`, by action, what a person let
   * run or refused by a call's arguments (`agents/limits.ts`): decided at each call, on what it sends (`judgeCall`).
   */
  httpTools: (ToolRow & {
    unasked: string[];
    chosen: boolean;
    limits: Map<string, LimitsNow>;
    /** The sign-in its calls use for this run, or why none (`signInFor`), read with it. */
    signIn: SignIn | NoSignIn;
  })[];
  /**
   * The native plugins granted to its agent, each by its native revision's digest (only ones a
   * revision is kept for), read now: none in a restricted session.
   */
  nativePlugins: { pluginId: string; digest: string; managedServers: string[] }[];
  /** The agent they come from, when there is one. */
  agentId?: string;
  /** Whose work the session's calls are (`tools/sign-in-for.ts`): its run's, by that agent. */
  work?: { runId: string; agentId: string };
  /** The Job the session is a session of; none for a workflow run's. */
  jobId?: string;
  /** The Job's person, who its Audit rows are recorded for: none for an agent's unattended Job. */
  jobOwnerId?: string | null;
  /** Whose folder the Job's files are stored in: its person, or its agent's creator when it has none. */
  filesOwnerId?: string;
};

/** What a runner accepts as a skill's name (the protocol's rule): others are left out, or it would refuse the start. */
const SKILL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * What `agentId` gives a session of `run`. A steered Job's (`steeredAt`) asks before every action of
 * every tool, whatever its saved permission or what the Job remembered, and offers no "always"
 * (`engine/steering.ts`), unless only consults steered it and its agent keeps its own settings then
 * (`toolsAskAlways`): read at each call, as every tool list is.
 */
export async function toolingOf(
  db: Db,
  run: {
    id: string;
    workspaceId: string;
    snapshot: AgentSnapshot | null;
    remembered?: RememberedPermissions;
    steeredAt?: Date | null;
    steeredByConsult?: boolean;
  },
  agentId: string,
): Promise<Tooling> {
  if (await toolsAskAlways(db, run, agentId)) return asksAlways(await permittedTooling(db, run, agentId));
  // Steered by consults alone, its agent keeping its own settings: those saved on the agent, never an Allow the Job remembered
  // (a Deny it remembered still holds).
  const kept = run.steeredAt && run.remembered ? { ...run, remembered: { ...run.remembered, allow: [] } } : run;
  const tooling = await permittedTooling(db, kept, agentId);
  // Community content reaches only a steered Job, whatever way it came to the session: checked here, at each read.
  const community = await communityIn(db, tooling);
  if (!community.size) return tooling;
  return {
    ...tooling,
    skills: tooling.skills.filter((s) => !community.has(s.packageId)),
    nativePlugins: tooling.nativePlugins.filter((p) => !community.has(p.pluginId)),
  };
}

/** The ids of the community skill packages and native plugins `tooling` holds (`plugins/community.ts`). */
async function communityIn(db: Db | Tx, tooling: Pick<Tooling, "skills" | "nativePlugins">): Promise<Set<string>> {
  const packageIds = tooling.skills.map((s) => s.packageId);
  const pluginIds = tooling.nativePlugins.map((p) => p.pluginId);
  const rows = [
    ...(packageIds.length
      ? await db
          .select({ id: skillPackages.id })
          .from(skillPackages)
          .where(and(inArray(skillPackages.id, packageIds), eq(skillPackages.community, true)))
      : []),
    ...(pluginIds.length
      ? await db
          .select({ id: plugins.id })
          .from(plugins)
          .where(and(inArray(plugins.id, pluginIds), eq(plugins.community, true)))
      : []),
  ];
  return new Set(rows.map((r) => r.id));
}

/**
 * The skill packages and native plugin revisions `agentId` gives a session of `run`, read now: what its snapshot holds
 * and the agent still has, plus what its person invoked there; the native plugins it is granted, with a kept revision,
 * none in a restricted Job. None for an agent outside the run's workspace. `now`: the agent's skills and tools.
 */
async function holdings(db: Db, run: { id: string; workspaceId: string; snapshot: AgentSnapshot | null }, agentId: string) {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, run.workspaceId)));
  if (!agent) return undefined;
  const now = await skillsAndTools(db, agentId, run.snapshot?.invokedSkills);
  const snapshot = run.snapshot;
  const listed = now.skills.filter((s) => SKILL_NAME.test(s.name) && (!snapshot || snapshot.skills.some((k) => k.packageId === s.packageId)));
  // A skill made private since is its owner's alone: it leaves the session of anyone else at its next read, and of its owner's
  // too where the run holds no limit of it, as others may read the run (`unheldSkills`).
  const [person] = await db.select({ ownerId: runs.ownerId, conversationId: runs.conversationId }).from(runs).where(eq(runs.id, run.id));
  const ids = listed.map((s) => s.packageId);
  const closed = new Set([
    ...(await closedSkills(db, person?.ownerId ?? null, ids)),
    ...(await unheldSkills(db, { id: run.id, conversationId: person?.conversationId ?? null }, ids)),
  ]);
  const skills = listed.filter((s) => !closed.has(s.packageId));
  // A restricted Job (`only`) keeps nothing but its own server: no plugin runs in it.
  const nativePlugins = snapshot?.only
    ? []
    : await db
        .select({ pluginId: plugins.id, digest: sql<string>`${plugins.nativeDigest}` })
        .from(agentNativePlugins)
        .innerJoin(plugins, and(eq(plugins.id, agentNativePlugins.pluginId), eq(plugins.workspaceId, run.workspaceId), isNotNull(plugins.nativeDigest)))
        .where(eq(agentNativePlugins.agentId, agentId))
        .orderBy(asc(plugins.id))
        .limit(MAX_SESSION_NATIVE_PLUGINS);
  return { now, skills, nativePlugins };
}

/**
 * Whether the runner of `runId`'s latest session relays its Git (`GIT_RELAY_PROTOCOL`): only a sandboxed worker's goes through
 * it; a bare install's git uses the machine's own access. No for a cloud session.
 */
async function relaysGit(db: Db, runId: string): Promise<boolean> {
  const [step] = await db
    .select({ protocol: runners.protocolVersion, clis: runners.clis })
    .from(stepRuns)
    .innerJoin(runners, eq(runners.id, stepRuns.runnerId))
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    .orderBy(desc(stepRuns.startedAt))
    .limit(1);
  return !!step && (step.protocol ?? 0) >= GIT_RELAY_PROTOCOL && step.clis.sandboxed === true;
}

async function permittedTooling(
  db: Db,
  run: { id: string; workspaceId: string; snapshot: AgentSnapshot | null; remembered?: RememberedPermissions },
  agentId: string,
): Promise<Tooling> {
  const held = await holdings(db, run, agentId);
  if (!held) return { skills: [], runnerTools: [], httpTools: [], nativePlugins: [] };
  const { now, skills, nativePlugins } = held;
  const snapshot = run.snapshot;
  const toolIds = now.tools.map((t) => t.toolId).filter((id) => !snapshot || snapshot.tools.some((t) => t.toolId === id));
  const rows = toolIds.length
    ? await db
        .select()
        .from(tools)
        // An account its person can't use isn't offered, nor named to the session: a call of one is refused anyway (`usableFor`).
        .where(and(inArray(tools.id, toolIds), eq(tools.workspaceId, run.workspaceId), await usableBy(db, { runId: run.id, agentId })))
    : [];
  // Two tools of one name (two plugins', say) by id: the session's slice and its tool names stay the same between reads.
  rows.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const saved = await savedPermissions(db, { workspaceId: run.workspaceId, agentId, toolRows: rows, revision: snapshot?.revision });
  // What Dispand serves on a tool (`git/actions.ts`) needs the Job's runner to relay it: none on an older or bare runner, or a cloud session.
  const relays = !rows.some((t) => servedActions(t.catalogId).length) || (await relaysGit(db, run.id));
  const signIns = new Map<string, SignIn | NoSignIn>();
  for (const tool of rows) signIns.set(tool.id, await signInFor(db, tool, { runId: run.id, agentId }));
  const permitted = rows.map((tool) => {
    const signIn = signIns.get(tool.id)!;
    const mine = "refused" in signIn ? undefined : signIn.mine?.id;
    // A person's private account they haven't allowed the agent to use, or haven't connected yet (a CLI session gets its list once, and may
    // still be there when they do): asked as a steered Job's (`asksAlways`), for this tool alone.
    const asks = "refused" in signIn ? signIn.kind === "missing" : signIn.asks === true;
    // A trigger's Job waits for nobody to allow it: the call goes, and is told that the account's person is asked apart (`tools/ask-later.ts`),
    // or why it uses none.
    const unanswered = (asks || "refused" in signIn) && signIn.later === true;
    const target = toolPermissionTarget(tool);
    const own = saved.get(tool.id)!;
    const matches = (s: RememberedPermissions["allow"][number]): s is Extract<RememberedPermissions["allow"][number], { kind: "tool" }> =>
      s.kind === "tool" && s.agentId === agentId && s.toolId === tool.id && s.target === target && s.signIn === mine;
    const allowed = (run.remembered?.allow ?? [])
      .filter(matches)
      .map((s) => s.action)
      .filter((name) => tool.actions.some((a) => a.name === name));
    const refused = (run.remembered?.deny ?? []).filter(matches).map((s) => s.action);
    const denied = [...new Set([...tool.disabled, ...own.denied, ...refused])];
    const unoffered = relays ? [] : servedActions(tool.catalogId).map((a) => a.name);
    const runUnasked = allowed.filter((name) => !denied.includes(name));
    const limits = asks ? neverOnly(own.limits) : own.limits;
    return {
      ...tool,
      actions: tool.actions.filter((a) => !denied.includes(a.name) && !unoffered.includes(a.name)),
      unasked: unanswered
        ? tool.actions.map((a) => a.name).filter((name) => !denied.includes(name))
        : asks
          ? []
          : [...new Set([...own.unasked, ...runUnasked])].filter((name) => !denied.includes(name)),
      denied,
      runUnasked,
      chosen: own.chosen && !asks,
      limits,
      signIn,
    };
  });
  const runnerTools: Tooling["runnerTools"] = [];
  for (const t of permitted) {
    if (t.kind !== "runner" || !t.runnerId) continue;
    // A plugin's stdio server goes as its `plugin` reference, while its plugin still offers it.
    const target = await runnerTarget(db, t);
    if (typeof target === "object" && "error" in target) continue;
    const reached = typeof target === "string" ? { tool: target } : { tool: t.id, plugin: target };
    runnerTools.push({
      id: t.id,
      name: t.name,
      ...reached,
      runnerId: t.runnerId,
      actions: t.actions,
      unasked: t.unasked,
      denied: t.denied,
      ...(t.runUnasked.length ? { runUnasked: t.runUnasked } : {}),
    });
  }
  // Each plugin's servers Dispand manages as tools (its registered ones), read now: the runner
  // leaves them out of the plugin as the CLI loads it, so only the relayed copy ever runs.
  const managed = nativePlugins.length
    ? await db
        .selectDistinct({ pluginId: tools.pluginId, server: tools.pluginComponent })
        .from(tools)
        .where(
          and(
            inArray(
              tools.pluginId,
              nativePlugins.map((p) => p.pluginId),
            ),
            eq(tools.workspaceId, run.workspaceId),
            isNotNull(tools.pluginComponent),
          ),
        )
    : [];
  return {
    ...(snapshot?.invokedSkills && { invokedSkills: snapshot.invokedSkills }),
    skills,
    runnerTools,
    httpTools: permitted.filter((t) => t.kind === "http"),
    nativePlugins: nativePlugins.map((p) => ({
      pluginId: p.pluginId,
      digest: p.digest,
      managedServers: managed
        .filter((m) => m.pluginId === p.pluginId)
        .map((m) => m.server!)
        .sort(),
    })),
    agentId,
  };
}

const RESERVED = new Set(["dispand", JOB_SERVER_NAME, JOB_TOOLS_SERVER]);

/**
 * A session server name for a tool, added to `taken`: lowercase words joined by single `_`
 * (what the protocol accepts: a CLI names tools `mcp__<server>__<tool>`), at most 64
 * characters, never a reserved name or one already taken (`_2`, `_3`… then).
 */
export function serverName(toolName: string, taken: Set<string>): string {
  const base =
    toolName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 64)
      .replace(/_$/, "") || "tool";
  let name = base;
  for (let i = 2; RESERVED.has(name) || taken.has(name); i++) {
    const suffix = `_${i}`;
    name = `${base.slice(0, 64 - suffix.length).replace(/_$/, "")}${suffix}`;
  }
  taken.add(name);
  return name;
}

/**
 * The runner tools a CLI session on `runnerId` gets, each under its session server name: its
 * CLI names their actions `mcp__<server>__<action>`. The one rule for the start and for telling
 * which tool a question is about.
 */
/** A session binding survives renames and removals; retargeting creates a different binding. */
export function runnerServerName(tool: { id: string; runnerId: string; tool: string }): string {
  return `tool_${createHash("sha256")
    .update(JSON.stringify([tool.id, tool.runnerId, tool.tool]))
    .digest("hex")
    .slice(0, 24)}`;
}

/** The most skill packages and runner tools a CLI session gets: the ones past these, in name order, are left out. */
export const MAX_SESSION_SKILLS = 50;
export const MAX_SESSION_RUNNER_TOOLS = 20;
/** The most native plugins an agent may be granted, and a session mounts. */
export const MAX_SESSION_NATIVE_PLUGINS = 20;

/**
 * What a CLI session of an agent with these skills and runner tools (each in name order, as
 * sessions get them) leaves out: per kind, the limit and the names past it.
 */
export function leftOut(skills: { name: string }[], runnerTools: { name: string }[]) {
  return {
    skills: {
      max: MAX_SESSION_SKILLS,
      names: skills
        .filter((s) => SKILL_NAME.test(s.name))
        .slice(MAX_SESSION_SKILLS)
        .map((s) => s.name),
    },
    runnerTools: { max: MAX_SESSION_RUNNER_TOOLS, names: runnerTools.slice(MAX_SESSION_RUNNER_TOOLS).map((t) => t.name) },
  };
}

export function runnerServers(tooling: Pick<Tooling, "runnerTools">, runnerId: string): (Tooling["runnerTools"][number] & { server: string })[] {
  return tooling.runnerTools
    .filter((t) => t.runnerId === runnerId)
    .slice(0, MAX_SESSION_RUNNER_TOOLS)
    .map((t) => ({ ...t, server: runnerServerName(t) }));
}

const NONE: Tooling = { skills: [], runnerTools: [], httpTools: [], nativePlugins: [] };

/**
 * The agent a run's step `nodeId` works as: the Job's, else the one the workflow run's node names
 * (from the version the run started on); none for a node with no agent, or a Job of a deleted one.
 */
export async function stepAgentId(
  db: Db | Tx,
  run: { source: string; agentId: string | null; def: WorkflowDef | null; workflowId: string | null; version: number },
  nodeId: string,
): Promise<string | undefined> {
  if (run.agentId || run.source === "agent") return run.agentId ?? undefined;
  const def =
    run.def ??
    (run.workflowId
      ? (
          await db
            .select({ def: workflowVersions.def })
            .from(workflowVersions)
            .where(and(eq(workflowVersions.workflowId, run.workflowId), eq(workflowVersions.version, run.version)))
        )[0]?.def
      : undefined);
  return def ? nodesOf(def).find((n) => n.id === nodeId)?.agentId || undefined : undefined;
}

/** The session's run and the agent its step works for; none for a session nobody started or a Job of a deleted agent. */
async function sessionAgent(db: Db, sessionId: string) {
  const [found] = await db
    .select({ nodeId: stepRuns.nodeId, run: runs })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.sessionId, sessionId));
  if (!found || (found.run.source === "agent" && !found.run.agentId)) return undefined;
  const agentId = await stepAgentId(db, found.run, found.nodeId);
  return agentId ? { run: found.run, agentId } : undefined;
}

/**
 * The skill packages and native plugin revisions the session `sessionId` holds: what its start mounts, read as
 * `sessionTooling` reads it, community ones included (the fetch tells an unsteered session to start again steered).
 * What a runner may fetch for it (`skills/runner-access.ts`, `plugins/native-for-runner.ts`).
 */
type Holds = { skills: Tooling["skills"]; nativePlugins: { pluginId: string; digest: string }[] };

export async function sessionHolds(db: Db, sessionId: string): Promise<Holds> {
  const found = await sessionAgent(db, sessionId);
  if (!found) return { skills: [], nativePlugins: [] };
  const held = await holdings(db, found.run, found.agentId);
  return held ? { skills: held.skills.slice(0, MAX_SESSION_SKILLS), nativePlugins: held.nativePlugins } : { skills: [], nativePlugins: [] };
}

/**
 * A live session on `runnerId` (only `sessionId`, when given) that holds what `held` looks for (`sessionHolds`), and
 * whether it was started unsteered; none when no such session runs there now. Read at each fetch: a session that ended,
 * or whose agent no longer has it, authorizes nothing.
 */
export async function liveSessionHolding(
  db: Db,
  runnerId: string,
  held: (holds: Holds) => boolean,
  sessionId?: string,
): Promise<{ unsteered: boolean } | undefined> {
  const live = await db
    .select({ sessionId: stepRuns.sessionId, unsteered: UNSTEERED_SESSION })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .innerJoin(runners, and(eq(runners.id, stepRuns.runnerId), eq(runners.workspaceId, runs.workspaceId)))
    .where(
      and(
        eq(stepRuns.runnerId, runnerId),
        inArray(stepRuns.status, ACTIVE_STEP),
        sessionId !== undefined ? eq(stepRuns.sessionId, sessionId) : isNotNull(stepRuns.sessionId),
      ),
    );
  for (const session of live) if (held(await sessionHolds(db, session.sessionId!))) return { unsteered: session.unsteered };
  return undefined;
}

/**
 * What the session `sessionId` gets from its agent: the Job's agent, or the agent of the
 * workflow run's node (from the version the run started on). Nothing for a session nobody
 * started.
 */
export async function sessionTooling(db: Db, sessionId: string): Promise<Tooling> {
  const found = await sessionAgent(db, sessionId);
  if (!found) return NONE;
  const { run, agentId } = found;
  const tooling = { ...(await toolingOf(db, run, agentId)), work: { runId: run.id, agentId } };
  if (run.source !== "agent") return tooling;
  // Files are stored under a person: the run's, else the agent's creator, else (once the creator
  // is deleted) the organization's owner at write time.
  const filesOwnerId =
    run.ownerId ??
    (await db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, agentId)))[0]?.ownerId ??
    (
      await db
        .select({ userId: organizationMembers.userId })
        .from(organizationMembers)
        .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId))
        .where(and(eq(workspaces.id, run.workspaceId), eq(organizationMembers.role, "owner")))
    )[0]?.userId;
  return { ...tooling, jobId: run.id, jobOwnerId: run.ownerId, ...(filesOwnerId ? { filesOwnerId } : {}) };
}

/**
 * Marks the run steered when the session of its step `nodeId` (or, with none, the run itself) gets community content (`plugins/community.ts`): its agent's
 * skills as the session reads them, its person's `/` picks included, and the native plugins it is granted. Called before every start (`SessionStarts.launchHere`);
 * whether it gets one.
 */
export async function steerByCommunity(db: Db, runId: string, nodeId?: string): Promise<boolean> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  // A run without steps (a connector conversation) is its own agent's.
  const agentId = run && (nodeId === undefined ? run.agentId : await stepAgentId(db, run, nodeId));
  if (!run || !agentId) return false;
  const { skills } = await permittedTooling(db, run, agentId);
  const skill = (await communityIn(db, { skills, nativePlugins: [] })).size > 0;
  // By the grant, with or without a revision to mount: what its screen says holds for both. A restricted Job gets no plugin.
  const [plugin] =
    skill || run.snapshot?.only
      ? []
      : await db
          .select({ id: plugins.id })
          .from(agentNativePlugins)
          .innerJoin(plugins, and(eq(plugins.id, agentNativePlugins.pluginId), eq(plugins.workspaceId, run.workspaceId), eq(plugins.community, true)))
          .where(eq(agentNativePlugins.agentId, agentId))
          .limit(1);
  if (!skill && !plugin) return false;
  await db.transaction((tx) => markSteered(tx, runId, skill ? "community-skill" : "community-plugin"));
  return true;
}

/** What becomes of a call of `action` of an agent's HTTP tool with exactly these arguments: as the tool was read with it. */
export function judgeCall(tool: Pick<Tooling["httpTools"][number], "actions" | "unasked" | "limits" | "catalogId">, action: string, args: unknown) {
  const one = (args: unknown) =>
    judge(tool.limits.get(action), tool.unasked.includes(action), tool.actions.find((a) => a.name === action)?.inputSchema ?? {}, args);
  // A stack of Dispand's publish_branch is judged as each of its branches published alone: one refused refuses it, it runs unasked only if each would.
  const stack =
    isServed(tool.catalogId, action) && action === PUBLISH_BRANCH && typeof args === "object" && args !== null && "stack" in args && Array.isArray(args.stack)
      ? args.stack
      : null;
  if (!stack?.length) return one(args);
  const { repository } = args as { repository?: unknown };
  const verdicts = stack.map((layer: unknown) => one(typeof layer === "object" && layer !== null ? { repository, ...layer } : layer));
  return verdicts.find((v) => v.do === "refuse") ?? verdicts.find((v) => v.do === "ask") ?? verdicts[0]!;
}

/** Whether a call of the tool only tells the Job to go on without it (`permittedTooling`): it asks nobody, not even where a limit can't judge it. */
export const goesOn = ({ signIn }: Pick<Tooling["httpTools"][number], "signIn">): boolean =>
  signIn.later === true && ("refused" in signIn || signIn.asks === true);

/** `limits` with only what they refuse: no call runs unasked within them. */
const neverOnly = (limits: Map<string, LimitsNow>) => new Map([...limits].map(([action, l]) => [action, { ...l, runWhen: [] }]));

/** `tooling` with every action asking first: nothing unasked, not even within a limit, nothing remembered, no "always" offered. What limits refuse stays refused. */
function asksAlways(tooling: Tooling): Tooling {
  return {
    ...tooling,
    // But one whose call only tells the Job to go on without it (`permittedTooling`).
    httpTools: tooling.httpTools.map((t) => (goesOn(t) ? t : { ...t, unasked: [], chosen: false, limits: neverOnly(t.limits) })),
    runnerTools: tooling.runnerTools.map((t) => ({ ...t, unasked: [], runUnasked: [] })),
  };
}
