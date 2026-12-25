import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { MAX_JOB_FILES, openAttachment } from "../data/files.ts";
import { attachments, audit, messages, runs } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { ALL_TOOLS, callPlatformTool, type JobIdentity } from "./call.ts";
import { agentRights } from "./rights.ts";
import { allowed } from "./tools.ts";

// `files_save`: a Job hands a file over in its chat, a new one (a name and text) or one it may read. The chat gets a
// message carrying it, and whoever may read the run downloads it; any file it may not read is one that doesn't exist.

/** An agent with Work on data on "Invoices" (not "Payroll"), and Jobs of it: from a button, or a person's chat. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const table = await call(router.tables.create, { name: "Invoices" }, { context });
  const other = await call(router.tables.create, { name: "Payroll" }, { context });
  const upload = async (tableId: string, name: string, text: string) =>
    (await call(router.files.upload, { tableId, file: new File([text], name) }, { context })).id;
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: [table.id] },
    { context },
  );
  const trigger = async (placement: "button" | "chat") =>
    call(router.triggers.create, { agentId: agent.id, name: placement, instructions: "Go.", config: { kind: "manual", placement } }, { context });
  const button = await trigger("button");
  const chat = await trigger("chat");
  const job = async (triggerId = button.id, as = context) => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: as });
    const [run] = await context.db.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
    return { runId, ownerId: run!.ownerId!, workspaceId: context.workspaceId, agentId: agent.id };
  };
  const save = (identity: JobIdentity, input: Record<string, string>) => callPlatformTool(context, identity, "files_save", input);
  return { context, harness, table, other, upload, job, chat, save };
}

test("a name and text become a file of the Job, handed over in its chat, its Audit row holding its id and size only, and its page counting it", async () => {
  const s = await setup();
  const job = await s.job();
  const result = await s.save(job, { name: "report.csv", text: "a,b\n1,2\n" });
  expect(result).toMatchObject({ ok: true, output: { name: "report.csv", size: 8, tableId: null } });
  const id = (result as { output: { attachmentId: string } }).output.attachmentId;
  const [file] = await s.context.db.select().from(attachments).where(eq(attachments.id, id));
  expect(file).toMatchObject({ jobId: job.runId, tableId: null, name: "report.csv", size: 8, image: false });
  const [message] = await s.context.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, job.runId), eq(messages.role, "tool")));
  expect(message).toMatchObject({
    text: "files_save",
    files: [{ id, name: "report.csv" }],
    result: { kind: "file", attachmentId: id, name: "report.csv", size: 8 },
  });
  const [row] = await s.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.jobId, job.runId), eq(audit.action, "platform.call")));
  expect(row!.details).toEqual({ tool: "files_save", attachmentId: id, bytes: 8 });
  // Its page counts it, so it never says it changed nothing.
  expect(await call(router.jobs.did, { runId: job.runId }, { context: s.context })).toMatchObject({ handed: 1, changed: true });
  const opened = await openAttachment(s.context.db, s.context.files, s.context.ownerId, id);
  expect(await new Response(opened!.body).text()).toBe("a,b\n1,2\n");
});

test("a file of the Job's own is handed as it is, a table's taking it since; any other file, or none: the same words", async () => {
  const s = await setup();
  const job = await s.job();
  const earlier = await s.job();
  const file = async (jobId: string, tableId: string | null = null) => {
    const id = newId("att");
    await s.context.db
      .insert(attachments)
      .values({ id, workspaceId: s.context.workspaceId, ownerId: s.context.ownerId, jobId, tableId, name: "a.txt", mime: "text/plain", size: 1, image: false });
    return id;
  };
  const mine = await file(job.runId);
  expect(await s.save(job, { attachmentId: mine })).toMatchObject({ ok: true, output: { attachmentId: mine, tableId: null } });
  // Its own file a table of its own took: handed, its table named in the Audit; the sweep keeps it while the message lasts.
  const taken = await file(job.runId, s.table.id);
  expect(await s.save(job, { attachmentId: taken })).toMatchObject({ ok: true, output: { attachmentId: taken, tableId: s.table.id } });
  // A table's file it may read but didn't make, another table's, another Job's.
  const table = await s.upload(s.table.id, "invoice.txt", "Total: 120");
  const outside = await s.upload(s.other.id, "salaries.txt", "secret");
  const theirs = await file(earlier.runId);
  for (const attachmentId of [table, outside, theirs, "att_nothing"]) expect(await s.save(job, { attachmentId })).toEqual({ ok: false, error: "Not found" });
  expect(await s.save(job, { name: "a.txt" })).toEqual({
    ok: false,
    error: "Give either a name and text, an attachment id, or a path in your working folder.",
  });
  expect(await s.save(job, { name: "a.txt", text: "x", attachmentId: mine })).toEqual({
    ok: false,
    error: "Give either a name and text, an attachment id, or a path in your working folder.",
  });
  expect(
    await s.context.db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, job.runId), eq(messages.role, "tool"))),
  ).toHaveLength(2);
});

test("a Job past its files keeps none, and is told why", async () => {
  const s = await setup();
  const job = await s.job();
  await s.context.db.insert(attachments).values(
    Array.from({ length: MAX_JOB_FILES }, (_, i) => ({
      id: `att_full_${i}`,
      workspaceId: s.context.workspaceId,
      ownerId: s.context.ownerId,
      jobId: job.runId,
      name: "x.txt",
      mime: "text/plain",
      size: 1,
      image: false,
    })),
  );
  expect(await s.save(job, { name: "one-more.txt", text: "x" })).toEqual({
    ok: false,
    error: `None of the files was kept: this Job already keeps ${MAX_JOB_FILES} files, and a Job keeps at most ${MAX_JOB_FILES}.`,
  });
});

test("whoever may read the run downloads the file; one made in a person's private chat stays theirs until shared", async () => {
  const s = await setup();
  const [mia] = await Promise.all([personContext(s.context, "user_mia", "member"), personContext(s.context, "user_bob", "member")]);
  const open = (userId: string, id: string) => openAttachment(s.context.db, s.context.files, userId, id);
  const idOf = (r: unknown) => (r as { output: { attachmentId: string } }).output.attachmentId;
  const button = idOf(await s.save(await s.job(), { name: "team.txt", text: "for all" }));
  expect(await open("user_bob", button)).not.toBeNull();
  const chat = await s.job(s.chat.id, mia);
  const hers = idOf(await s.save(chat, { name: "mine.txt", text: "for Mia" }));
  expect(await open("user_mia", hers)).not.toBeNull();
  for (const userId of ["user_bob", s.context.ownerId]) expect(await open(userId, hers)).toBeNull();
  await call(router.runs.share, { runId: chat.runId, version: 0 }, { context: mia });
  expect(await open("user_bob", hers)).not.toBeNull();
});

test("Stem has no files_save, so neither has a connected AI app", async () => {
  const s = await setup();
  const stem = await ensureAssistant(s.context.db, s.context.ownerId, s.harness.id, s.context.workspaceId);
  const rights = (await agentRights(s.context.db, stem.agentId))!;
  expect(ALL_TOOLS.filter((t) => allowed(t, rights)).map((t) => t.name)).not.toContain("files_save");
});
