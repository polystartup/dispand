import { ORPCError } from "@orpc/server";
import { createHash } from "node:crypto";
import { and, count, eq, exists, inArray, isNotNull, isNull, max, or, type SQL, sql } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import type { Db } from "../db/client.ts";
import { agentNativePlugins, agents, audit, chatQueue, harnesses, messages, runners, runs, stepRuns } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import { OPEN_STEP } from "./step-lifecycle.ts";
import { toolingOf } from "./tooling.ts";
import { continuationNode, type RunRow } from "./views.ts";

/** Where a conversation goes next, when that isn't where it went last. `later`: its session there is still open, and takes the next messages. */
export type Moved = { agent: string } & ({ to: "runner"; runner: string; later: boolean } | { to: "address" });

/**
 * Whether the conversation goes, whole, elsewhere than its last message went: to another runner, or to
 * another model address. Read from the harness it goes on with as it is now, never stored with the
 * conversation, so it goes once a message went there. Null when nothing moved, when its person picked
 * another harness themselves, or when the chat is over.
 */
export async function movedOf(db: Db, run: RunRow, def: WorkflowDef | null): Promise<Moved | null> {
  if (run.contentRemovedAt) return null;
  const [step] = await db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), isNotNull(stepRuns.sessionId), sql`(${stepRuns.start}->>'interactive')::boolean`))
    .limit(1);
  if (!step?.harness) return null;
  const was = step.harness;
  const open = OPEN_STEP.includes(step.status);
  if (!open && !continuationNode(run, def)) return null;
  const picked = step.chatSelection?.pending ? step.chatSelection : undefined;
  if (picked && picked.harnessId !== was.id) return null;
  const agentId = run.agentId ?? (def && nodesOf(def).find((n) => n.id === step.nodeId)?.agentId);
  const [agent] = agentId ? await db.select({ name: agents.name, harnessId: agents.harnessId }).from(agents).where(eq(agents.id, agentId)) : [];
  if (!agent) return null;
  // An open session keeps its harness. Its next one takes it as `sessionHarness` does: a workflow's chat, its agent's of the moment.
  const nextId = open ? was.id : (step.chatSelection?.harnessId ?? run.snapshot?.harnessId ?? agent.harnessId);
  const [next] = await db
    .select({ type: harnesses.type, kind: harnesses.kind, runnerId: harnesses.runnerId, addressChangedAt: harnesses.addressChangedAt, runner: runners.name })
    .from(harnesses)
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(harnesses.id, nextId));
  if (!next) return null;
  if (next.type === "cloud") {
    // Its address is read at each model call. What its person sent last went where it was then; before they wrote, the agent's own words did.
    const [last] = await db
      .select({
        at: sql<Date | null>`coalesce(max(${messages.createdAt}) filter (where ${messages.role} = 'user' and ${messages.ownerId} is not null), max(${messages.createdAt}))`.mapWith(
          messages.createdAt,
        ),
      })
      .from(messages)
      .where(eq(messages.stepRunId, step.id));
    if (!last?.at) return null;
    return nextId !== was.id || (next.addressChangedAt && next.addressChangedAt > last.at) ? { agent: agent.name, to: "address" } : null;
  }
  // A CLI session goes on where it runs until it ends, or its person changes its settings (`movedRunner`).
  const later = open && !picked;
  // One on its person's own subscription never follows by itself (`movedRunner`).
  if (later && step.placement?.kind === "personal") return null;
  if (next.runner !== null && next.runnerId !== step.runnerId) return { agent: agent.name, to: "runner", runner: next.runner, later };
  return !later && next.kind !== was.kind ? { agent: agent.name, to: "address" } : null;
}

/**
 * That someone else changed the agent since its person last wrote. `where` they write: in a `new`
 * conversation, or one they haven't written in yet, all of the agent reaches them, with what they told it before; in an
 * `open` one, only what it reads as it goes on; in a `workflow`'s chat, all of the agent again at each
 * session. `mark` stands for the changes it covers: it is another one once there is another change.
 */
export type AgentChange = { agent: { id: string; name: string }; where: "new" | "open" | "workflow"; mark: string };

/** The Audit's rows that say what reaches a conversation. */
const CHANGES = [
  "agent.updated",
  "harness.updated",
  "skill.updated",
  "tool.updated",
  "plugin.nativeGranted",
  "plugin.nativeApproved",
] as const satisfies readonly AuditAction[];

/** The rows of `action` about one of `ids` that say one of these kinds of settings changed. */
const about = (action: (typeof CHANGES)[number], ids: string[], ...kinds: (keyof AuditDetails)[]) =>
  and(eq(audit.action, action), inArray(audit.resourceId, ids), or(...kinds.map((kind) => isNotNull(sql`${audit.details} ->> ${kind}::text`))));

/** When the person last wrote in the runs `where` names; null when they never did. A queued message was written when it was queued. */
function wroteAt(db: Db, personId: string, where: SQL | undefined) {
  const sent = db
    .select({ at: sql`max(coalesce(${chatQueue.createdAt}, ${messages.createdAt}))` })
    .from(messages)
    .innerJoin(runs, eq(runs.id, messages.runId))
    .leftJoin(chatQueue, eq(chatQueue.id, messages.id))
    .where(and(eq(messages.role, "user"), eq(messages.ownerId, personId), where));
  const queued = db
    .select({ at: max(chatQueue.createdAt) })
    .from(chatQueue)
    .innerJoin(runs, eq(runs.id, chatQueue.runId))
    .where(and(eq(chatQueue.ownerId, personId), inArray(chatQueue.state, ["pending", "steering"]), where));
  return sql<Date | null>`greatest(${sent}, ${queued})`;
}

/**
 * The mark of what others changed since the person last wrote, of the Audit's rows `covers` picks; null when nothing was.
 * A hash, as the person is told nothing else of the Audit. Of how many rows there are, so one committed late changes it too.
 */
async function markOf(
  db: Db,
  { workspaceId, personId, wrote }: { workspaceId: string; personId: string; wrote: SQL | undefined },
  covers: () => Promise<SQL | undefined>,
): Promise<string | null> {
  const since = and(
    eq(audit.workspaceId, workspaceId),
    inArray(audit.action, CHANGES),
    sql`${audit.at} > ${wroteAt(db, personId, wrote)}`,
    sql`${audit.ownerId} is distinct from ${personId}`,
  );
  // Most often nothing was changed at all: what the conversation has is read only when something was.
  const [any] = await db.select({ id: audit.id }).from(audit).where(since).limit(1);
  if (!any) return null;
  const [found] = await db
    .select({ rows: count(), last: max(audit.id) })
    .from(audit)
    .where(and(since, await covers()));
  return found?.rows ? createHash("sha256").update(`${found.rows} ${found.last}`).digest("hex") : null;
}

/** Whether the harness a conversation goes to, one of the workspace's, is as `is` says. */
const onHarness = (db: Db, harnessId: string, is: SQL) =>
  exists(
    db
      .select({ id: harnesses.id })
      .from(harnesses)
      .where(and(eq(harnesses.id, harnessId), eq(harnesses.workspaceId, audit.workspaceId), is)),
  );

/** A saved command rule is one CLI's: it says nothing on another harness. */
function permissionsHere(db: Db, harnessId: string) {
  const cli = sql`${audit.details} ->> 'harnessKind'`;
  return or(isNull(cli), onHarness(db, harnessId, eq(harnesses.kind, cli)));
}

const pluginRows = (agentId: string, pluginIds: string[]) =>
  or(about("plugin.nativeGranted", [agentId], "access"), about("plugin.nativeApproved", pluginIds, "content"));

/** All of an agent, as a session that starts now gets it on this harness. A plugin granted counts on a cloud model too: a community one makes its tools ask first. */
async function wholeAgent(db: Db, agentId: string, harnessId: string) {
  const { skills, tools } = await skillsAndTools(db, agentId);
  const plugins = await db.select({ id: agentNativePlugins.pluginId }).from(agentNativePlugins).where(eq(agentNativePlugins.agentId, agentId));
  return or(
    and(about("agent.updated", [agentId], "instructions", "access", "permissions"), permissionsHere(db, harnessId)),
    about("harness.updated", [harnessId], "instructions"),
    about(
      "skill.updated",
      skills.map((s) => s.packageId),
      "content",
      "access",
    ),
    about(
      "tool.updated",
      tools.map((t) => t.toolId),
      "address",
      "permissions",
    ),
    pluginRows(
      agentId,
      plugins.map((p) => p.id),
    ),
  );
}

/**
 * What reaches a Job's conversation already begun: it keeps its instructions and gains nothing (its snapshot), but
 * reads its skills, its tools' addresses and permissions, and its harness's own instructions as they are. A
 * native plugin only on a runner, which loads it.
 */
async function openSession(db: Db, run: RunRow, agentId: string, harnessId: string) {
  const { skills, httpTools, runnerTools, nativePlugins } = await toolingOf(db, run, agentId);
  const tools = [...httpTools, ...runnerTools].map((t) => t.id);
  const tool = sql`${audit.details} ->> 'toolId'`;
  return or(
    and(about("agent.updated", [agentId], "permissions"), permissionsHere(db, harnessId), or(isNull(tool), inArray(tool, tools))),
    about("harness.updated", [harnessId], "instructions"),
    about(
      "skill.updated",
      skills.map((s) => s.packageId),
      "content",
    ),
    about("tool.updated", tools, "address", "permissions"),
    and(
      pluginRows(
        agentId,
        nativePlugins.map((p) => p.pluginId),
      ),
      onHarness(db, harnessId, eq(harnesses.type, "cli")),
    ),
  );
}

/** Whether someone else changed the agent since the person last wrote to it, in any of their conversations with it: for one they are about to start. */
export async function changedForNew(
  db: Db,
  agent: { id: string; name: string; workspaceId: string; harnessId: string },
  personId: string,
  harnessId = agent.harnessId,
): Promise<AgentChange | null> {
  const wrote = and(
    eq(runs.ownerId, personId),
    eq(runs.workspaceId, agent.workspaceId),
    eq(runs.agentId, agent.id),
    // A conversation's own run, not one it consulted.
    eq(runs.conversationId, runs.id),
  );
  const mark = await markOf(db, { workspaceId: agent.workspaceId, personId, wrote }, () => wholeAgent(db, agent.id, harnessId));
  return mark ? { agent: { id: agent.id, name: agent.name }, where: "new", mark } : null;
}

/** Whether someone else changed the agent of the conversation, as far as that reaches it, since its person last wrote in it. Null once it is over. */
export async function changedIn(db: Db, run: RunRow, def: WorkflowDef | null): Promise<AgentChange | null> {
  const personId = run.ownerId;
  if (!personId || run.contentRemovedAt || def?.trigger.field.type !== "chat") return null;
  const nodeId = def.trigger.field.id;
  const [step] = await db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), eq(stepRuns.nodeId, nodeId)));
  const open = !!step && OPEN_STEP.includes(step.status);
  if (!open && !continuationNode(run, def)) return null;
  const job = run.source === "agent";
  const agentId = job ? run.agentId : nodesOf(def).find((n) => n.id === nodeId)?.agentId;
  const [agent] = agentId
    ? await db
        .select({ id: agents.id, name: agents.name, workspaceId: agents.workspaceId, harnessId: agents.harnessId })
        .from(agents)
        .where(eq(agents.id, agentId))
    : [];
  if (!agent) return null;
  // The one its next message goes to: its person's choice, its session's while that is open, else as `sessionHarness` takes it.
  const harnessId = step?.chatSelection?.harnessId ?? (open ? step.harness?.id : undefined) ?? run.snapshot?.harnessId ?? agent.harnessId;
  const here = eq(runs.id, run.id);
  const [wrote] = await db.select({ at: wroteAt(db, personId, here) }).from(sql`(select 1) as one`);
  // A workflow's chat reads no other conversation of its person: before their first message, there is nothing to reach.
  if (!wrote?.at) return job ? changedForNew(db, agent, personId, harnessId) : null;
  const mark = await markOf(db, { workspaceId: run.workspaceId, personId, wrote: here }, () =>
    job ? openSession(db, run, agent.id, harnessId) : wholeAgent(db, agent.id, harnessId),
  );
  return mark ? { agent: { id: agent.id, name: agent.name }, where: job ? "open" : "workflow", mark } : null;
}

/**
 * Holds a message back, before anything is written, when the agent was changed and the page it comes from hadn't shown
 * it: `seen` is the mark it had, null for none. Sent again by a page that shows the change, it goes.
 */
export function holdUnseen(change: AgentChange | null, seen: string | null): void {
  if (change && change.mark !== seen) throw new ORPCError("CONFLICT", message("agent.changedUnseen"));
}
