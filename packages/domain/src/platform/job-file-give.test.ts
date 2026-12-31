import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { attachments, audit, runners, runs, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { handleJobFileGive } from "./job-file-give.ts";
import { handleJobFiles } from "./job-files.ts";
import { jobTokenOf } from "./token.ts";

const PDF = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n");

/** Two Jobs of a CLI agent; the first holds a file a runner tool returned. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
    return { runId, token: jobTokenOf(context.secrets, run!)! };
  };
  const [a, b] = [await job(), await job()];
  const kept = await handleJobFiles(
    new Request("https://dispand.test/mcp/job/files", {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" },
      body: JSON.stringify({ files: [{ name: "invoice.pdf", base64: PDF.toString("base64") }] }),
    }),
    context,
  );
  expect(kept.status).toBe(200);
  const [file] = await context.db.select().from(attachments).where(eq(attachments.jobId, a.runId));
  const give = (id: string, token: string, method = "GET") =>
    handleJobFileGive(new Request(`https://dispand.test/mcp/job/files/${id}`, { method, headers: { authorization: `Bearer ${token}` } }), context, id);
  return { context, runnerId, a, b, file: file!, give };
}

test("a Job's own file is handed over by its token, with the Audit row of a files_read naming only its id and size", async () => {
  const s = await setup();
  const res = await s.give(s.file.id, s.a.token);
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(PDF);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, s.a.runId), eq(audit.action, "platform.call")));
  expect(rows).toMatchObject([
    { result: "ok", resourceType: "job", resourceId: s.a.runId, details: { tool: "files_read", attachmentId: s.file.id, bytes: PDF.length } },
  ]);
  expect(JSON.stringify(rows[0]!.details)).not.toContain("invoice");
});

test("no file goes to a runner whose registrant can't hold the run: one that read a managers-only table, its registrant gone", async () => {
  const s = await setup();
  const { db } = s.context;
  // The Job's own step: its trigger's, on no runner, is a row of the run too.
  const [step] = await db
    .select({ runnerId: stepRuns.runnerId })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, s.a.runId), eq(stepRuns.nodeId, "job")));
  expect(step?.runnerId).toBe(s.runnerId);
  await db.update(runs).set({ managersOnly: true }).where(eq(runs.id, s.a.runId));
  expect((await s.give(s.file.id, s.a.token)).status).toBe(200);
  await db.update(runners).set({ ownerId: null }).where(eq(runners.id, s.runnerId));
  expect((await s.give(s.file.id, s.a.token)).status).toBe(404);
});

test("another Job's file, an id that names nothing, a malformed id, a bad token or another method get nothing", async () => {
  const s = await setup();
  expect((await s.give(s.file.id, s.b.token)).status).toBe(404);
  expect((await s.give("att_nothing", s.a.token)).status).toBe(404);
  expect((await s.give("../etc/passwd", s.a.token)).status).toBe(404);
  expect((await s.give(s.file.id, "not-a-token")).status).toBe(401);
  expect((await s.give(s.file.id, s.a.token, "POST")).status).toBe(405);
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "platform.call"))).toEqual([]);
});
