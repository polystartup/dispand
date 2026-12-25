import { storable } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { pollItems, triggers, type tools as toolsTable } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { plainText, stored } from "../messages/index.ts";
import { runnerTarget } from "../plugins/runner-servers.ts";
import { type RunnerHub, RunnerRequestFailed } from "../runners/hub.ts";
import type { PollContinuation } from "../triggers/model.ts";
import { recordAudit } from "../audit/record.ts";
import { whileOpen } from "../workspace/open-calls.ts";
import { catalogEntry } from "./catalog.ts";
import type { InstalledTools } from "./executor.ts";
import type { ToolResult } from "./mcp.ts";
import type { Work } from "./sign-in-for.ts";
import { recordedNameSql } from "../triggers/access.ts";

// A poll trigger's call: one action of a tool, outside any Job, and the items of its result.

type ToolRow = typeof toolsTable.$inferSelect;

/** A poll's call, from start to answer, at most (this process claims no poll meanwhile, and `Scheduler.stop` waits for it). */
export const POLL_TIMEOUT_MS = 60_000;
/** An item's content as JSON, at most: a larger one is recorded, refused, and starts nothing. */
export const MAX_ITEM_BYTES = 256 * 1024;
/** An item's id, at most: one without, or with a longer one, isn't kept. */
export const MAX_ITEM_ID = 500;
/** A continuation token, at most: it is kept on the trigger and sent back as an argument. */
export const MAX_TOKEN = 8 * 1024;

/**
 * What a poll's call came to: the result's data (`hasMore`: the server stopped at its own cap,
 * with more to give), or a short reason made here or by the runner. `confirmation`: the server asked
 * for a confirmation, which a poll never gives (`ToolCalled`).
 */
export type PollCall = { ok: true; data: unknown; hasMore: boolean } | { ok: false; error: string; confirmation?: "accepted" | "declined" };

/** Calls a tool's action for a poll of a trigger (`work`), however the tool is reached. */
export type PollCaller = { call(tool: ToolRow, work: Work, action: string, args: Record<string, unknown>): Promise<PollCall> };

/** Where no connector is configured: every poll fails, nothing is called. */
export const noPolls: PollCaller = { call: async () => ({ ok: false, error: stored("tools.poll.noConnector") }) };

function parse(text: string, hasMore: boolean): PollCall {
  try {
    return { ok: true, data: JSON.parse(text) as unknown, hasMore };
  } catch {
    return { ok: false, error: stored("tools.poll.notJson") };
  }
}

/**
 * Polls over `installed` (an HTTP tool, through the connector: its address guard, its redaction)
 * and `hub` (a runner tool, through `tool.call`, which the runner checks itself). The data is the
 * result's structured content, else its text read as JSON.
 */
export function pollCaller(installed: InstalledTools, hub: Pick<RunnerHub, "call">): PollCaller {
  return {
    async call(tool, work, action, args) {
      if (tool.kind === "runner") {
        // Its runner's own server by name, or its plugin's stdio server, which the runner checks against its record.
        const target = tool.runnerId ? await runnerTarget(installed.db, tool) : { error: stored("tools.fail.notOnRunner") };
        if (typeof target === "object" && "error" in target) return { ok: false, error: target.error };
        try {
          const reply = await whileOpen(installed.db, tool.id, () =>
            hub.call(tool.runnerId!, { type: "tool.call", requestId: newId("req"), tool: target, action, arguments: args }, POLL_TIMEOUT_MS),
          );
          if (reply.error !== undefined) return { ok: false, error: plainText(reply.error) };
          if (reply.isError) return { ok: false, error: stored("tools.poll.actionError") };
          const text = (reply.content ?? []).find((c) => c.type === "text" && typeof c.text === "string");
          return text ? parse(text.text as string, reply.hasMore === true) : { ok: false, error: stored("tools.poll.noText") };
        } catch (error) {
          if (!(error instanceof RunnerRequestFailed)) throw error;
          return { ok: false, error: stored(error.message === "timed out" ? "tools.fail.runnerTimeout" : "tools.fail.runnerOffline") };
        }
      }
      const called = await installed.call(tool, work, action, args, { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
      if (!called.ok) return called;
      if (called.result.isError) return { ok: false, error: stored("tools.poll.actionError") };
      const hasMore = called.result.hasMore === true;
      return called.result.structured ? { ok: true, data: called.result.structured, hasMore } : parse(called.result.text, hasMore);
    },
  };
}

/**
 * In each string of the arguments (keys left as they are), `{{lastPoll}}` becomes `lastPoll` (an
 * ISO time) and `{{lastPollEpoch}}` the same time in whole seconds since 1970, rounded down (Gmail's
 * `after:`): earlier, never later, so the items at the boundary are read again and dropped as seen.
 * `{{lastPollDay}}` is the day before it (UTC, YYYY-MM-DD), for a search whose index lists items
 * late (GitHub's `created:>=`): a day's overlap, its items dropped as seen.
 */
export function fillLastPoll(value: unknown, lastPoll: string): unknown {
  if (typeof value === "string")
    return value
      .replaceAll("{{lastPoll}}", lastPoll)
      .replaceAll("{{lastPollEpoch}}", String(Math.floor(Date.parse(lastPoll) / 1000)))
      .replaceAll("{{lastPollDay}}", new Date(Date.parse(lastPoll) - 86_400_000).toISOString().slice(0, 10));
  if (Array.isArray(value)) return value.map((v) => fillLastPoll(v, lastPoll));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillLastPoll(v, lastPoll)]));
  return value;
}

/**
 * The value at `path` (keys between dots; a number indexes a list), `value` itself for an empty
 * path. A key holding dots itself (Graph's `@odata.nextLink`) is read whole first.
 */
function at(value: unknown, path: string): unknown {
  if (!path) return value;
  if (typeof value !== "object" || value === null) return undefined;
  if (Object.hasOwn(value, path)) return (value as Record<string, unknown>)[path];
  const dot = path.indexOf(".");
  if (dot < 0) return undefined;
  const key = path.slice(0, dot);
  return Object.hasOwn(value, key) ? at((value as Record<string, unknown>)[key], path.slice(dot + 1)) : undefined;
}

export type PolledItem = { id: string; content: string; tooLarge: boolean };

/**
 * The items of a result: the list at `itemsPath`, each with its id (a string or a number at
 * `idPath`) and its content as JSON. Items without an id are counted, not kept; an id seen twice
 * is kept once. Every item is kept (the result's own size bounds them): one left for a later
 * poll could fall before the next `{{lastPoll}}` and never come back.
 */
export function itemsOf(
  data: unknown,
  itemsPath: string,
  idPath: string,
  continuation?: PollContinuation,
): { items: PolledItem[]; noId: number } | { error: string } {
  const list = at(data, itemsPath);
  // A result with nothing in it (`{}`), as Google's servers may answer when nothing matches: their list isn't required.
  // Nor on a page holding only its next page's token: Drive may return one empty before the end of a large search.
  if (list === undefined && typeof data === "object" && data !== null && !Array.isArray(data) && Object.keys(data).every((key) => key === continuation?.path))
    return { items: [], noId: 0 };
  if (!Array.isArray(list)) return { error: itemsPath ? stored("tools.poll.noList", { path: itemsPath }) : stored("tools.poll.notList") };
  const items: PolledItem[] = [];
  const seen = new Set<string>();
  let noId = 0;
  for (const item of list) {
    const raw = at(item, idPath);
    const id = typeof raw === "string" ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
    if (!id || id.length > MAX_ITEM_ID || !storable(id)) {
      noId++;
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    // JSON escapes NUL and lone surrogates: the text is storable as it is.
    const content = JSON.stringify(item);
    items.push(content.length > MAX_ITEM_BYTES ? { id, content: "", tooLarge: true } : { id, content, tooLarge: false });
  }
  return { items, noId };
}

/**
 * The token for a result's next page: the string at the continuation's `path`, or with `query`,
 * that query parameter of the link there. Null when the result names no next page (the walk
 * ends); an error when it names one this poll can't follow, so a page is never skipped unseen.
 * The token is the server's opaque string: it never reaches a message, a log or telemetry.
 */
export function nextToken(data: unknown, continuation: PollContinuation): { token: string | null } | { error: string } {
  const value = at(data, continuation.path);
  if (value === undefined || value === null || value === "") return { token: null };
  if (typeof value !== "string") return { error: stored("tools.poll.nextNotText", { path: continuation.path }) };
  let token = value;
  if (continuation.query) {
    let link: URL;
    try {
      link = new URL(value);
    } catch {
      return { error: stored("tools.poll.nextNotLink", { path: continuation.path }) };
    }
    const param = link.searchParams.get(continuation.query);
    if (!param) return { error: stored("tools.poll.nextNoQuery", { query: continuation.query }) };
    token = param;
  }
  if (token.length > MAX_TOKEN || !storable(token)) return { error: stored("tools.poll.nextTooLong") };
  return { token };
}

/**
 * After a Job's call of an action that makes one of its poll's items (the catalog preset's
 * `creates`, such as Drive's create_file): the item it returned is recorded as its trigger's own
 * (`own`), for each poll trigger on this tool whose item started this Job, so that trigger's polls
 * never start a Job for what its own Jobs made. Only an id a call returned is recorded: an item
 * anyone else makes is never skipped. A failed write only loses that skip.
 */
export async function recordOwnItems(
  db: Db,
  runId: string,
  tool: Pick<ToolRow, "id" | "catalogId" | "workspaceId">,
  action: string,
  called: { ok: true; result: ToolResult } | { ok: false },
): Promise<void> {
  const entry = catalogEntry(tool.catalogId);
  const preset = entry?.poll;
  if (!called.ok || called.result.isError || !preset || !entry.creates?.includes(action)) return;
  const read = called.result.structured ? { ok: true as const, data: called.result.structured } : parse(called.result.text, false);
  if (!read.ok) return;
  const started = await db
    .selectDistinct({ id: triggers.id, ownerId: triggers.ownerId, agentId: triggers.agentId, name: recordedNameSql, config: triggers.config })
    .from(pollItems)
    .innerJoin(triggers, eq(triggers.id, pollItems.triggerId))
    .where(eq(pollItems.runId, runId));
  for (const t of started) {
    // Only by the preset's stable id: under another key (a name), a person's file could match what a Job made.
    if (t.config.kind !== "poll" || t.config.toolId !== tool.id || t.config.idPath !== preset.idPath) continue;
    const found = itemsOf({ items: [read.data] }, "items", t.config.idPath);
    const id = "items" in found ? found.items[0]?.id : undefined;
    if (!id) continue;
    // Its id only: what the Job made isn't kept.
    const row = {
      id: newId("item"),
      ownerId: t.ownerId,
      triggerId: t.id,
      itemId: id,
      content: JSON.stringify({ id }),
      firstSeen: new Date(),
      status: "own" as const,
    };
    await db.transaction(async (tx) => {
      const [kept] = await tx.insert(pollItems).values(row).onConflictDoNothing().returning({ id: pollItems.id });
      // As the scheduler's other skips: no Job for it, by its trigger, never its id (what the tool read).
      if (kept)
        await recordAudit(tx, {
          workspaceId: tool.workspaceId,
          ownerId: t.ownerId,
          actor: { type: "agent", agentId: t.agentId },
          jobId: runId,
          action: "job.skipped",
          resource: { type: "trigger", id: t.id },
          result: "ok",
          details: { triggerId: t.id, triggerName: t.name, agentId: t.agentId, firing: "poll", reason: "own", items: 1 },
        });
    });
  }
}
