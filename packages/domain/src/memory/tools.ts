import { ID as MAX_ID } from "@dispand/runner-protocol";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { everyone, restricted } from "../access/kinds.ts";
import { agents, pages, runLimits, runs, skillPackages, tools, triggers, workflows } from "../db/schema.ts";
import type { Db, Tx } from "../db/client.ts";
import { privacyOf, readableIds, writePrivacyOf } from "../workspace/access.ts";
import { AGENTS, MEMORY, recordingReads } from "../workspace/private-reads.ts";
import { isPrivate, jobReader, opensOwnAgent } from "../triggers/access.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { type Rights, rightsOf } from "../platform/rights.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import { MEMORY_TYPES, type MemoryAuthor, MemoryEntryShape, memoryPlace, type MemoryScope, type MemoryTarget } from "./model.ts";
import { isManagersOnly } from "../engine/managers-mark.ts";
import { markedTables } from "../data/table-access.ts";
import { fromElsewhere } from "./read.ts";
import { listMemory, type MemoryEntry, memoryIndex, NOT_FOUND, refuseWrite, removeMemory, scopeExists, writeMemory } from "./store.ts";

// The agents' memory tools: `memory_read` for every Job, `memory_add`,
// `memory_update` and `memory_remove` within the Job's self-learning targets. The tables a call
// names are checked by `callPlatformTool` before these run (one outside the Job's tables is "Not
// found"); the rest of the scope's rule is here, against the Job's rights as they are now, and against whether it is, or
// was asked by, a private conversation (`privacyOf`).

const traces = tracer("memory");
const reads = meter("memory").counter("dispand.memory.reads", { description: "Memory reads by Jobs, by scope and result" });

const ID = z.string().min(1).max(MAX_ID);
const SCOPE = z
  .enum(["workspace", "agent", "table", "person"])
  .describe(
    "workspace: the workspace's memory; agent: your own agent's; table: a Data table's, named by tableId; person: in a private conversation only, the person's private memory with you.",
  );
const TABLE_ID = ID.optional().describe("The table, for the table scope.");

export const ReadInput = z.object({
  scope: SCOPE,
  tableId: TABLE_ID,
  agentId: ID.optional().describe("Another agent's memory, for the agent scope: only an agent that configures the workspace reads it."),
  path: z.string().max(1000).optional().describe("An entry's path; without it, the scope's index."),
});
export const WriteInput = z.object({
  scope: SCOPE,
  tableId: TABLE_ID,
  ...MemoryEntryShape,
  path: MemoryEntryShape.path.describe("Where the entry is, unique in its memory: a relative path ending in .md, at most 120 characters (`clients/acme.md`)."),
  name: MemoryEntryShape.name.describe("Its name, at most 60 characters."),
  description: MemoryEntryShape.description.describe("What it is about, on one line of at most 150 characters: the index shows it."),
  type: MemoryEntryShape.type.describe(
    `One of ${MEMORY_TYPES.join(", ")}: how the business works, how a kind of work is done, a fact, where something is found.`,
  ),
  body: MemoryEntryShape.body.describe("The fact itself, at most 8,000 characters."),
});
export const RemoveInput = z.object({ scope: SCOPE, tableId: TABLE_ID, path: z.string().max(1000) });

type Read = z.infer<typeof ReadInput>;
type Write = z.infer<typeof WriteInput>;
type Remove = z.infer<typeof RemoveInput>;

const NO_TABLE = "The table scope needs a tableId.";

/** The table a call names, for `callPlatformTool`'s check of the Job's tables. */
export function tablesOf(input: unknown): string[] {
  const { scope, tableId } = (input ?? {}) as { scope?: unknown; tableId?: unknown };
  return scope === "table" && typeof tableId === "string" ? [tableId] : [];
}

/** What the agent reads of an entry's author: a person, or an agent, its Job when the reading one can open it (`readable`), and whether it configured the workspace. */
const authorView = (a: MemoryAuthor, readable: Set<string>) =>
  a.type === "user"
    ? { type: "person" as const }
    : { type: "agent" as const, agentId: a.agentId, ...(readable.has(a.runId) ? { jobId: a.runId } : {}), configure: a.configure };

/**
 * `memory_read`: the workspace's, the Job's own agent's, its tables' with `data`, any agent's with `configure`, and for a
 * private conversation its person's private memory with its agent.
 */
export function readMemory(app: PlatformApp, job: JobIdentity, input: Read, rights: Rights): Promise<ToolResult> {
  return traces.startActiveSpan("memory.read", { attributes: { "dispand.job.id": job.runId, "dispand.memory.scope": input.scope } }, async (span) => {
    let result = "error";
    try {
      const out = await read(app, job, input, rights);
      result = out.ok ? "ok" : out.error === NOT_FOUND ? "not-found" : "refused";
      if (!out.ok) recordError(span, result);
      return out;
    } finally {
      span.setAttribute("dispand.result", result);
      reads.add(1, { "dispand.memory.scope": input.scope, "dispand.result": result });
      span.end();
    }
  });
}

async function read(app: PlatformApp, job: JobIdentity, input: Read, rights: Rights): Promise<ToolResult> {
  if (input.scope === "person") return readPrivate(app, job, input);
  let where: MemoryScope;
  if (input.scope === "workspace") where = { scope: "workspace" };
  else if (input.scope === "table") {
    if (!input.tableId) return { ok: false, error: NO_TABLE };
    // A table's memory is read with its rows: the Job's tables (checked before) and `data`.
    if (!rights.bundles.includes("data")) return { ok: false, error: NOT_FOUND };
    where = { scope: "table", tableId: input.tableId };
  } else {
    const agentId = input.agentId ?? job.agentId;
    if (agentId !== job.agentId && !rights.bundles.includes("configure")) return { ok: false, error: NOT_FOUND };
    where = { scope: "agent", agentId };
  }
  if (where.scope !== "agent" && !(await scopeExists(app.db, job.workspaceId, where, job))) return { ok: false, error: NOT_FOUND };
  // Its own agent's is its own to read, one consulted from a private conversation included, while it may open it: made private
  // since, it is its owner's alone.
  if (where.scope === "agent" && where.agentId === job.agentId && !(await opensOwnAgent(app.db, job, job.agentId))) return { ok: false, error: NOT_FOUND };
  if (where.scope !== "agent" || where.agentId === job.agentId) return (await answer(app.db, job, where, input.path)).value;
  const { agentId } = where;
  return recordingReads<ToolResult>({ db: app.db, job }, async (db) => {
    if (!(await scopeExists(db, job.workspaceId, where, jobReader(app.db, job)))) return { value: { ok: false, error: NOT_FOUND }, from: [] };
    return { value: (await answer(db, job, where, input.path)).value, from: (await isPrivate(db, agentId)) ? [AGENTS] : [] };
  });
}

/**
 * The `person` scope: its person's memory with its agent, for the private conversation itself; as if it weren't there for
 * any other Job, and for another agent's. What others left in it, once read, is recorded on the conversation.
 */
function readPrivate(app: PlatformApp, job: JobIdentity, input: Read): Promise<ToolResult> {
  return recordingReads<ToolResult>({ db: app.db, job }, async (db) => {
    const privacy = await privacyOf(db, job.runId);
    if (privacy.kind !== "private" || (input.agentId ?? job.agentId) !== job.agentId) return { value: { ok: false, error: NOT_FOUND }, from: [] };
    const { value, given } = await answer(db, job, { scope: "person", personId: privacy.personId, agentId: job.agentId }, input.path);
    return { value, from: given.some((e) => fromElsewhere(e, job.runId)) ? [MEMORY] : [] };
  });
}

/** The scope's index, or its entry at `path`, and the entries it told of. */
async function answer(db: Db | Tx, job: JobIdentity, where: MemoryScope, path: string | undefined): Promise<{ value: ToolResult; given: MemoryEntry[] }> {
  const entries = await listMemory(db, job.workspaceId, where);
  // A model may send an empty path for none.
  if (!path) return { value: { ok: true, output: { entries: entries.length, index: memoryIndex(entries) } }, given: entries };
  const entry = entries.find((e) => e.path === path);
  if (!entry) return { value: { ok: false, error: `There is no entry ${path}.` }, given: [] };
  const readable = await readableIds({ db, job, ownerId: job.ownerId }, [entry.author.type === "agent" ? entry.author.runId : null]);
  return { value: { ok: true, output: view(entry, readable) }, given: [entry] };
}

/** An entry as the agent reads it: accepted when a person wrote it or accepted it since. */
const view = (e: MemoryEntry, readable: Set<string>) => ({
  path: e.path,
  name: e.name,
  description: e.description,
  type: e.type,
  body: e.body,
  author: authorView(e.author, readable),
  accepted: e.author.type === "user" || e.acceptedAt !== null,
  updatedAt: e.updatedAt,
});

const TARGET_OF = { workspace: "workspace", agent: "agent", table: "data" } as const satisfies Record<Exclude<MemoryScope["scope"], "person">, MemoryTarget>;
const MEMORY_OF = { workspace: "the workspace's memory", agent: "its own memory", table: "a table's memory" } as const;

const CONSULTED =
  "This question comes from a conversation that was private when it was asked, so this Job writes to no memory. Give what is worth keeping in your answer: the agent that asked can save it there.";
const PRIVATE =
  "This conversation is private: write to the person scope, which only this person's private conversations with you read. They can move an entry to a shared memory on the Memory page.";
const LATE =
  "This conversation was private when this session began, so what it holds may be too: until the person's next message, write to the person scope, which only their private conversations with you read.";
// Says where to write instead: an agent whose chat was just shared may still take it for private, and would give up.
const NOT_PRIVATE =
  "Only a private conversation writes to the person scope, and this Job isn't in one. What others may read goes to the agent, workspace or table scope.";

const LIMITED =
  "This Job used a restricted item, so it writes to no memory others read: only to that item's own memory when it is the only one, or in a private conversation to the person scope.";

/**
 * The restricted items the run used and still holds (`run_limits`), its own and those of its conversation's first run
 * (`runs.conversation_id`), as `limitsOpen` reads them: those not open to everyone now, and those since deleted, which
 * leave the run to its own person.
 */
async function heldLimits(db: Db, runId: string): Promise<{ itemType: string; itemId: string }[]> {
  // A trigger holds with its agent too, as `limitsOpen` reads it: one open to everyone on a restricted agent holds that agent.
  const agentOf = sql`case ${runLimits.itemType} when 'agent' then ${runLimits.itemId} when 'trigger' then ${triggers.agentId} end`;
  const rows = await db
    .select({
      itemType: runLimits.itemType,
      itemId: runLimits.itemId,
      agentId: agents.id,
      triggerOpen: sql<boolean>`(${triggers.id} is not null and ${everyone("trigger")})`,
    })
    .from(runLimits)
    .leftJoin(triggers, and(eq(runLimits.itemType, "trigger"), eq(triggers.id, runLimits.itemId)))
    .leftJoin(agents, eq(agents.id, agentOf))
    .leftJoin(pages, and(eq(runLimits.itemType, "page"), eq(pages.id, runLimits.itemId)))
    .leftJoin(tools, and(eq(runLimits.itemType, "account"), eq(tools.id, runLimits.itemId)))
    .leftJoin(skillPackages, and(eq(runLimits.itemType, "skill"), eq(skillPackages.id, runLimits.itemId)))
    .leftJoin(workflows, and(eq(runLimits.itemType, "workflow"), eq(workflows.id, runLimits.itemId)))
    .where(
      and(
        or(eq(runLimits.runId, runId), sql`${runLimits.runId} = (select ${runs.conversationId} from ${runs} where ${runs.id} = ${runId})`),
        or(
          and(eq(runLimits.itemType, "agent"), or(isNull(agents.id), restricted("agent"))),
          and(eq(runLimits.itemType, "trigger"), or(isNull(triggers.id), restricted("trigger"), isNull(agents.id), restricted("agent"))),
          and(eq(runLimits.itemType, "page"), or(isNull(pages.id), restricted("page"))),
          and(eq(runLimits.itemType, "account"), or(isNull(tools.id), restricted("account"))),
          and(eq(runLimits.itemType, "skill"), or(isNull(skillPackages.id), restricted("skill"))),
          and(eq(runLimits.itemType, "workflow"), or(isNull(workflows.id), restricted("workflow"))),
        ),
      ),
    );
  return rows.map((l) =>
    l.itemType === "trigger" && l.triggerOpen ? { itemType: "agent", itemId: l.agentId ?? "" } : { itemType: l.itemType, itemId: l.itemId },
  );
}

const MANAGERS =
  "This Job used a table only managers can open, so it writes to no memory others read: only to that table's, or in a private conversation to the person scope.";

/**
 * Whether the run keeps what it learned from where others read it, as a memory write asks (`writable`): a managers' record
 * (`runs.managers_only`), or a run that used a restricted item other than `own` (`heldLimits`). What other writes others read
 * go by (`skills/proposed.ts`): "managers" or "limited", or null when nothing holds it.
 */
export async function sharedWriteHeld(db: Db, runId: string, own?: { itemType: string; itemId: string }): Promise<"managers" | "limited" | null> {
  if (await isManagersOnly(db, runId)) return "managers";
  const held = await heldLimits(db, runId);
  return held.length > 0 && !(own && held.every((l) => l.itemType === own.itemType && l.itemId === own.itemId)) ? "limited" : null;
}

/**
 * Where a write lands, or why the Job may not write there: the scope's target, and `data` for a table. A private
 * conversation writes its person's private memory alone, with any target; a shared one only as an item of a proposal
 * (`proposed`) its person approves, having read the entry. What it consults writes nowhere, since the question is private.
 * A managers' record (`runs.managers_only`) writes only where members don't read, and a run that used a restricted item
 * only to that item's own memory (`heldLimits`).
 */
async function writable(
  db: Db,
  job: JobIdentity,
  input: { scope: MemoryScope["scope"]; tableId?: string | undefined },
  rights: Rights,
  proposed: boolean,
): Promise<MemoryScope | string> {
  const place = memoryPlace(input);
  if ("error" in place) return place.error;
  const privacy = await writePrivacyOf(db, job);
  if (privacy.kind === "consulted") return CONSULTED;
  if (place.scope === "person") {
    if (privacy.kind !== "private") return NOT_PRIVATE;
    return rights.selfLearning.length ? { scope: "person", personId: privacy.personId, agentId: job.agentId } : "This agent may not write memory.";
  }
  if (privacy.kind === "private" && !proposed) {
    const why = privacy.late ? LATE : PRIVATE;
    return rights.bundles.includes("configure") ? `${why} Or propose it, for them to approve.` : why;
  }
  const forManagers = place.scope === "table" && (await markedTables(db, job.workspaceId, [place.tableId])).length > 0;
  if (!forManagers && (await isManagersOnly(db, job.runId))) return MANAGERS;
  // What a run that used a restricted item learned goes only where those who can't open it never read: the item's own
  // memory, when it is the only one (an agent's has its access), else nowhere shared.
  const held = await heldLimits(db, job.runId);
  if (held.length > 0 && !(place.scope === "agent" && held.every((l) => l.itemType === "agent" && l.itemId === job.agentId))) return LIMITED;
  const target = TARGET_OF[place.scope];
  if (!rights.selfLearning.includes(target)) return `This agent may not write ${MEMORY_OF[place.scope]}: its self-learning doesn't include ${target}.`;
  if (place.scope === "workspace") return { scope: "workspace" };
  if (place.scope === "agent") return { scope: "agent", agentId: job.agentId };
  if (!rights.bundles.includes("data")) return "This agent may not write a table's memory: it doesn't work on data.";
  return { scope: "table", tableId: place.tableId };
}

/** The Job that writes: its agent, its run and whether it configures the workspace. */
const authorOf = (job: JobIdentity, rights: Rights): MemoryAuthor => ({
  type: "agent",
  agentId: job.agentId,
  runId: job.runId,
  configure: rights.bundles.includes("configure"),
});

/** A proposed `memory_add` or `memory_update` (`shown`): why the Job may not write there, refused when proposed, or nothing. */
export async function refuseProposedWrite(app: PlatformApp, job: JobIdentity, input: Write): Promise<string | undefined> {
  const rights = await rightsOf(app.db, job);
  if (!rights) return "This Job is over";
  const where = await writable(app.db, job, input, rights, true);
  return typeof where === "string" ? where : undefined;
}

/** `memory_add` (a path that has no entry) and `memory_update` (one that has); `proposed`: as an item of an approved proposal. */
export async function writeMemoryTool(
  app: PlatformApp,
  job: JobIdentity,
  input: Write,
  rights: Rights,
  { mode, proposed }: { mode: "add" | "update"; proposed: boolean },
): Promise<ToolResult> {
  const where = await writable(app.db, job, input, rights, proposed);
  const entry = { path: input.path, name: input.name, description: input.description, type: input.type, body: input.body };
  const done =
    typeof where === "string"
      ? await refuseWrite(input.scope, mode, where)
      : await writeMemory(app.db, { ownerId: job.ownerId, workspaceId: job.workspaceId, where, entry, author: authorOf(job, rights), mode });
  return "error" in done ? { ok: false, error: done.error } : { ok: true, output: { path: entry.path } };
}

/** `memory_remove`: the live entry at a path; it can be restored by the owner. */
export async function removeMemoryTool(app: PlatformApp, job: JobIdentity, input: Remove, rights: Rights, proposed: boolean): Promise<ToolResult> {
  const where = await writable(app.db, job, input, rights, proposed);
  if (typeof where === "string") return { ok: false, error: (await refuseWrite(input.scope, "remove", where)).error };
  if (await removeMemory(app.db, job.ownerId, job.workspaceId, where, input.path, authorOf(job, rights)))
    return { ok: true, output: { path: input.path, removed: true } };
  return { ok: false, error: (await refuseWrite(input.scope, "remove", `There is no entry ${input.path}.`)).error };
}
