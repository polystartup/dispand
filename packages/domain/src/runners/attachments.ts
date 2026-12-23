import type { FileStore } from "../data/file-store.ts";
import { attachmentForRunner } from "../data/files.ts";
import type { Db } from "../db/client.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { inScope } from "../db/scope.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import { findRunnerByToken } from "./pairing.ts";
import { fileForRunner } from "../platform/files-read.ts";

// `GET RUNNER_ATTACHMENTS_PATH/<id>`: a chat attachment the runner copies into a session's run
// folder before the message that names it reaches the CLI. Only for a live runner's token, and
// only a file of a Job with a session on that runner (`attachmentForRunner`): 404 for any other.
// 403 with the sentence while the install refuses the runner's organization.

const traces = tracer("runners");

/** Answers one request for a chat attachment. */
export async function handleRunnerAttachment(request: Request, app: { db: Db; files: FileStore }, id: string): Promise<Response> {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const runner = token && token.length <= 256 ? await findRunnerByToken(app.db, token) : null;
  if (!runner) return Response.json({ error: "Unknown runner" }, { status: 401 });
  return inScope(runner.scope, () =>
    inSpan(traces, "runner.attachment", { "dispand.runner.id": runner.id }, errorKind, async () => {
      // Before the file is looked up; as a refusal of this download, not of the runner's token.
      const refused = organizationRefusal(app.db, runner.scope.organizationId, "request");
      if (refused) return Response.json({ error: refused.message }, { status: 403, headers: { "cache-control": "no-store" } });
      try {
        // `session`: a file its agent read (`files.fetch`), checked against that session's Job; else a chat message's.
        const session = new URL(request.url).searchParams.get("session");
        const valid = /^[A-Za-z0-9_-]{1,64}$/.test(id) && (session === null || /^[A-Za-z0-9_-]{1,64}$/.test(session));
        const file = !valid
          ? null
          : session === null
            ? await attachmentForRunner(app.db, app.files, runner.id, id)
            : await fileForRunner(app.db, app.files, runner.id, session, id);
        if (!file) return Response.json({ error: "Not found" }, { status: 404 });
        return new Response(file.body, {
          headers: { "content-type": "application/octet-stream", "content-length": String(file.size), "cache-control": "no-store" },
        });
      } catch (err) {
        logError("runner attachment not served", err, { ref: id });
        return Response.json({ error: "Not served" }, { status: 500 });
      }
    }),
  );
}
