import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { attachments, runs, stepRuns } from "../db/schema.ts";
import { attachmentBytes } from "../data/files.ts";
import type { FileStore } from "../data/file-store.ts";
import { MAX_FILE_INPUT_BYTES } from "../cloud/model-client.ts";
import { onCloudHarness } from "../engine/steering.ts";
import { meter, tracer } from "../telemetry/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { rightsOf, type Rights } from "./rights.ts";

// `files_read`: a Job reads a file by its attachment id (`att_…`), the id a Files cell holds and a
// tool's result names. Its right is read at every use, here and again at each model call that
// carries the file (`toolFileBytes`): a table's file while the Job works on that table's data, a
// Job's file while it is this Job's. Any other file (another Job's, a table outside the Job's,
// a private conversation's) gets the same answer as an id that names nothing.

const traces = tracer("files");
const counts = meter("files");

export const ReadFileInput = z.strictObject({ attachmentId: z.string().min(1).max(64) });

export const READ_FILE_DESCRIPTION =
  "Reads a file: an image, a PDF or a text file in a Files cell of a table you work on, or a file a tool gave this Job. Give its attachment id (att_…), as the cell or the tool's result names it. Its content comes with this tool's result.";

/** What `files_read` was not given, as an id that names nothing would be answered. */
export const FILE_NOT_FOUND = "Not found";

const ON_CLI = "On Claude Code or Codex, this tool doesn't read files yet: only an agent on a model API does.";

/** Of these ids, the attachments of the Job's workspace it may read now (`rights`, read by the caller). */
export async function readableFiles(db: Db, job: Pick<JobIdentity, "runId" | "workspaceId">, rights: Rights, ids: string[]) {
  if (ids.length === 0) return [];
  const found = await db
    .select({
      id: attachments.id,
      name: attachments.name,
      mime: attachments.mime,
      size: attachments.size,
      tableId: attachments.tableId,
      jobId: attachments.jobId,
    })
    .from(attachments)
    .where(and(inArray(attachments.id, [...new Set(ids)]), eq(attachments.workspaceId, job.workspaceId)));
  const data = rights.bundles.includes("data");
  return found.filter((f) => (f.tableId === null ? f.jobId === job.runId : data && (rights.tables === "all" || rights.tables.includes(f.tableId))));
}

export function readFileTool(app: PlatformApp, job: JobIdentity, input: z.infer<typeof ReadFileInput>, rights: Rights): Promise<ToolResult> {
  return traces.startActiveSpan("files.read", { attributes: { "dispand.job.id": job.runId } }, async (span): Promise<ToolResult> => {
    let result = "not-found";
    try {
      // shortcut: a CLI gets the file in a later version, through its runner; until then only a model call carries one.
      if (!(await onCloudHarness(app.db, job.runId))) {
        result = "cli";
        return { ok: false, error: ON_CLI };
      }
      const [file] = await readableFiles(app.db, job, rights, [input.attachmentId]);
      if (!file) return { ok: false, error: FILE_NOT_FOUND };
      result = "ok";
      span.setAttribute("dispand.attachment.id", file.id);
      return {
        ok: true,
        output: {
          attachmentId: file.id,
          tableId: file.tableId,
          name: file.name,
          mime: file.mime,
          size: file.size,
          content: "The file's content comes with this result.",
        },
      };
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
