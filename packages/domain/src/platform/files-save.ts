import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { basename } from "node:path";
import { MAX_FILE_BYTES, RunFilePath } from "@dispand/runner-protocol";
import { storeJobFiles } from "../data/files.ts";
import { messages, stepRuns } from "../db/schema.ts";
import { messageView } from "../engine/views.ts";
import { newId } from "../ids.ts";
import type { FileRef } from "../messages/record-result.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { FILE_NOT_FOUND, fileFromRunner, readableFiles } from "./files-read.ts";
import { rightsOf } from "./rights.ts";

// `files_save`: a Job hands a file over in its chat. A new file (a name and text) becomes an attachment of the Job,
// within its limits (`storeJobFiles`); a file of the Job's own it may still read (`readableFiles`) is handed as it is. The chat gets a tool
// message carrying the file (`messages.files`): whoever may read the run may download it (`openAttachment`), the sweep
// keeps it while the message lasts, and only this tool writes a tool message with files.

const traces = tracer("files");
const counts = meter("files");

export const SaveFileInput = z.strictObject({
  name: z.string().min(1).max(255).optional(),
  text: z.string().max(MAX_FILE_BYTES).optional(),
  attachmentId: z.string().min(1).max(64).optional(),
  path: RunFilePath.optional(),
});
type Save = z.infer<typeof SaveFileInput>;

export const SAVE_FILE_DESCRIPTION =
  "Hands a file over to the person in this chat, as a file they can download. Either give a name with its extension and the file's whole text (CSV, Markdown, HTML, JSON, plain text...), or the attachment id (att_…) of a file this Job already holds, such as one a tool returned to it. On Claude Code or Codex, give instead the path of a file in your working folder, relative to it (such as out/report.pdf). Its result gives the file's attachment id, which you can also put in a Files cell.";

const ONE_OF = "Give either a name and text, an attachment id, or a path in your working folder.";

/** Its Audit row's details: the file's id and size, and its table when it is a table's, never its name or content. */
export const saveFileDetails = (_input: unknown, output: unknown) => {
  const saved = output as { attachmentId: string; size: number; tableId: string | null } | undefined;
  return saved ? { attachmentId: saved.attachmentId, bytes: saved.size, ...(saved.tableId ? { tableId: saved.tableId } : {}) } : {};
};

/** The file to hand over: a new one stored for the Job, or one it may read; a refusal's words otherwise. */
async function fileToHand(app: PlatformApp, job: JobIdentity, input: Save) {
  const given = [input.attachmentId, input.path, input.name ?? input.text].filter((v) => v !== undefined).length;
  if (given !== 1) return { error: ONE_OF, result: "invalid" };
  if (input.attachmentId !== undefined) {
    const rights = await rightsOf(app.db, job);
    // Only the Job's own (a table may have taken it since): the sweep keeps a file a message of its own Job carries.
    const [file] = rights ? (await readableFiles(app.db, job, rights, [input.attachmentId])).filter((f) => f.jobId === job.runId) : [];
    if (!file) return { error: FILE_NOT_FOUND, result: "not-found" };
    return { file: { id: file.id, name: file.name, size: file.size, image: file.mime.startsWith("image/"), tableId: file.tableId } };
  }
  let name: string, bytes: Buffer;
  if (input.path !== undefined) {
    const sent = await fileFromRunner(app, job.runId, input.path);
    if (!("bytes" in sent)) return { error: sent.error, result: sent.result };
    [name, bytes] = [basename(input.path), sent.bytes];
  } else {
    if (input.name === undefined || input.text === undefined) return { error: ONE_OF, result: "invalid" };
    [name, bytes] = [input.name, Buffer.from(input.text)];
  }
  if (bytes.length > MAX_FILE_BYTES) return { error: `A file holds at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`, result: "refused" };
  const stored = await storeJobFiles(app.db, app.files, job, [{ name, bytes }]);
  if (!Array.isArray(stored)) return { error: stored.text.replace("in this result were", "was"), result: "refused" };
  const row = stored[0]!;
  return { file: { id: row.id, name: row.name, size: row.size, image: row.image, tableId: null } };
}

export function saveFile(app: PlatformApp, job: JobIdentity, input: Save): Promise<ToolResult> {
  return traces.startActiveSpan("files.save", { attributes: { "dispand.job.id": job.runId } }, async (span): Promise<ToolResult> => {
    let result = "failed";
    try {
      const found = await fileToHand(app, job, input);
      if (!found.file) {
        result = found.result;
        return { ok: false, error: found.error };
      }
      const { file } = found;
      const ref: FileRef = { kind: "file", attachmentId: file.id, name: file.name, size: file.size };
      const message = await app.db.transaction(async (tx) => {
        // The Job's step: the one whose session calls.
        const [step] = await tx
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, job.runId), isNotNull(stepRuns.sessionId)))
          .limit(1);
        const [row] = await tx
          .insert(messages)
          .values({
            id: newId("msg"),
            ownerId: job.ownerId,
            runId: job.runId,
            stepRunId: step?.id ?? null,
            role: "tool",
            text: "files_save",
            files: [{ id: file.id, name: file.name, ...(file.image ? { image: true } : {}) }],
            result: ref,
          })
          .returning();
        return row!;
      });
      result = "ok";
      span.setAttribute("dispand.attachment.id", file.id);
      app.engine.settled([{ type: "message", message: messageView(message) }]);
      return { ok: true, output: { attachmentId: file.id, name: file.name, size: file.size, tableId: file.tableId } };
    } catch (err) {
      recordError(span, "failed");
      throw err;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
      counts.counter("dispand.files.saved").add(1, { "dispand.result": result });
    }
  });
}
