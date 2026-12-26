import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import type { ChatItem } from "../cloud/model-client.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { attachments, audit, messages, runs } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { MAX_FILE_INPUT_BYTES } from "../cloud/model-client.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, runEnded, stopsBeforeEmptied } from "../runners/test-support.ts";
import type { Bundle } from "./bundles.ts";
import { platformToolCaller } from "./cloud.ts";
import { agentRights } from "./rights.ts";
import { ALL_TOOLS } from "./call.ts";
import { allowed } from "./tools.ts";

// `files_read`: a cloud agent reads a file of a table it works on, or of its own Job, and the model calls after it
// carry its bytes. Any other file is answered as an id that names nothing, and the right is read again at every call.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

/** A model turn that reads the file `ids[key]` names when the turn comes. */
const read =
  (ids: Record<string, string>, key: string): Script =>
  () => ({ toolCalls: [{ id: `call_${key}`, name: "files_read", args: { attachmentId: ids[key] } }] });

/** A cloud agent with `bundles` on "Invoices" (not "Payroll"), whose Jobs answer with `script`. */
async function setup(bundles: Bundle[], script: (ids: Record<string, string>) => Script[]) {
  const base = await ownerContext();
  const ids: Record<string, string> = {};
  const model = fakeModel(...script(ids));
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, {
    tools: platformToolCaller(() => context),
    client: model.client,
    files: base.files,
  });
  stopsBeforeEmptied(() => engine.stop());
  const context = { ...base, engine };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const table = await call(router.tables.create, { name: "Invoices" }, { context });
  const other = await call(router.tables.create, { name: "Payroll" }, { context });
  const upload = async (tableId: string, name: string, bytes: Uint8Array<ArrayBuffer> | string) =>
    (await call(router.files.upload, { tableId, file: new File([bytes], name) }, { context })).id;
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles, dataTables: [table.id] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Read.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const run = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    expect((await runEnded(engine, runId)).status).toBe("succeeded");
    return runId;
  };
  /** A file of `jobId`'s (or of no Job and no table: one held for a chat message). */
  const jobFile = async (jobId: string | null) => {
    const id = newId("att");
    await context.db
      .insert(attachments)
      .values({ id, workspaceId: context.workspaceId, ownerId: context.ownerId, jobId, name: "note.txt", mime: "text/plain", size: 5, image: false });
    await context.files.put(context.ownerId, id, Buffer.from("hello"));
    return id;
  };
  return { context, ids, model, table, other, upload, agent, harness, run, jobFile };
}

/** The tool items the model was sent at its call `n`. */
const toolItems = (model: ReturnType<typeof fakeModel>, n: number) =>
  model.inputs[n]!.items.filter((i): i is Extract<ChatItem, { role: "tool" }> => i.role === "tool");

test("a file in a table the agent works on reaches the next model call, and its Audit row holds its id and size only", async () => {
  const s = await setup(["data"], (ids) => [read(ids, "file"), say("It's an invoice.")]);
  s.ids.file = await s.upload(s.table.id, "invoice.png", PNG);
  const runId = await s.run();
  const [item] = toolItems(s.model, 1);
  expect(item!.isError).toBe(false);
  expect(JSON.parse(item!.result)).toMatchObject({ attachmentId: s.ids.file, name: "invoice.png", size: PNG.length });
  expect(item!.files).toEqual([{ id: s.ids.file, name: "invoice.png", bytes: expect.any(Uint8Array) }]);
  expect(new Uint8Array(item!.files![0]!.bytes!)).toEqual(PNG);
  const [row] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "platform.call")));
  expect(row!.result).toBe("ok");
  expect(row!.details).toEqual({ tool: "files_read", tableId: s.table.id, attachmentId: s.ids.file, bytes: PNG.length });
});

test("a Job reads a file of its own", async () => {
  const s = await setup([], (ids) => [
    async () => {
      // A file a tool gave this Job, as `keepJobFiles` keeps it.
      const [running] = await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.status, "running"));
      ids.own = await s.jobFile(running!.id);
      return read(ids, "own")({} as never);
    },
    say("Read."),
  ]);
  await s.run();
  const [item] = toolItems(s.model, 1);
  expect(item!.isError).toBe(false);
  expect(Buffer.from(item!.files![0]!.bytes!).toString()).toBe("hello");
});

test("a Job reads a file a message of its own carries, even once a table outside its agent's took it", async () => {
  const s = await setup([], (ids) => [
    async () => {
      const [running] = await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.status, "running"));
      for (const key of ["carried", "taken"]) {
        ids[key] = await s.jobFile(running!.id);
        await s.context.db.update(attachments).set({ tableId: s.other.id }).where(eq(attachments.id, ids[key]));
      }
      const file = { id: ids.carried!, name: "note.txt" };
      await s.context.db.insert(messages).values({
        id: newId("msg"),
        workspaceId: s.context.workspaceId,
        ownerId: s.context.ownerId,
        runId: running!.id,
        role: "user",
        text: "Read",
        files: [file],
      } as typeof messages.$inferInsert);
      return read(ids, "carried")({} as never);
    },
    read(ids, "taken"),
    say("Done."),
  ]);
  await s.run();
  // No message carries the second: only the table that took it gives it.
  expect(toolItems(s.model, 2).map((i) => i.isError)).toEqual([false, true]);
});

test("a file of a table outside the agent's, of another Job, held for a chat, or no file at all: the same words", async () => {
  const cases = ["outside", "otherJob", "held", "missing"];
  const s = await setup(["data"], (ids) => [say("First."), ...cases.map((key) => read(ids, key)), say("Done.")]);
  const earlier = await s.run();
  s.ids.outside = await s.upload(s.other.id, "salaries.txt", "secret");
  // An earlier Job's file: a private conversation's chat file is one too.
  s.ids.otherJob = await s.jobFile(earlier);
  s.ids.held = await s.jobFile(null);
  s.ids.missing = "att_nothing";
  await s.run();
  const items = toolItems(s.model, cases.length + 1);
  expect(items.map((i) => [i.result, i.isError, i.files])).toEqual(cases.map(() => ["Not found", true, undefined]));
});

test("without Work on data, a table's file is refused as if it weren't there", async () => {
  const s = await setup([], (ids) => [read(ids, "file"), say("Done.")]);
  s.ids.file = await s.upload(s.table.id, "invoice.png", PNG);
  await s.run();
  expect(toolItems(s.model, 1).map((i) => [i.result, i.isError])).toEqual([["Not found", true]]);
});

test("the right is read at every model call: once the agent loses the table, the file is no longer sent", async () => {
  const s = await setup(["data"], (ids) => [
    read(ids, "file"),
    async () => {
      await call(
        router.agents.update,
        { id: s.agent.id, name: "Clerk", harnessId: s.harness.id, systemPrompt: "", dataTables: [s.other.id] },
        { context: s.context },
      );
      return { toolCalls: [{ id: "call_list", name: "tables_list", args: {} }] };
    },
    say("Done."),
  ]);
  s.ids.file = await s.upload(s.table.id, "invoice.png", PNG);
  await s.run();
  expect(toolItems(s.model, 1)[0]!.files![0]!.bytes).toBeDefined();
  // Still named in the transcript, its bytes no longer read.
  expect(toolItems(s.model, 2)[0]!.files).toEqual([{ id: s.ids.file, name: "invoice.png" }]);
});

test("Stem has no files_read, so neither has a connected AI app", async () => {
  const s = await setup(["data"], () => []);
  const stem = await ensureAssistant(s.context.db, s.context.ownerId, s.harness.id, s.context.workspaceId);
  const names = async (agentId: string) => {
    const rights = (await agentRights(s.context.db, agentId))!;
    return ALL_TOOLS.filter((t) => allowed(t, rights)).map((t) => t.name);
  };
  expect(await names(stem.agentId)).not.toContain("files_read");
  expect(await names(s.agent.id)).toContain("files_read");
});

test("a call loads only the newest files it can carry: older ones are left out unread, however many the Job read", async () => {
  const keys = ["a", "b", "c"];
  const s = await setup(["data"], (ids) => [...keys.map((k) => read(ids, k)), say("Done.")]);
  // Each stored as just under half of what a call carries: only the two read last fit.
  for (const k of keys) {
    const id = newId("att");
    await s.context.db.insert(attachments).values({
      id,
      workspaceId: s.context.workspaceId,
      ownerId: s.context.ownerId,
      tableId: s.table.id,
      name: `${k}.txt`,
      mime: "text/plain",
      size: Math.floor(MAX_FILE_INPUT_BYTES / 2) - 1,
      image: false,
    });
    await s.context.files.put(s.context.ownerId, id, Buffer.from(k));
    s.ids[k] = id;
  }
  await s.run();
  expect(toolItems(s.model, 3).map((i) => [i.files![0]!.name, i.files![0]!.omitted ?? false, !!i.files![0]!.bytes])).toEqual([
    ["a.txt", true, false],
    ["b.txt", false, true],
    ["c.txt", false, true],
  ]);
});
