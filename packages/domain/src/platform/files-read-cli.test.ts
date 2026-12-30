import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { agents, attachments, runners, runs, stepRuns } from "../db/schema.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { handleRunnerAttachment } from "../runners/attachments.ts";
import { RunnerRequestFailed } from "../runners/hub.ts";
import { asCli, liveSession, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { cellText, docx, ole, wordP, xlsx, zipOf } from "../cloud/test-office.ts";
import { callPlatformTool } from "./call.ts";

// `files_read` on Claude Code or Codex: the Job's runner copies the file into the session's run folder, fetching it as
// that session, and Dispand serves that fetch only for a file the session's Job may read now.

/** A Claude Code agent with Work on data on "Invoices" (not "Payroll"), and a Job of it holding session `ses_cli` on the runner. */
async function setup() {
  const context = await ownerContext();
  const { runnerId, token } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: 58 }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const table = await call(router.tables.create, { name: "Invoices" }, { context });
  const other = await call(router.tables.create, { name: "Payroll" }, { context });
  const upload = async (tableId: string, name: string, text: string | Buffer) =>
    (await call(router.files.upload, { tableId, file: new File([typeof text === "string" ? text : new Uint8Array(text)], name) }, { context })).id;
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: [table.id] },
    { context },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Read.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job = async (sessionId: string) => {
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    await context.db
      .update(stepRuns)
      .set({ sessionId, runnerId, startedAt: new Date() })
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
    return { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
  };
  const fetched = vi.spyOn(context.hub, "fetchFiles").mockImplementation(async (_runner, msg) => ({ type: "files.fetched", requestId: msg.requestId }));
  /** The runner's fetch of `id` as session `session`. */
  const fetch = (id: string, session: string, bearer = token) =>
    handleRunnerAttachment(
      new Request(`https://dispand.test/runner/attachments/${id}?session=${session}`, { headers: { authorization: `Bearer ${bearer}` } }),
      context,
      id,
    );
  return { context, runnerId, harness, table, other, upload, job, fetched, fetch };
}

test("on a CLI, the runner is asked to copy the file into the session's folder, and the agent gets its path", async () => {
  const s = await setup();
  const job = await s.job("ses_cli");
  const id = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  const result = await callPlatformTool(s.context, job, "files_read", { attachmentId: id });
  const path = `.dispand/attachments/${id}/file.txt`;
  expect(result).toMatchObject({ ok: true, output: { attachmentId: id, path, content: `The file is at ${path} in your working folder, read-only.` } });
  expect(s.fetched).toHaveBeenCalledWith(
    s.runnerId,
    expect.objectContaining({ type: "files.fetch", sessionId: "ses_cli", files: [{ attachmentId: id, path }] }),
  );
});

test("on a CLI, a Word or Excel file's text comes in the result beside its path, cut like a model call's", async () => {
  const s = await setup();
  const job = await s.job("ses_cli");
  const content = async (name: string, bytes: Buffer) => {
    const id = await s.upload(s.table.id, name, bytes);
    const result = await callPlatformTool(s.context, job, "files_read", { attachmentId: id });
    const { path, content } = (result as unknown as { output: { path: string; content: string } }).output;
    const said = `The file is at ${path} in your working folder, read-only.`;
    expect(content.startsWith(said)).toBe(true);
    return content.slice(said.length);
  };
  const sheet = xlsx([["Invoices", `<row r="1">${cellText("Acme")}<c><v>120</v></c></row>`]]);
  expect(await content("invoices.xlsx", sheet)).toBe("\n\nThe attached file “invoices.xlsx” (Excel workbook):\nSheet: Invoices\nAcme\t120\n");
  const long = await content("long.docx", docx(wordP("x".repeat(100_004))));
  expect(long.endsWith("x\n\n[Cut here: the file goes on for 5 more characters, past what one model call takes.]")).toBe(true);
  expect(await content("locked.xlsx", ole(true))).toBe("\n\nThe attached file “locked.xlsx” can't be read: it is protected by a password.");
  // Neither: its path alone, as before.
  expect(await content("old.xls", ole(false))).toBe("");
  expect(await content("source.zip", zipOf({ "a.txt": "hi" }))).toBe("");
});

test("a file outside the Job's reach is refused before any runner is asked", async () => {
  const s = await setup();
  const job = await s.job("ses_cli");
  const id = await s.upload(s.other.id, "salaries.txt", "secret");
  expect(await callPlatformTool(s.context, job, "files_read", { attachmentId: id })).toEqual({ ok: false, error: "Not found" });
  expect(s.fetched).not.toHaveBeenCalled();
});

test("a runner too old for files.fetch, one that says why not, or one offline: the agent is told, nothing is said found", async () => {
  const s = await setup();
  const job = await s.job("ses_cli");
  const id = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  s.fetched.mockResolvedValueOnce({ type: "files.fetched", requestId: "q", error: "This session isn't running on its runner any more." });
  expect(await callPlatformTool(s.context, job, "files_read", { attachmentId: id })).toEqual({
    ok: false,
    error: "This session isn't running on its runner any more.",
  });
  s.fetched.mockRejectedValueOnce(new RunnerRequestFailed("runner offline"));
  expect(await callPlatformTool(s.context, job, "files_read", { attachmentId: id })).toEqual({
    ok: false,
    error: "The runner couldn't be reached: try again in a moment.",
  });
  await s.context.db.update(runners).set({ protocolVersion: 53 }).where(eq(runners.id, s.runnerId));
  expect(await callPlatformTool(s.context, job, "files_read", { attachmentId: id })).toEqual({
    ok: false,
    error: "This agent's runner is too old to receive files: ask its owner to update it.",
  });
  expect(s.fetched).toHaveBeenCalledTimes(2);
});

test("a runner whose owner can't open the Job isn't told the file's name", async () => {
  const s = await setup();
  const job = await s.job("ses_cli");
  const id = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  // The agent made private to its owner, the runner registered by a member who can't open it (`holdsRun`).
  await personContext(s.context, "sam", "member");
  await s.context.db.update(agents).set({ access: "private" }).where(eq(agents.id, job.agentId));
  await s.context.db.update(runners).set({ ownerId: "sam" }).where(eq(runners.id, s.runnerId));
  expect(await callPlatformTool(s.context, job, "files_read", { attachmentId: id })).toMatchObject({
    ok: false,
    error: expect.stringContaining("its owner can't open"),
  });
  expect(s.fetched).not.toHaveBeenCalled();
});

test("the runner's fetch as a session serves only a file that session's Job may read now", async () => {
  const s = await setup();
  await s.job("ses_cli");
  const mine = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  const outside = await s.upload(s.other.id, "salaries.txt", "secret");
  // Another Job's file, of the same agent: a session of this Job doesn't get it.
  const earlier = await s.job("ses_earlier");
  const theirs = newId("att");
  await s.context.db.insert(attachments).values({
    id: theirs,
    workspaceId: s.context.workspaceId,
    ownerId: s.context.ownerId,
    jobId: earlier.runId,
    name: "note.txt",
    mime: "text/plain",
    size: 4,
    image: false,
  });
  await s.context.files.put(s.context.ownerId, theirs, Buffer.from("mine"));
  const ok = await s.fetch(mine, "ses_cli");
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("Total: 120");
  expect((await s.fetch(outside, "ses_cli")).status).toBe(404);
  expect((await s.fetch(theirs, "ses_cli")).status).toBe(404);
  expect((await s.fetch(mine, "ses_nothing")).status).toBe(404);
  // Another runner's token, for this runner's session: nothing.
  const otherRunner = await runnerWithClis(s.context, "Laptop");
  expect((await s.fetch(mine, "ses_cli", otherRunner.token)).status).toBe(404);
});

test("Stem's session, which has no files_read, fetches no file, whatever its tables", async () => {
  const s = await setup();
  const id = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  const stem = await stemOf(s.context, s.harness.id);
  // Work on data on every table: only the missing tool keeps the file from it.
  await s.context.db
    .update(agents)
    .set({ bundles: ["data"], allTables: true })
    .where(eq(agents.id, stem.agentId));
  const session = await liveSession(s.context.db, s.context, s.runnerId, stem.agentId, "run_stem");
  await s.context.db
    .update(runs)
    .set({ snapshot: { bundles: ["data"], tables: "all", selfLearning: [] } as never })
    .where(eq(runs.id, "run_stem"));
  expect((await s.fetch(id, session)).status).toBe(404);
});
