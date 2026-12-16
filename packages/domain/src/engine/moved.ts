import { ORPCError } from "@orpc/server";
import { and, eq, exists, inArray, isNotNull, isNull, max, not, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { firstChatTrigger } from "../agents/chat-trigger.ts";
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

/** Whether the chat's open session takes its next message: shared, or no longer, since it began, that message starts another (`chatInput`). */
const goesOn = (run: RunRow, step: typeof stepRuns.$inferSelect) => OPEN_STEP.includes(step.status) && step.shareVersion === run.shareVersion;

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
  if (!OPEN_STEP.includes(step.status) && !continuationNode(run, def)) return null;
  const open = goesOn(run, step);
  const picked = step.chatSelection?.pending ? step.chatSelection : undefined;
  if (picked && picked.harnessId !== was.id) return null;
  const agentId = run.agentId ?? (def && nodesOf(def).find((n) => n.id === step.nodeId)?.agentId);
  const [agent] = agentId ? await db.select({ name: agents.name, harnessId: agents.harnessId }).from(agents).where(eq(agents.id, agentId)) : [];
  if (!agent) return null;
  // A session that goes on keeps its harness. Its next one takes it as `sessionHarness` does: a workflow's chat, its agent's of the moment.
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
 * agent as it started reaches them, with what they told it before, so it says what changed since the last one they started; in one already
 * written in, what changed since their last message there: only the `tools` and skills it reads as it goes on, or its
 * `instructions` too (a workflow's chat, which takes all of the agent again at each session, or a harness's own).
 * `mark` stands for the changes it covers: it is another one once there is another change.
 */
export type AgentChange = { agent: { id: string; name: string }; reaches: "new" | "tools" | "instructions"; mark: string };

/**
 * The Audit's rows that say what reaches a conversation, each with the kinds of settings it may say changed; with none, all of
 * them count. What else gives an agent its instructions or tools, and why it isn't here, is in `change-sources.test.ts`.
 */
export const CHANGES = {
  "agent.updated": ["instructions", "access", "permissions"],
  "harness.updated": ["instructions", "permissions"],
  "skill.updated": ["content", "access"],
  "tool.updated": ["address", "permissions", "content"],
  "tool.signedIn": [],
  "tool.moved": [],
  "trigger.created": ["instructions"],
  "trigger.updated": ["instructions", "status"],
  "trigger.deleted": ["instructions"],
  "plugin.nativeGranted": ["access"],
  "plugin.nativeApproved": ["content"],
  "workspace.strictPermissionsSwitched": [],
} as const satisfies Partial<Record<AuditAction, readonly (keyof AuditDetails)[]>>;
type Change = keyof typeof CHANGES;
const ACTIONS = Object.keys(CHANGES) as Change[];

const says = (kind: keyof AuditDetails) => isNotNull(sql`${audit.details} ->> ${kind}::text`);
/** The rows of `action` about one of `ids` that say one of these kinds of settings changed; all of them when no kind is named. */
const about = <A extends Change>(action: A, ids: string[] | SQLWrapper, ...kinds: (typeof CHANGES)[A][number][]) =>
  and(eq(audit.action, action), inArray(audit.resourceId, ids), or(...kinds.map(says)));

/**
 * Since when a change counts. Most of an agent is the same in all its conversations (`agent`). Its harness's own settings and the
 * instructions of the chat it starts from are not: a conversation on another harness, or from another chat, said nothing of them.
<<<<<<< HEAD
 * `begun`: when the conversation started, if its person wrote nothing in it yet.
||||||| merged common ancestors
=======
 * `opened`: null once the person started one from that chat, as it being there is then nothing new to them.
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
 */
<<<<<<< HEAD
type Since = { agent: SQL; harness: SQL; trigger?: SQL; begun?: SQL };
||||||| merged common ancestors
type Since = { agent: SQL; harness: SQL; trigger?: SQL };
=======
type Since = { agent: SQL; harness: SQL; trigger?: SQL; opened?: SQL };
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
const after = (at: SQL, rows: SQL | undefined) => and(sql`${audit.at} > ${at}`, rows);

const sentBy = (personId: string) => and(eq(messages.role, "user"), eq(messages.ownerId, personId));
const queuedBy = (personId: string) => and(eq(chatQueue.ownerId, personId), inArray(chatQueue.state, ["pending", "steering"]));

/** When the person last wrote in the run (or `first` did), up to `until`; null when they never did. A queued message was written when it was queued. */
function wroteAt(db: Db, personId: string, runId: string, { first = false, until }: { first?: boolean; until?: SQLWrapper } = {}) {
  const end = sql.raw(first ? "min" : "max");
  const sentAt = sql`coalesce(${chatQueue.createdAt}, ${messages.createdAt})`;
  const before = (at: SQLWrapper) => until && sql`${at} <= (${until})`;
  const sent = db
    .select({ at: sql`${end}(${sentAt})` })
    .from(messages)
    .leftJoin(chatQueue, eq(chatQueue.id, messages.id))
    .where(and(sentBy(personId), eq(messages.runId, runId), before(sentAt)));
  const queued = db
    .select({ at: sql`${end}(${chatQueue.createdAt})` })
    .from(chatQueue)
    .where(and(queuedBy(personId), eq(chatQueue.runId, runId), before(chatQueue.createdAt)));
  return sql<Date | null>`${sql.raw(first ? "least" : "greatest")}(${sent}, ${queued})`;
}

/** `at` of the conversations the person started with the agent and wrote in, or of those `which` picks. */
const started = (db: Db, personId: string, agent: { id: string; workspaceId: string }, at: SQL, which?: SQL) =>
  db
    .select({ at })
    .from(runs)
    .where(
      and(
        eq(runs.ownerId, personId),
        eq(runs.workspaceId, agent.workspaceId),
        eq(runs.agentId, agent.id),
        // A conversation's own run, not one it consulted.
        eq(runs.conversationId, runs.id),
        which,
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
const FIRST = sql`min(${runs.createdAt})`;
const LAST = sql`max(${runs.createdAt})`;

/**
 * When the person started their last conversation with the agent, of those they wrote in; null when there is none. Writing in
 * an older one says nothing here: it keeps the instructions it started with, and never said that they changed. With `of`, the
 * last one of those; with none of those, their first one of all, or `here` when that was before: nothing of it was ever said to them.
 */
function startedAt(db: Db, personId: string, agent: { id: string; workspaceId: string }, of?: SQL, here?: SQL) {
  const last = started(db, personId, agent, LAST, of);
  if (!of) return sql<Date | null>`(${last})`;
  return sql<Date | null>`coalesce((${last}), least((${started(db, personId, agent, FIRST)}), ${here ?? null}))`;
}

/** When the person started their first conversation with the agent, if they never started one from this chat; null otherwise. */
const unlessFrom = (db: Db, personId: string, agent: { id: string; workspaceId: string }, chat: SQL) =>
  sql`case when (${started(db, personId, agent, LAST, chat)}) is null then (${started(db, personId, agent, FIRST)}) end`;

/** The rows of a Job's sessions, each written as it started there or was taken up again: those on the harness, or all. */
const sessions = (run: { id: SQLWrapper | string; workspaceId: SQLWrapper | string }, harnessId?: string) =>
  and(
    eq(audit.workspaceId, run.workspaceId),
    eq(audit.jobId, run.id),
    eq(audit.action, "job.started"),
    harnessId === undefined ? undefined : sql`${audit.details} ->> 'harnessId' = ${harnessId}`,
  );

/** The conversations that ran on the harness, or are to: one only picked there, and never written to since, told nothing. */
function ranOn(db: Db, harnessId: string) {
  const started = (on?: string) => exists(db.select({ id: audit.id }).from(audit).where(sessions(runs, on)));
  return or(started(harnessId), and(sql`${runs.snapshot} ->> 'harnessId' = ${harnessId}`, not(started())));
}

/**
 * Since when a harness's own settings count for a run whose person just picked it: their last conversation there, or what they
 * last wrote in this one before its last session there, when that is later. Not that session itself, as one resumes unasked, nor what
 * they wrote after it began, which may have gone elsewhere: a change can be said twice, never missed.
 */
function lastThere(db: Db, personId: string, agent: { id: string; workspaceId: string }, run: RunRow, harnessId: string) {
  const here = db
    .select({ at: max(audit.at) })
    .from(audit)
    .where(sessions(run, harnessId));
  const before = startedAt(db, personId, agent, ranOn(db, harnessId), wroteAt(db, personId, run.id, { first: true }));
  return sql`greatest(${before}, ${wroteAt(db, personId, run.id, { until: here })})`;
}

/**
 * The mark of what others changed, of the Audit's rows `covers` picks by when each counts from, and whether a harness's own instructions
 * are among it; null when nothing was. A hash, as the person is told nothing else of the Audit. Of each row, so any other
 * set of changes has another: one committed late, or a tool given back as another is taken.
 */
async function markOf(
  db: Db,
  { workspaceId, personId, since }: { workspaceId: string; personId: string; since: Since },
  covers: () => Promise<SQL | undefined>,
): Promise<{ mark: string; harness: boolean } | null> {
  const cutoffs = sql.join(Object.values(since), sql`, `);
  const others = and(
    eq(audit.workspaceId, workspaceId),
    inArray(audit.action, ACTIONS),
    sql`${audit.at} > least(${cutoffs})`,
    sql`${audit.ownerId} is distinct from ${personId}`,
  );
  // Most often nothing was changed at all: what the conversation has is read only when something was.
  const [any] = await db.select({ id: audit.id }).from(audit).where(others).limit(1);
  if (!any) return null;
  const [found] = await db
    .select({
      mark: sql<string | null>`encode(sha256(convert_to(string_agg(${audit.id}, ' ' order by ${audit.id}), 'UTF8')), 'hex')`,
      harness: sql<boolean>`coalesce(bool_or(${audit.action} = 'harness.updated' and ${says("instructions")}), false)`,
    })
    .from(audit)
    .where(and(others, await covers()));
  return found?.mark ? { mark: found.mark, harness: found.harness } : null;
}

/** Whether the harness a conversation goes to, one of the workspace's, is as `is` says. */
const onHarness = (db: Db, harnessId: string, is: SQL) =>
  exists(
    db
      .select({ id: harnesses.id })
      .from(harnesses)
      .where(and(eq(harnesses.id, harnessId), eq(harnesses.workspaceId, audit.workspaceId), is)),
  );

/** Whether an agent's row is about a saved command rule, which is one CLI's: it says nothing on another harness. */
const onCli = isNotNull(sql`${audit.details} ->> 'harnessKind'`);
const permissionsHere = (db: Db, harnessId: string) => onHarness(db, harnessId, eq(harnesses.kind, sql`${audit.details} ->> 'harnessKind'`));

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

/** Strict permissions, which decide what every agent of the workspace runs without asking. */
const strictRows = eq(audit.action, "workspace.strictPermissionsSwitched" satisfies Change);

/** Where its tools are, as whom they are signed in, which version of its plugin one runs and what they may do. */
const toolRows = (ids: string[]) => or(about("tool.updated", ids, "address", "permissions", "content"), about("tool.signedIn", ids), about("tool.moved", ids));

/** What the harness gives a session on it: its own instructions, what its CLI runs unasked, and the command rules saved for that CLI. */
const harnessRows = (db: Db, agentId: string, harnessId: string) =>
  or(
    about("harness.updated", [harnessId], "instructions", "permissions"),
    and(about("agent.updated", [agentId], "permissions"), onCli, permissionsHere(db, harnessId)),
  );

/** The chat the conversation starts from: its instructions and, when it is the one the agent opens on, that another was before it. */
function triggerRows(db: Db, agentId: string, triggerId: string) {
  const opensOn = sql`${audit.details} ->> 'scope' = 'agent' and ${audit.details} ->> 'agentId' = ${agentId} and ${triggerId} = (${firstChatTrigger(db, agentId)})`;
  return or(
    about("trigger.created", [triggerId], "instructions"),
    about("trigger.updated", [triggerId], "instructions"),
    and(inArray(audit.action, ["trigger.created", "trigger.updated", "trigger.deleted"]), says("instructions"), opensOn),
  );
}

/**
 * All of an agent, as a session that starts now gets it on this harness. A plugin granted counts on a cloud model too: a community
 * one makes its tools ask first. `kept`: only those of them a conversation that started already has, without a skill its person picked for it alone.
 */
async function wholeAgent(
  db: Db,
  agentId: string,
  harnessId: string,
  since: Since,
  { triggerId, kept }: { triggerId?: string; kept?: RunRow["snapshot"] } = {},
) {
  const now = await skillsAndTools(db, agentId);
  const skills = now.skills.filter((s) => !kept || kept.skills.some((k) => k.packageId === s.packageId));
  const toolIds = now.tools.map((t) => t.toolId).filter((id) => !kept || kept.tools.some((k) => k.toolId === id));
  return or(
    after(
      since.agent,
      or(
        and(about("agent.updated", [agentId], "instructions", "access", "permissions"), not(onCli)),
        about(
          "skill.updated",
          skills.map((s) => s.packageId),
          "content",
          "access",
        ),
        toolRows(toolIds),
        pluginRows(db, agentId),
        strictRows,
      ),
    ),
    after(since.harness, harnessRows(db, agentId, harnessId)),
    since.trigger && triggerId ? after(since.trigger, triggerRows(db, agentId, triggerId)) : undefined,
    // A chat they could only start from later: what it already said is new to them.
    since.opened && triggerId ? after(since.opened, about("trigger.updated", [triggerId], "status")) : undefined,
  );
}

/**
 * What reaches a Job's conversation already begun: it keeps its instructions and gains nothing (its snapshot), but
 * reads its skills, its tools' addresses, accounts and permissions, and its harness's own instructions as they are. A
 * native plugin only on a runner, which loads it.
 */
async function openSession(db: Db, run: RunRow, agentId: string, harnessId: string, since: Since) {
  const { skills, httpTools, runnerTools } = await toolingOf(db, run, agentId);
  const tools = [...httpTools, ...runnerTools].map((t) => t.id);
  const tool = sql`${audit.details} ->> 'toolId'`;
  return or(
    after(
      since.agent,
      or(
        and(about("agent.updated", [agentId], "permissions"), not(onCli), or(isNull(tool), inArray(tool, tools))),
        about(
          "skill.updated",
          skills.map((s) => s.packageId),
          "content",
        ),
        toolRows(tools),
        strictRows,
      ),
    ),
    after(since.harness, or(harnessRows(db, agentId, harnessId), and(pluginRows(db, agentId), onHarness(db, harnessId, eq(harnesses.type, "cli"))))),
  );
}

/**
 * Whether someone else changed the agent since the person last started a conversation with it: for one they are about to start on
 * `harnessId`, from its chat trigger `triggerId`. With `begun`, for that one, started and not written in yet: what changed
 * after it started counts only as far as it reaches an open one, since it keeps the rest as it was.
 */
export async function changedForNew(
  db: Db,
  agent: { id: string; name: string; workspaceId: string; harnessId: string },
  personId: string,
  { harnessId = agent.harnessId, triggerId, begun }: { harnessId?: string; triggerId?: string; begun?: RunRow },
): Promise<AgentChange | null> {
<<<<<<< HEAD
  const start = begun && sql`(${db.select({ at: runs.createdAt }).from(runs).where(eq(runs.id, begun.id))})`;
||||||| merged common ancestors
=======
  const fromChat = triggerId ? eq(runs.jobTriggerId, triggerId) : undefined;
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
  const since = {
    agent: startedAt(db, personId, agent),
    harness: startedAt(db, personId, agent, ranOn(db, harnessId)),
<<<<<<< HEAD
    ...(triggerId ? { trigger: startedAt(db, personId, agent, eq(runs.jobTriggerId, triggerId)) } : {}),
    ...(start ? { begun: start } : {}),
||||||| merged common ancestors
    ...(triggerId ? { trigger: startedAt(db, personId, agent, eq(runs.jobTriggerId, triggerId)) } : {}),
=======
    ...(fromChat ? { trigger: startedAt(db, personId, agent, fromChat), opened: unlessFrom(db, personId, agent, fromChat) } : {}),
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
  };
  const found = await markOf(db, { workspaceId: agent.workspaceId, personId, since }, async () => {
    const whole = await wholeAgent(db, agent.id, harnessId, since, { triggerId, kept: begun?.snapshot });
    if (!begun || !start) return whole;
    // Counted from its own start, whatever its person wrote elsewhere since, or if they never did.
    return or(and(whole, sql`${audit.at} <= ${start}`), await openSession(db, begun, agent.id, harnessId, { agent: start, harness: start }));
  });
  return found && { agent: { id: agent.id, name: agent.name }, reaches: "new", mark: found.mark };
}

/** The agent the conversation is with: its Job's, or its workflow's chat's. */
async function agentOf(db: Db, run: RunRow, def: WorkflowDef, nodeId: string) {
  const agentId = run.source === "agent" ? run.agentId : nodesOf(def).find((n) => n.id === nodeId)?.agentId;
  if (!agentId) return undefined;
  const [agent] = await db
    .select({ id: agents.id, name: agents.name, workspaceId: agents.workspaceId, harnessId: agents.harnessId })
    .from(agents)
    .where(eq(agents.id, agentId));
  return agent;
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
  if (!(step && OPEN_STEP.includes(step.status)) && !continuationNode(run, def)) return null;
  const job = run.source === "agent";
  const agent = await agentOf(db, run, def, nodeId);
  if (!agent) return null;
  // The one its next message goes to: its person's choice, its session's while that goes on, else as `sessionHarness` takes it.
  const harnessId = step?.chatSelection?.harnessId ?? (step && goesOn(run, step) ? step.harness?.id : undefined) ?? run.snapshot?.harnessId ?? agent.harnessId;
  const at = wroteAt(db, personId, run.id);
  const [wrote] = await db.select({ at }).from(sql`(select 1) as one`);
  // A workflow's chat reads no other conversation of its person: before their first message, there is nothing to reach.
  if (!wrote?.at) return job ? changedForNew(db, agent, personId, { harnessId, triggerId: run.jobTriggerId ?? undefined, begun: run }) : null;
  // One they just picked told them nothing here yet, or not since they left it: what it says counts from the last time it did.
  const picked = step?.chatSelection?.pending && step.harness?.id !== harnessId;
  const harness = picked ? lastThere(db, personId, agent, run, harnessId) : at;
  const since = { agent: at, harness };
  const found = await markOf(db, { workspaceId: run.workspaceId, personId, since }, () =>
    job ? openSession(db, run, agent.id, harnessId, since) : wholeAgent(db, agent.id, harnessId, since),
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
