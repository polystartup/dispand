import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { attachmentPath, FILES_FETCH_PROTOCOL, FILES_SEND_PROTOCOL } from "@dispand/runner-protocol";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { attachments, runners, runs, stepRuns, tables } from "../db/schema.ts";
import { inScope, mayOpenTable, tableMark } from "../data/table-access.ts";
import { newId } from "../ids.ts";
import { RunnerRequestFailed } from "../runners/hub.ts";
import { attachmentBytes, inMessage } from "../data/files.ts";
import type { FileStore } from "../data/file-store.ts";
import { MAX_FILE_INPUT_BYTES, officeInput } from "../cloud/model-client.ts";
import { onCloudHarness } from "../engine/steering.ts";
import { meter, tracer } from "../telemetry/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { rightsOf, type Rights } from "./rights.ts";
import { holdsRun } from "../runners/serves.ts";

// `files_read`: a Job reads a file by its attachment id (`att_…`), the id a Files cell holds and a
// tool's result names. Its right is read at every use, here and again at each model call that
// carries the file (`toolFileBytes`): a table's file while the Job works on that table's data, a
// Job's file while it is this Job's or a message of it carries it. Any other file (another Job's, a table outside the Job's,
// a private conversation's) gets the same answer as an id that names nothing.

const traces = tracer("files");
const counts = meter("files");

export const ReadFileInput = z.strictObject({ attachmentId: z.string().min(1).max(64) });

export const READ_FILE_DESCRIPTION =
  "Reads a file: an image, a PDF, a Word (.docx) or Excel (.xlsx) file or a text file in a Files cell of a table you work on, a file attached to a message of this conversation, or a file a tool gave this Job. Give its attachment id (att_…), as the cell, the message or the tool's result names it. Its content comes with this tool's result; on Claude Code or Codex, the result gives the file's path in your working folder instead, read-only, with the text of a Word or Excel file.";

/** What `files_read` was not given, as an id that names nothing would be answered. */
export const FILE_NOT_FOUND = "Not found";

const OLD_RUNNER = "This agent's runner is too old to receive files: ask its owner to update it.";
const NO_SESSION = "This Job has no session on a runner to receive the file.";
const UNREACHED = "The runner couldn't be reached: try again in a moment.";
const NOT_HELD = "This file can't go to the runner this Job runs on: its owner can't open what this Job holds. Run the agent on another runner or model.";

/** Of these ids, the attachments of the Job's workspace it may read now (`rights`, read by the caller). */
export async function readableFiles(db: Db, job: Pick<JobIdentity, "runId" | "workspaceId">, rights: Rights, ids: string[]) {
  if (ids.length === 0) return [];
  const found = await db
    .select({
      id: attachments.id,
      ownerId: attachments.ownerId,
      name: attachments.name,
      mime: attachments.mime,
      size: attachments.size,
      tableId: attachments.tableId,
      jobId: attachments.jobId,
      // The rule that gives a runner a chat's files (`attachmentForRunner`): a table that took the file since doesn't take it from the chat.
      carried: sql<boolean>`${attachments.jobId} = ${job.runId} and ${inMessage}`,
      table: tableMark,
    })
    .from(attachments)
    .leftJoin(tables, eq(tables.id, attachments.tableId))
    .where(and(inArray(attachments.id, [...new Set(ids)]), eq(attachments.workspaceId, job.workspaceId)));
  const data = rights.bundles.includes("data");
  const caller = { type: "job" as const, runId: job.runId, workspaceId: job.workspaceId };
  const readable = [];
  // A table's file as its rows: one only managers open, for a Job that works for a manager only.
  for (const { table, ...f } of found)
    if (f.carried || (f.tableId === null ? f.jobId === job.runId : data && table && inScope(rights.tables, table) && (await mayOpenTable(db, caller, table))))
      readable.push(f);
  return readable;
}

export function readFileTool(app: PlatformApp, job: JobIdentity, input: z.infer<typeof ReadFileInput>, rights: Rights): Promise<ToolResult> {
  return traces.startActiveSpan("files.read", { attributes: { "dispand.job.id": job.runId } }, async (span): Promise<ToolResult> => {
    let result = "not-found";
    try {
      const [file] = await readableFiles(app.db, job, rights, [input.attachmentId]);
      if (!file) return { ok: false, error: FILE_NOT_FOUND };
      span.setAttribute("dispand.attachment.id", file.id);
      const read = { attachmentId: file.id, tableId: file.tableId, name: file.name, mime: file.mime, size: file.size };
      if (await onCloudHarness(app.db, job.runId)) {
        result = "ok";
        return { ok: true, output: { ...read, content: "The file's content comes with this result." } };
      }
      // On a CLI, the session's runner copies it into the run folder, fetching it as this session (`fileForRunner`).
      const fetched = await fetchToRunner(app, job.runId, file);
      result = "error" in fetched ? fetched.result : "cli";
      if ("error" in fetched) return { ok: false, error: fetched.error };
      // Its worker has nothing to open a Word or Excel file with: the text comes with the path.
      const bytes = file.mime.startsWith("image/") ? undefined : (await attachmentBytes(app.db, app.files, job.workspaceId, [file.id])).get(file.id);
      const text = bytes && (await officeInput({ id: file.id, name: file.name, bytes }));
      const at = `The file is at ${fetched.path} in your working folder, read-only.`;
      return { ok: true, output: { ...read, path: fetched.path, content: text ? `${at}\n\n${text}` : at } };
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.files.read").add(1, { "dispand.result": result });
      span.end();
    }
  });
}

/**
 * Its Audit row's details: the file's id and size, never its name or content, and a table's file's table, which
 * scopes the row for the Jobs that read the Audit. A refused read names nothing, as `tables` resolves none.
 */
export const readFileDetails = (_input: unknown, output: unknown) => {
  const read = output as { attachmentId: string; tableId: string | null; size: number } | undefined;
  return read ? { attachmentId: read.attachmentId, bytes: read.size, ...(read.tableId ? { tableId: read.tableId } : {}) } : {};
};

/**
 * The bytes of the files `files_read` gave a cloud session, for one model call: only those its Job
 * may read now (`readableFiles`), so a file whose table the agent lost, or a Job that is over,
 * sends none: the model reads that the file is no longer available. `ids` come newest first, and
 * only as many are read as one call may carry (by their stored sizes): the older ones are
 * `omitted`, never loaded, however many files the Job read.
 */
export async function toolFileBytes(
  db: Db,
  store: FileStore,
  sessionId: string,
  ids: string[],
): Promise<{ bytes: Map<string, Uint8Array>; omitted: Set<string> }> {
  const none = { bytes: new Map<string, Uint8Array>(), omitted: new Set<string>() };
  if (ids.length === 0) return none;
  const [job] = await db
    .select({ runId: runs.id, workspaceId: runs.workspaceId, agentId: runs.agentId })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(stepRuns.sessionId, sessionId), eq(runs.source, "agent")));
  if (!job?.agentId) return none;
  const identity = { ...job, agentId: job.agentId };
  const rights = await rightsOf(db, identity);
  if (!rights) return none;
  const size = new Map((await readableFiles(db, identity, rights, ids)).map((f) => [f.id, f.size]));
  const read: string[] = [];
  let left = MAX_FILE_INPUT_BYTES;
  for (const id of new Set(ids)) {
    const bytes = size.get(id);
    if (bytes === undefined) continue;
    if (bytes > left) none.omitted.add(id);
    else {
      left -= bytes;
      read.push(id);
    }
  }
  return { bytes: await attachmentBytes(db, store, identity.workspaceId, read), omitted: none.omitted };
}

/** The Job's latest session on a runner, with that runner's protocol. */
export async function runnerSession(db: Db, runId: string) {
  const [step] = await db
    .select({ sessionId: stepRuns.sessionId, runnerId: stepRuns.runnerId, protocol: runners.protocolVersion })
    .from(stepRuns)
    .innerJoin(runners, eq(runners.id, stepRuns.runnerId))
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    .orderBy(desc(stepRuns.startedAt))
    .limit(1);
  return step;
}

/** Asks the Job's runner to copy `file` into its session's run folder: its path there, or why not, for the agent. */
async function fetchToRunner(
  app: PlatformApp,
  runId: string,
  file: { id: string; name: string },
): Promise<{ path: string } | { error: string; result: string }> {
  const session = await runnerSession(app.db, runId);
  if (!session?.sessionId || !session.runnerId) return { error: NO_SESSION, result: "no-session" };
  if ((session.protocol ?? 0) < FILES_FETCH_PROTOCOL) return { error: OLD_RUNNER, result: "old-runner" };
  // Before the frame, which names the file: not to a runner whose owner may not open what the run holds now.
  if (!(await holdsRun(app.db, runId, session.runnerId))) return { error: NOT_HELD, result: "not-held" };
  const path = attachmentPath(file.id, file.name);
  try {
    const reply = await app.hub.fetchFiles(session.runnerId, {
      type: "files.fetch",
      requestId: newId("req"),
      sessionId: session.sessionId,
      files: [{ attachmentId: file.id, path }],
    });
    return reply.error ? { error: reply.error, result: "refused" } : { path };
  } catch (err) {
    if (err instanceof RunnerRequestFailed) return { error: UNREACHED, result: "unreached" };
    throw err;
  }
}

const OLD_SENDER = "This agent's runner is too old to hand over files: ask its owner to update it.";
const NO_SENDER = "This Job has no session on a runner to hand a file from: give a name and text instead.";

/**
 * Asks the Job's runner for the file at `path` in its session's run folder (`files.send`): its bytes, uploaded by that runner
 * for this request only (`RunnerHub.takeUpload`), or why not, for the agent.
 */
export async function fileFromRunner(app: PlatformApp, runId: string, path: string): Promise<{ bytes: Buffer } | { error: string; result: string }> {
  const session = await runnerSession(app.db, runId);
  if (!session?.sessionId || !session.runnerId) return { error: NO_SENDER, result: "no-session" };
  if ((session.protocol ?? 0) < FILES_SEND_PROTOCOL) return { error: OLD_SENDER, result: "old-runner" };
  try {
    const sent = await app.hub.handBackFile(session.runnerId, { type: "files.send", requestId: newId("req"), sessionId: session.sessionId, path });
    return "bytes" in sent ? sent : { error: sent.error, result: "refused" };
  } catch (err) {
    if (err instanceof RunnerRequestFailed) return { error: UNREACHED, result: "unreached" };
    throw err;
  }
}

/**
 * A file as `GET RUNNER_ATTACHMENTS_PATH/<id>?session=<id>` sends it to a runner (`files.fetch`): only one the Job of that
 * session, on that runner, may read now (`readableFiles`), checked at this fetch; null (404) for anything else, as for an
 * id that names nothing.
 */
export async function fileForRunner(db: Db, store: FileStore, runnerId: string, sessionId: string, id: string) {
  const [job] = await db
    .select({ runId: runs.id, workspaceId: runs.workspaceId, agentId: runs.agentId })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .innerJoin(runners, and(eq(runners.id, stepRuns.runnerId), eq(runners.workspaceId, runs.workspaceId)))
    .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.runnerId, runnerId), eq(runs.source, "agent")));
  if (!job?.agentId) return null;
  const identity = { ...job, agentId: job.agentId };
  const rights = await rightsOf(db, identity);
  // `allowed(FILES_READ, rights)`, which `tools.ts` can't lend here without an import cycle: a Job without the tool fetches nothing.
  if (!rights || (rights.only ? !rights.only.includes("files_read") : rights.stem)) return null;
  const [file] = await readableFiles(db, identity, rights, [id]);
  // Nor to a runner whose registrant may not open what the run holds now (`runners/serves.ts`).
  if (!file || !(await holdsRun(db, job.runId, runnerId))) return null;
  const body = await store.stream(file.ownerId, file.id);
  return body ? { body, size: file.size } : null;
}
