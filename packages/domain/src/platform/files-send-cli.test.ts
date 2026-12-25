import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { attachments, runners, stepRuns } from "../db/schema.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { router } from "../rpc/router.ts";
import { RunnerRequestFailed } from "../runners/hub.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool } from "./call.ts";

// `files_save` with a path, on Claude Code or Codex: the Job's runner hands back the file at that path in its session's
// run folder (`files.send`), and it becomes a file of the Job, handed over in its chat.

/** A Claude Code agent and a Job of it holding session `ses_cli` on a runner on protocol 59. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: 59 }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: [] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Make.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  await context.db
    .update(stepRuns)
    .set({ sessionId: "ses_cli", runnerId, startedAt: new Date() })
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
  const job = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
  const sent = vi.spyOn(context.hub, "handBackFile").mockResolvedValue({ bytes: Buffer.from("a,b\n1,2\n") });
  const save = (input: Record<string, string>) => callPlatformTool(context, job, "files_save", input);
  return { context, runnerId, job, sent, save };
}

test("a path in the working folder is asked of the Job's runner for its session, and the file it hands back is the Job's", async () => {
  const s = await setup();
  const result = await s.save({ path: "out/report.csv" });
  expect(result).toMatchObject({ ok: true, output: { name: "report.csv", size: 8, tableId: null } });
  expect(s.sent).toHaveBeenCalledWith(s.runnerId, expect.objectContaining({ type: "files.send", sessionId: "ses_cli", path: "out/report.csv" }));
  const id = (result as { output: { attachmentId: string } }).output.attachmentId;
  const [file] = await s.context.db.select().from(attachments).where(eq(attachments.id, id));
  expect(file).toMatchObject({ jobId: s.job.runId, name: "report.csv", size: 8 });
  expect(Buffer.from((await s.context.files.read(s.context.ownerId, id))!).toString()).toBe("a,b\n1,2\n");
});

test("a path outside the working folder, or given with another file, is refused before any runner is asked", async () => {
  const s = await setup();
  for (const path of ["../secret", "/etc/passwd", ".dispand/runner.json", "a/./b"]) expect((await s.save({ path })).ok).toBe(false);
  expect(await s.save({ path: "a.csv", name: "a.csv", text: "x" })).toEqual({
    ok: false,
    error: "Give either a name and text, an attachment id, or a path in your working folder.",
  });
  expect(s.sent).not.toHaveBeenCalled();
});

test("a runner that says why not, one offline, one too old, or a Job on a model API: the agent is told, nothing is stored", async () => {
  const s = await setup();
  s.sent.mockResolvedValueOnce({ error: "The runner couldn't hand over the file: that path isn't a regular file." });
  expect(await s.save({ path: "out" })).toEqual({ ok: false, error: "The runner couldn't hand over the file: that path isn't a regular file." });
  s.sent.mockRejectedValueOnce(new RunnerRequestFailed("runner offline"));
  expect(await s.save({ path: "a.csv" })).toEqual({ ok: false, error: "The runner couldn't be reached: try again in a moment." });
  await s.context.db.update(runners).set({ protocolVersion: 58 }).where(eq(runners.id, s.runnerId));
  expect(await s.save({ path: "a.csv" })).toEqual({ ok: false, error: "This agent's runner is too old to hand over files: ask its owner to update it." });
  // A Job on a model API holds no session on a runner.
  await s.context.db.update(stepRuns).set({ runnerId: null }).where(eq(stepRuns.runId, s.job.runId));
  expect(await s.save({ path: "a.csv" })).toEqual({
    ok: false,
    error: "This Job has no session on a runner to hand a file from: give a name and text instead.",
  });
  expect(s.sent).toHaveBeenCalledTimes(2);
  expect(await s.context.db.select().from(attachments).where(eq(attachments.jobId, s.job.runId))).toEqual([]);
});
