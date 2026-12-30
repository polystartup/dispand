import type { AuditEntry } from "../audit/record.ts";
import { recordAuditAfter } from "../audit/record.ts";
import { inScope } from "../db/scope.ts";
import { errorKind, logError } from "../log.ts";
import { inJobTrace, inSpan, meter, tracer } from "../telemetry/index.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import type { PlatformApp } from "./call.ts";
import { readableFiles, readFileDetails } from "./files-read.ts";
import { jobOfRequest } from "./mcp.ts";
import { rightsOf } from "./rights.ts";
import { heldWhereItRuns } from "../runners/serves.ts";

// `GET JOB_FILES_PATH/<id>`: a Job file the runner's MCP proxy hands to a plugin tool, for a `file:att_…` the agent gave
// as one of the call's arguments. The Job's token is the Job: only a file it may read now (`readableFiles`), and only
// for a Job allowed `files_read` (the same rule as `fileForRunner`), else 404, as for an id that names nothing. Each
// file served is the Audit row of a `files_read` call (`readFileDetails`): it leaves Dispand on that right, and the row
// holds its id and size, never its name or content.

const traces = tracer("files");
const counts = meter("files");
const ID = /^att_[A-Za-z0-9_-]{1,60}$/;

/** Answers one request for a Job file to hand to a plugin tool. */
export async function handleJobFileGive(request: Request, app: PlatformApp, id: string): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
  const found = await jobOfRequest(request, app);
  if (found instanceof Response) return found;
  const { job } = found;
  const refused = organizationRefusal(app.db, job.scope.organizationId, "job_call");
  if (refused) return Response.json({ error: refused.message }, { status: 403, headers: { "cache-control": "no-store" } });
  return inScope(job.scope, () =>
    inJobTrace(job, () =>
      inSpan(traces, "files.give", { "dispand.job.id": job.runId }, errorKind, async () => {
        let result = "not-found";
        try {
          const rights = ID.test(id) ? await rightsOf(app.db, job) : null;
          // `allowed(FILES_READ, rights)`, as `fileForRunner` reads it (no import cycle with `tools.ts`).
          const may = rights && (rights.only ? rights.only.includes("files_read") : !rights.stem);
          const [file] = may ? await readableFiles(app.db, job, rights, [id]) : [];
          // Nor to a runner the run is on whose registrant may not open what it holds now (`runners/serves.ts`).
          const held = file && (await heldWhereItRuns(app.db, job.runId, job.runners));
          const body = held && (await app.files.stream(file.ownerId, file.id));
          if (!file || !body) return Response.json({ error: "Not found" }, { status: 404, headers: { "cache-control": "no-store" } });
          result = "ok";
          await recordAuditAfter(app.db, giveEntry(job, file));
          return new Response(body, {
            // Its name for the copy the plugin reads, URI-encoded: the runner makes it a safe one (`file-args.ts` `safeName`).
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(file.size),
              "cache-control": "no-store",
              "x-dispand-file-name": encodeURIComponent(file.name),
            },
          });
        } catch (err) {
          result = "error";
          logError("job file not given to a tool", err, { ref: job.runId });
          return Response.json({ error: "Not served" }, { status: 500 });
        } finally {
          // Counted with `files_read`, as its Audit row is: "plugin" is a file handed to a plugin tool.
          counts.counter("dispand.files.read").add(1, { "dispand.result": result === "ok" ? "plugin" : result });
        }
      }),
    ),
  );
}

function giveEntry(job: { ownerId: string; runId: string; agentId: string }, file: { id: string; size: number; tableId: string | null }): AuditEntry {
  return {
    ownerId: job.ownerId,
    actor: { type: "job", runId: job.runId },
    agentId: job.agentId,
    jobId: job.runId,
    action: "platform.call",
    resource: file.tableId ? { type: "table", id: file.tableId } : { type: "job", id: job.runId },
    result: "ok",
    details: { tool: "files_read", ...readFileDetails(undefined, { attachmentId: file.id, tableId: file.tableId, size: file.size }) },
  };
}
