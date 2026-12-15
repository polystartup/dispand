import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { ID } from "@dispand/runner-protocol";
import { messages, runs, stepRuns } from "../db/schema.ts";
import { messageView } from "../engine/views.ts";
import { newId } from "../ids.ts";
import type { JobRef } from "../messages/record-result.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";

// `jobs_show`: a Job shows another Job in its chat, as a card that follows that Job as it goes.
// The chat gets a tool message whose result is the Job's id only: what it shows is read by each
// reader through `runs.get` and `runs.stream`, which refuse a run they may not read. Only this
// tool writes such a reference: an MCP or native tool's result shaped like one stays plain text.

const traces = tracer("jobs");
const counts = meter("jobs");

export const ShowInput = z.object({ id: z.string().min(1).max(ID) });

export const SHOW_DESCRIPTION =
  "Shows a Job in the chat, by its id (from jobs_list or jobs_get), as a card that shows how the Job goes as it goes, until it ends. Show a Job you talk about, rather than describing its status in words that will soon be out of date.";

/** The same answer for every Job it may not show, so a Job learns nothing about what it can't read. */
const NOT_FOUND = "Not found: id names no Job you may read";

export function showJob(app: PlatformApp, job: JobIdentity, input: z.infer<typeof ShowInput>): Promise<ToolResult> {
  return traces.startActiveSpan("jobs.show", { attributes: { "dispand.job.id": job.runId } }, async (span): Promise<ToolResult> => {
    try {
      const made = await app.db.transaction(async (tx) => {
        // What this Job may read (`readableRun`): a conversation, its person's others with its agent too; a consulted one or one in none, no conversation.
        const [shown] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, input.id), eq(runs.source, "agent"), readableRun({ db: tx, ownerId: job.ownerId, job })));
        if (!shown) return null;
        // The Job's step: the one whose session calls.
        const [step] = await tx
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, job.runId), isNotNull(stepRuns.sessionId)))
          .limit(1);
        const result: JobRef = { kind: "job", runId: shown.id };
        const [message] = await tx
          .insert(messages)
          .values({ id: newId("msg"), ownerId: job.ownerId, runId: job.runId, stepRunId: step!.id, role: "tool", text: "jobs_show", result })
          .returning();
        return message!;
      });
      span.setAttribute("dispand.result", made ? "ok" : "not-found");
      counts.counter("dispand.jobs.shown").add(1, { "dispand.result": made ? "ok" : "not-found" });
      if (!made) return { ok: false, error: NOT_FOUND };
      app.engine.settled([{ type: "message", message: messageView(made) }]);
      return { ok: true, output: { id: input.id } };
    } catch (err) {
      span.setAttribute("dispand.result", "failed");
      counts.counter("dispand.jobs.shown").add(1, { "dispand.result": "failed" });
      recordError(span, "failed");
      throw err;
    } finally {
      span.end();
    }
  });
}
