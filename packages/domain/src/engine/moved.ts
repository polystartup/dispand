import { ORPCError } from "@orpc/server";
import { createHash } from "node:crypto";
import { and, count, eq, exists, inArray, isNotNull, isNull, max, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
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
 * That someone else changed the agent. `reaches`: in a `new` conversation, or one its person hasn't written in yet, all of the
 * agent reaches them, with what they told it before, so it says what changed since the last one they started; in one already
 * written in, what changed since their last message there: only the `tools` and skills it reads as it goes on, or its
 * `instructions` too (a workflow's chat, which takes all of the agent again at each session, or a harness's own).
 * `mark` stands for the changes it covers: it is another one once there is another change.
 */
export type AgentChange = { agent: { id: string; name: string }; reaches: "new" | "tools" | "instructions"; mark: string };

/** The Audit's rows that say what reaches a conversation. */
const CHANGES = [
  "agent.updated",
  "harness.updated",
  "skill.updated",
  "tool.updated",
  "tool.signedIn",
  "plugin.nativeGranted",
  "plugin.nativeApproved",
] as const satisfies readonly AuditAction[];

/** The rows of `action` about one of `ids` that say one of these kinds of settings changed; all of them when no kind is named. */
const about = (action: (typeof CHANGES)[number], ids: string[] | SQLWrapper, ...kinds: (keyof AuditDetails)[]) =>
  and(eq(audit.action, action), inArray(audit.resourceId, ids), or(...kinds.map((kind) => isNotNull(sql`${audit.details} ->> ${kind}::text`))));

const sentBy = (personId: string) => and(eq(messages.role, "user"), eq(messages.ownerId, personId));
const queuedBy = (personId: string) => and(eq(chatQueue.ownerId, personId), inArray(chatQueue.state, ["pending", "steering"]));

/** When the person last wrote in the run; null when they never did. A queued message was written when it was queued. */
function wroteAt(db: Db, personId: string, runId: string) {
  const sent = db
    .select({ at: sql`max(coalesce(${chatQueue.createdAt}, ${messages.createdAt}))` })
    .from(messages)
    .leftJoin(chatQueue, eq(chatQueue.id, messages.id))
    .where(and(sentBy(personId), eq(messages.runId, runId)));
  const queued = db
    .select({ at: max(chatQueue.createdAt) })
    .from(chatQueue)
    .where(and(queuedBy(personId), eq(chatQueue.runId, runId)));
  return sql<Date | null>`greatest(${sent}, ${queued})`;
}

/**
 * When the person started their last conversation with the agent, of those they wrote in; null when there is none. Writing in
 * an older one says nothing here: it keeps the instructions it started with, and never said that they changed.
 */
function startedAt(db: Db, personId: string, agent: { id: string; workspaceId: string }) {
  const started = db
    .select({ at: max(runs.createdAt) })
    .from(runs)
    .where(
      and(
        eq(runs.ownerId, personId),
        eq(runs.workspaceId, agent.workspaceId),
        eq(runs.agentId, agent.id),
        // A conversation's own run, not one it consulted.
        eq(runs.conversationId, runs.id),
        or(
          exists(
            db
              .select({ id: messages.id })
              .from(messages)
              .where(and(sentBy(personId), eq(messages.runId, runs.id))),
          ),
          exists(
            db
              .select({ id: chatQueue.id })
              .from(chatQueue)
              .where(and(queuedBy(personId), eq(chatQueue.runId, runs.id))),
          ),
        ),
      ),
    );
  return sql<Date | null>`(${started})`;
}

/**
 * The mark of what others changed since `at`, of the Audit's rows `covers` picks, and whether a harness's own instructions
 * are among it; null when nothing was. A hash, as the person is told nothing else of the Audit. Of how many rows there are,
 * so one committed late changes it too.
 */
async function markOf(
  db: Db,
  { workspaceId, personId, at }: { workspaceId: string; personId: string; at: SQL },
  covers: () => Promise<SQL | undefined>,
): Promise<{ mark: string; harness: boolean } | null> {
  const since = and(
    eq(audit.workspaceId, workspaceId),
    inArray(audit.action, CHANGES),
    sql`${audit.at} > ${at}`,
    sql`${audit.ownerId} is distinct from ${personId}`,
  );
  // Most often nothing was changed at all: what the conversation has is read only when something was.
  const [any] = await db.select({ id: audit.id }).from(audit).where(since).limit(1);
  if (!any) return null;
  const [found] = await db
    .select({ rows: count(), last: max(audit.id), harness: sql<boolean>`coalesce(bool_or(${audit.action} = 'harness.updated'), false)` })
    .from(audit)
    .where(and(since, await covers()));
  if (!found?.rows) return null;
  return { mark: createHash("sha256").update(`${found.rows} ${found.last}`).digest("hex"), harness: found.harness };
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

/** Its native plugins, as granted: one whose new version has no native part any more included. */
const pluginRows = (db: Db, agentId: string) =>
  or(
    about("plugin.nativeGranted", [agentId], "access"),
    about(
      "plugin.nativeApproved",
      db.select({ id: agentNativePlugins.pluginId }).from(agentNativePlugins).where(eq(agentNativePlugins.agentId, agentId)),
      "content",
    ),
  );

/** All of an agent, as a session that starts now gets it on this harness. A plugin granted counts on a cloud model too: a community one makes its tools ask first. */
async function wholeAgent(db: Db, agentId: string, harnessId: string) {
  const { skills, tools } = await skillsAndTools(db, agentId);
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
    about(
      "tool.signedIn",
      tools.map((t) => t.toolId),
    ),
    pluginRows(db, agentId),
  );
}

/**
 * What reaches a Job's conversation already begun: it keeps its instructions and gains nothing (its snapshot), but
 * reads its skills, its tools' addresses, accounts and permissions, and its harness's own instructions as they are. A
 * native plugin only on a runner, which loads it.
 */
async function openSession(db: Db, run: RunRow, agentId: string, harnessId: string) {
  const { skills, httpTools, runnerTools } = await toolingOf(db, run, agentId);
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
    about("tool.signedIn", tools),
    and(pluginRows(db, agentId), onHarness(db, harnessId, eq(harnesses.type, "cli"))),
  );
}

/** Whether someone else changed the agent since the person last started a conversation with it: for one they are about to start. */
export async function changedForNew(
  db: Db,
  agent: { id: string; name: string; workspaceId: string; harnessId: string },
  personId: string,
  harnessId = agent.harnessId,
): Promise<AgentChange | null> {
  const found = await markOf(db, { workspaceId: agent.workspaceId, personId, at: startedAt(db, personId, agent) }, () => wholeAgent(db, agent.id, harnessId));
  return found && { agent: { id: agent.id, name: agent.name }, reaches: "new", mark: found.mark };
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
  const at = wroteAt(db, personId, run.id);
  const [wrote] = await db.select({ at }).from(sql`(select 1) as one`);
  // A workflow's chat reads no other conversation of its person: before their first message, there is nothing to reach.
  if (!wrote?.at) return job ? changedForNew(db, agent, personId, harnessId) : null;
  const found = await markOf(db, { workspaceId: run.workspaceId, personId, at }, () =>
    job ? openSession(db, run, agent.id, harnessId) : wholeAgent(db, agent.id, harnessId),
  );
  return found && { agent: { id: agent.id, name: agent.name }, reaches: job && !found.harness ? "tools" : "instructions", mark: found.mark };
}

/**
 * Holds a message back, before anything is written, when the agent was changed and the page it comes from hadn't shown
 * it: `seen` is the mark it had, null for none. Sent again by a page that shows the change, it goes.
 */
export function holdUnseen(change: AgentChange | null, seen: string | null): void {
  if (change && change.mark !== seen) throw new ORPCError("CONFLICT", message("agent.changedUnseen"));
}
