import { call } from "@orpc/server";
import { eq, ne } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { agents, audit, conversationReads, memories, memoryRevisions, runs, triggers, user, workspaceMembers } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { approveAs, harnessIn, ownerContext, personContext, recordingHub } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { MAX_MEMORY_ENTRIES, memoryPlace, type MemoryTarget } from "./model.ts";
import { jobMemoryFiles, jobMemoryPrompt } from "./read.ts";

// A person's private memory with an agent (`docs/security/agents.md`): only their private conversations with it read it,
// and only they themselves on the Memory page. Every reader below tries every path to it.

/** In each field of the private entry: none may reach anyone else. */
const SECRET = "nightingale";
const entry = (path: string, text: string) => ({ path, name: `Name ${text}`, description: `About ${text}`, type: "fact", body: `Body ${text}` });
const PRIVATE = entry(`${SECRET}.md`, SECRET);
const proposal = (tool: string, input: object) => ({
  outcome: "Every agent knows it.",
  difference: "Today, none does. With this, all do.",
  items: [{ tool, input }],
});
const notFound = { ok: false, error: "Not found" };
const NOT_FOUND = { code: "NOT_FOUND" };

async function setup(selfLearning: MemoryTarget[] = ["agent", "data", "workspace"]) {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const triggersOf = async (agentId: string) => {
    const trigger = async (placement: "chat" | "button") =>
      (
        await call(
          router.triggers.create,
          { agentId, name: `My ${placement}`, instructions: "Work.", config: { kind: "manual", placement } },
          { context: agentId.startsWith("stem") ? ana : owner },
        )
      ).id;
    return { id: agentId, chat: await trigger("chat"), button: await trigger("button") };
  };
  const agentOf = async (name: string) =>
    triggersOf(
      (
        await call(
          router.agents.create,
          { name, harnessId, systemPrompt: "", bundles: ["configure", "data"], dataTables: "all", selfLearning },
          { context: owner },
        )
      ).id,
    );
  const [quill, clerk] = [await agentOf("Quill"), await agentOf("Clerk")];
  const { agentId: stem } = await ensureAssistant(db, "ana", harnessId, workspaceId);
  /** A Job `person` starts of `agent`; `in` a conversation when an agent there consulted it. */
  const start = async (person: typeof ana, agent: typeof quill, placement: "chat" | "button", conversationId?: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: agent[placement] }, { context: person });
    if (conversationId) await db.update(runs).set({ conversationId }).where(eq(runs.id, runId));
    return { runId, ownerId: person.ownerId, workspaceId, agentId: agent.id };
  };
  const tool = (job: JobIdentity, name: string, input: object = {}) => callPlatformTool(owner, job, name, input);
  const chat = await start(ana, quill, "chat");
  expect(await tool(chat, "memory_add", { scope: "person", ...PRIVATE })).toEqual({ ok: true, output: { path: PRIVATE.path } });
  const [row] = await db.select().from(memories);
  const share = (runId: string) => db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
  const runRow = async (runId: string) => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const recorded = async (job: JobIdentity) =>
    (await db.select().from(conversationReads).where(eq(conversationReads.conversationId, job.runId))).map((r) => r.source);
  return { owner, ana, bo, mia, db, workspaceId, harnessId, quill, clerk, stem, start, tool, chat, id: row!.id, row: row!, share, runRow, recorded };
}

test("private memory › a private conversation writes its person's with its agent, and their next one with it reads it, recorded", async () => {
  const s = await setup();
  expect(s.row).toMatchObject({ scope: "person", personId: "ana", agentId: s.quill.id, tableId: null });
  // Where a card of it would say it lands.
  expect(memoryPlace({ scope: "person" })).toEqual({ scope: s.row.scope });
  // Its own entry is nothing it learned elsewhere.
  expect(await s.tool(s.chat, "memory_read", { scope: "person" })).toMatchObject({ ok: true, output: { entries: 1 } });
  // A model sends an empty path for none: the index, not "no entry".
  expect(await s.tool(s.chat, "memory_read", { scope: "person", path: "" })).toMatchObject({ ok: true, output: { entries: 1 } });
  expect((await jobMemoryPrompt(s.db, await s.runRow(s.chat.runId))).elsewhere).toBe(false);
  expect(await s.recorded(s.chat)).toEqual([]);

  const next = await s.start(s.ana, s.quill, "chat");
  const { prompt, elsewhere } = await jobMemoryPrompt(s.db, await s.runRow(next.runId));
  expect(prompt).toContain(PRIVATE.body);
  expect(prompt).toContain("This conversation is private to the person you talk with.");
  expect(elsewhere).toBe(true);
  for (const input of [{}, { path: PRIVATE.path }, { path: PRIVATE.path, agentId: s.quill.id }]) {
    await s.db.delete(conversationReads);
    const read = await s.tool(next, "memory_read", { scope: "person", ...input });
    expect(JSON.stringify(read)).toContain(SECRET);
    expect(await s.recorded(next)).toEqual(["memory"]);
  }
  // It rewrites and removes it, as any entry.
  expect(await s.tool(next, "memory_update", { scope: "person", ...PRIVATE, body: "Later" })).toMatchObject({ ok: true });
  expect(await s.tool(next, "memory_remove", { scope: "person", path: PRIVATE.path })).toMatchObject({ ok: true });
  expect(await s.tool(next, "memory_read", { scope: "person" })).toEqual({ ok: true, output: { entries: 0, index: "" } });
});

test("private memory › no other Job reads it, by any path: not in its prompt, its files, a tool, or the Audit", async () => {
  const s = await setup();
  const stemChat = await s.start(s.ana, s.clerk, "chat");
  const shared = await s.start(s.ana, s.quill, "chat");
  await s.share(shared.runId);
  // What its start read, before the sharing.
  expect(await s.recorded(shared)).toEqual(["memory"]);
  await s.db.delete(conversationReads);
  const others: Record<string, JobIdentity> = {
    "the same agent, consulted by another": await s.start(s.ana, s.quill, "button", stemChat.runId),
    "the same agent, consulted from the conversation that wrote it": await s.start(s.ana, s.quill, "button", s.chat.runId),
    "another agent, consulted from the conversation that wrote it": await s.start(s.ana, s.clerk, "button", s.chat.runId),
    "the same agent, in no conversation": await s.start(s.ana, s.quill, "button"),
    "her chat with another agent": stemChat,
    "her shared chat with the same agent": shared,
    "what her shared chat consulted": await s.start(s.ana, s.quill, "button", shared.runId),
    "a colleague's chat with the same agent": await s.start(s.bo, s.quill, "chat"),
    "a manager's chat with the same agent": await s.start(s.mia, s.quill, "chat"),
  };
  for (const [name, job] of Object.entries(others)) {
    const { prompt, memory, elsewhere } = await jobMemoryPrompt(s.db, await s.runRow(job.runId), true);
    const found: unknown[] = [prompt, jobMemoryFiles(memory, 1024 * 1024)];
    expect(elsewhere, name).toBe(false);
    for (const agentId of [undefined, s.quill.id, s.clerk.id]) {
      for (const path of [undefined, PRIVATE.path]) {
        const read = await s.tool(job, "memory_read", { scope: "person", agentId, path });
        // Another private conversation reads its own person's with its own agent, which holds nothing.
        const own = !agentId || agentId === job.agentId;
        if (!own || !["her chat with another agent", "a colleague's chat with the same agent", "a manager's chat with the same agent"].includes(name))
          expect(read, name).toEqual(notFound);
        found.push(path ? JSON.stringify(read).replaceAll(`There is no entry ${path}.`, "") : read);
        if (agentId) {
          const shared = await s.tool(job, "memory_read", { scope: "agent", agentId, path });
          found.push(path ? JSON.stringify(shared).replaceAll(`There is no entry ${path}.`, "") : shared);
        }
      }
    }
    const listed = await s.tool(job, "audit_list", { action: "memory.written" });
    found.push(listed);
    expect(JSON.stringify(found), name).not.toContain(SECRET);
    expect(JSON.stringify(found), name).not.toContain(s.id);
    expect(await s.recorded(job), name).toEqual([]);
  }
});

test("private memory › a Job Stem's schedule made reads no conversation and no private memory of its person's, their own with Stem included", async () => {
  const s = await setup();
  // Made by whoever may change Stem, then hers, as Weekly below.
  const mine = await call(
    router.triggers.create,
    { agentId: s.stem, name: "Mine", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context: s.owner },
  );
  await s.db.update(triggers).set({ ownerId: "ana" }).where(eq(triggers.id, mine.id));
  const chat = await s.start(s.ana, { id: s.stem, chat: mine.id, button: mine.id }, "chat");
  const kept = entry("with-stem.md", SECRET);
  expect(await s.tool(chat, "memory_add", { scope: "person", ...kept })).toMatchObject({ ok: true });
  // Made by whoever may change Stem, then hers: its Jobs are Ana's.
  const { id } = await call(
    router.triggers.create,
    { agentId: s.stem, name: "Weekly", instructions: "Work.", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    { context: s.owner },
  );
  await s.db.update(triggers).set({ ownerId: "ana" }).where(eq(triggers.id, id));
  const [weekly] = await s.db.select().from(triggers).where(eq(triggers.id, id));
  const [runId] = await new Scheduler(s.db, s.owner.engine, { now: () => new Date(weekly!.nextFireAt!.getTime() + 30_000) }).tick();
  const scheduled = { runId: runId!, ownerId: "ana", workspaceId: s.workspaceId, agentId: s.stem };
  expect(await s.runRow(scheduled.runId)).toMatchObject({ agentId: s.stem, conversationId: null, cause: { kind: "schedule" } });
  // Her next words to Stem read it; the Job its schedule made doesn't.
  expect(await s.tool(chat, "memory_read", { scope: "person", path: kept.path })).toMatchObject({ ok: true });
  const { prompt, memory } = await jobMemoryPrompt(s.db, await s.runRow(scheduled.runId), true);
  const found: unknown[] = [prompt, jobMemoryFiles(memory, 1024 * 1024)];
  for (const agentId of [undefined, s.stem, s.quill.id]) {
    expect(await s.tool(scheduled, "memory_read", { scope: "person", agentId })).toEqual(notFound);
    expect(await s.tool(scheduled, "memory_read", { scope: "person", agentId, path: kept.path })).toEqual(notFound);
  }
  for (const id of [chat.runId, s.chat.runId]) expect(await s.tool(scheduled, "jobs_get", { id })).toEqual(notFound);
  const jobs = await s.tool(scheduled, "jobs_list");
  expect(jobs).toMatchObject({ ok: true });
  found.push(jobs, await s.tool(scheduled, "questions_list"));
  for (const hidden of [SECRET, chat.runId, s.chat.runId]) expect(JSON.stringify(found)).not.toContain(hidden);
  expect(await s.recorded(scheduled)).toEqual([]);
});

test("private memory › nothing of it goes in a runner's memory files, for the conversation that reads it either", async () => {
  const s = await setup();
  await call(router.memories.write, { where: { scope: "workspace" }, entry: entry("shared.md", "shared") as never }, { context: s.owner });
  const { prompt, memory } = await jobMemoryPrompt(s.db, await s.runRow((await s.start(s.ana, s.quill, "chat")).runId), true);
  expect(prompt).toContain(SECRET);
  const files = JSON.stringify(jobMemoryFiles(memory, 1024 * 1024));
  expect(files).toContain("shared.md");
  expect(files).not.toContain(SECRET);
  expect(files).not.toContain("private memory");
  // Nor where nothing fits and the files name what they leave out.
  expect(JSON.stringify(jobMemoryFiles(memory, 400))).not.toMatch(/nightingale|private memory/);
});

test("private memory › a private conversation writes no shared memory but as a proposal its person approved; what it consults writes none", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.owner });
  const shared = [{ scope: "workspace" }, { scope: "agent" }, { scope: "table", tableId: table.id }];
  const writes = (job: JobIdentity, where: object) =>
    Promise.all([
      s.tool(job, "memory_add", { ...where, ...entry("a.md", "a") }),
      s.tool(job, "memory_update", { ...where, ...entry("a.md", "a") }),
      s.tool(job, "memory_remove", { ...where, path: "a.md" }),
    ]);
  for (const where of shared)
    for (const done of await writes(s.chat, where))
      expect(done).toEqual({ ok: false, error: expect.stringMatching(/^This conversation is private: write to the person scope/) });

  // Consulted, of the same agent too: nowhere, proposed or not.
  for (const agent of [s.quill, s.clerk]) {
    const consulted = await s.start(s.ana, agent, "button", s.chat.runId);
    const { prompt } = await jobMemoryPrompt(s.db, await s.runRow(consulted.runId));
    expect(prompt).toContain("This question comes from a private conversation.");
    for (const where of [...shared, { scope: "person" }])
      for (const done of await writes(consulted, where))
        expect(done).toEqual({
          ok: false,
          error: expect.stringMatching(/^This question comes from a conversation that was private when it was asked, so this Job writes to no memory/),
        });
    const made = proposal("memory_add", { scope: "workspace", ...entry("a.md", "a") });
    expect(JSON.stringify(await s.tool(consulted, "propose", made))).toContain("writes to no memory");
  }

  // Everyone else writes as before, and never to the person's.
  const shareIt = await s.start(s.ana, s.quill, "chat");
  await s.share(shareIt.runId);
  for (const [i, job] of [await s.start(s.ana, s.quill, "button"), shareIt, await s.start(s.ana, s.clerk, "button", shareIt.runId)].entries()) {
    expect(await s.tool(job, "memory_add", { scope: "workspace", ...entry(`w${i}.md`, "a") })).toMatchObject({ ok: true });
    for (const done of await writes(job, { scope: "person" }))
      expect(done).toEqual({
        ok: false,
        error:
          "Only a private conversation writes to the person scope, and this Job isn't in one. What others may read goes to the agent, workspace or table scope.",
      });
  }
  expect(await s.db.select({ id: memories.id }).from(memories).where(eq(memories.scope, "person"))).toEqual([{ id: s.id }]);
});

test("private memory › an approved proposal writes to the shared memory it names", async () => {
  const s = await setup();
  const item = { tool: "memory_add", input: { scope: "workspace", ...entry("business.md", "ours") } };
  const made = await s.tool(s.chat, "propose", proposal(item.tool, item.input));
  expect(made).toMatchObject({ ok: true });
  const { proposalId } = (made as { output: { proposalId: string } }).output;
  expect(await s.tool(s.chat, item.tool, item.input)).toMatchObject({ ok: false });
  await approveAs(s.db, proposalId, "ana");
  expect(await s.tool(s.chat, "proposal_apply", { proposalId })).toMatchObject({ ok: true });
  expect((await call(router.memories.list, { scope: "workspace" }, { context: s.bo })).entries.map((e) => e.path)).toEqual(["business.md"]);
});

test("private memory › a write proposed for a table an earlier item creates names that table; a scope its tableId contradicts is refused", async () => {
  const s = await setup();
  const items = (scope: string) => [
    { tool: "tables_create", input: { name: "Matters" } },
    { tool: "memory_add", input: { scope, tableId: { $item: 0 }, ...entry("matters.md", "ours") } },
  ];
  expect(await s.tool(s.chat, "propose", { ...proposal("tables_create", {}), items: items("table") })).toMatchObject({ ok: true });
  expect(await s.tool(s.chat, "propose", { ...proposal("tables_create", {}), items: items("workspace") })).toMatchObject({
    ok: false,
    error: expect.stringContaining("A tableId names a table's memory"),
  });
});

test("private memory › any self-learning target lets an agent write it, and none doesn't", async () => {
  const s = await setup(["data"]);
  expect(s.row.scope).toBe("person");
  await s.db.update(agents).set({ selfLearning: [] }).where(eq(agents.id, s.quill.id));
  expect(await s.tool(s.chat, "memory_update", { scope: "person", ...PRIVATE })).toEqual({ ok: false, error: "This agent may not use memory_update" });
  expect(await s.tool(await s.start(s.ana, s.quill, "chat"), "memory_read", { scope: "person" })).toMatchObject({ ok: true, output: { entries: 1 } });
});

test("private memory › its person alone lists, finds, changes and is shown the Audit of it; for anyone else each of these says it isn't there", async () => {
  const s = await setup();
  const where = { scope: "person" as const, agentId: s.quill.id };
  const search = async (context: typeof s.ana) => (await call(router.search.resources, { query: SECRET }, { context })).memories;
  const byId = [router.memories.remove, router.memories.accept, router.memories.revert, router.memories.restore];
  const audited = async (context: typeof s.ana) =>
    (await call(router.audit.list, { action: "memory.written" }, { context })).rows.filter((r) => r.resourceId === s.id).length;

  for (const context of [s.bo, s.mia, s.owner]) {
    expect(await call(router.memories.list, where, { context })).toEqual({ index: "", entries: [], removed: [] });
    expect(await call(router.memories.mine, undefined, { context })).toEqual([]);
    expect(await search(context)).toEqual([]);
    for (const procedure of byId) await expect(call(procedure, { id: s.id, revision: s.row.revision } as never, { context })).rejects.toMatchObject(NOT_FOUND);
    // The shared scopes don't list it either.
    for (const shared of [{ scope: "workspace" as const }, { scope: "agent" as const, agentId: s.quill.id }])
      expect(JSON.stringify(await call(router.memories.list, shared, { context }))).not.toContain(SECRET);
  }
  for (const context of [s.mia, s.owner]) expect(await audited(context)).toBe(0);
  // Nor do her own Jobs through the page's procedures, the conversation that wrote it included.
  for (const job of [s.chat, await s.start(s.ana, s.quill, "button")]) {
    const context = { ...s.ana, job } as typeof s.ana;
    await expect(call(router.memories.list, where, { context })).rejects.toMatchObject(NOT_FOUND);
    await expect(call(router.memories.write, { where, entry: PRIVATE as never }, { context })).rejects.toMatchObject(NOT_FOUND);
    await expect(call(router.memories.mine, undefined, { context })).rejects.toBeTruthy();
    for (const procedure of byId) await expect(call(procedure, { id: s.id, revision: s.row.revision } as never, { context })).rejects.toMatchObject(NOT_FOUND);
  }
  expect((await s.db.select().from(memories))[0]).toEqual(s.row);

  // Her own page: the same actions as any entry, and the Audit once she manages the workspace.
  expect(await search(s.ana)).toMatchObject([{ id: s.id, scope: "person", agentId: s.quill.id }]);
  expect(await call(router.memories.mine, undefined, { context: s.ana })).toEqual([{ id: s.quill.id, name: "Quill" }]);
  const { entries } = await call(router.memories.list, where, { context: s.ana });
  expect(entries).toMatchObject([{ id: s.id, body: PRIVATE.body, author: { agentId: s.quill.id, runId: s.chat.runId, name: "Quill" } }]);
  await call(router.memories.accept, { id: s.id, revision: s.row.revision }, { context: s.ana });
  await call(router.memories.write, { where, entry: { ...PRIVATE, body: "Mine" } as never, revision: 1 }, { context: s.ana });
  await call(router.memories.revert, { id: s.id }, { context: s.ana });
  await call(router.memories.remove, { id: s.id }, { context: s.ana });
  expect(await call(router.memories.mine, undefined, { context: s.ana })).toHaveLength(1);
  await call(router.memories.restore, { id: s.id }, { context: s.ana });
  expect((await s.db.select().from(memories))[0]).toMatchObject({ body: PRIVATE.body, scope: "person", personId: "ana" });
  await s.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "ana"));
  expect(await audited(s.ana)).toBe(6);
  expect(await audited(s.mia)).toBe(0);
});

const revisionOf = async (s: Awaited<ReturnType<typeof setup>>, id: string) =>
  (await s.db.select({ revision: memories.revision }).from(memories).where(eq(memories.id, id)))[0]!.revision;

test("private memory › its person moves an entry to a shared memory, Stem's own included, as it reads now: theirs there, removed here, its history left behind", async () => {
  const s = await setup();
  const where = { scope: "person" as const, agentId: s.quill.id };
  const table = await call(router.tables.create, { name: "Clients" }, { context: s.owner });
  const body = "As it reads now";
  await call(router.memories.write, { where, entry: { ...PRIVATE, body } as never, revision: 1 }, { context: s.ana });
  const agent = (agentId: string) => ({ scope: "agent" as const, agentId });
  for (const to of [{ scope: "workspace" as const }, agent(s.clerk.id), agent(s.stem), { scope: "table" as const, tableId: table.id }]) {
    const { id } = await call(router.memories.move, { id: s.id, revision: await revisionOf(s, s.id), to }, { context: s.ana });
    expect((await call(router.memories.list, to, { context: s.bo })).entries).toMatchObject([{ id, path: PRIVATE.path, body, author: { type: "user" } }]);
    expect(await s.db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, id))).toMatchObject([{ revision: 1, body, removed: false }]);
    const mine = await call(router.memories.list, where, { context: s.ana });
    expect([mine.entries, mine.removed]).toMatchObject([[], [{ id: s.id }]]);
    const rows = (await s.db.select().from(audit).where(eq(audit.action, "memory.written"))).map((r) => [r.resourceId, r.actor, r.details]);
    expect(rows).toContainEqual([id, { type: "user", userId: "ana" }, expect.objectContaining({ scope: to.scope, operation: "add" })]);
    expect(rows).toContainEqual([s.id, { type: "user", userId: "ana" }, expect.objectContaining({ scope: "person", operation: "remove" })]);
    await call(router.memories.restore, { id: s.id }, { context: s.ana });
  }
});

test("private memory › a move that is refused changes neither memory, and nobody moves another person's", async () => {
  const s = await setup();
  const to = { scope: "workspace" as const };
  const move = async (context: typeof s.ana, id = s.id, target: typeof to | { scope: "agent"; agentId: string } = to, revision?: number) =>
    call(router.memories.move, { id, revision: revision ?? (await revisionOf(s, id)), to: target }, { context });
  const shared = await call(router.memories.write, { where: to, entry: { ...PRIVATE, body: "Already here" } as never }, { context: s.bo });
  const before = await s.db.select().from(memories).orderBy(memories.id);
  const rows = await s.db.$count(audit);

  await expect(move(s.ana)).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining(PRIVATE.path) });
  for (const context of [s.bo, s.mia, s.owner]) await expect(move(context)).rejects.toMatchObject(NOT_FOUND);
  await expect(move({ ...s.ana, job: s.chat } as typeof s.ana)).rejects.toBeTruthy();
  // Only a private entry moves, and only to a memory its person reaches.
  await expect(move(s.ana, shared.id, { scope: "agent", agentId: s.clerk.id })).rejects.toMatchObject(NOT_FOUND);
  await expect(move(s.ana, s.id, { scope: "agent", agentId: "agent_gone" })).rejects.toMatchObject(NOT_FOUND);
  await call(router.memories.write, { where: { scope: "person", agentId: s.quill.id }, entry: entry("bo.md", "bo") as never }, { context: s.bo });
  const [bos] = await s.db.select().from(memories).where(eq(memories.personId, "bo"));
  // Nor does anyone share words that changed since they read them.
  await expect(move(s.ana, s.id, { scope: "agent", agentId: s.clerk.id }, (await revisionOf(s, s.id)) + 1)).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("changed since you opened it"),
  });

  expect(await s.db.select().from(memories).where(ne(memories.id, bos!.id)).orderBy(memories.id)).toEqual(before);
  expect(await s.db.$count(audit)).toBe(rows + 1);
  // Once removed, there is nothing to move.
  await call(router.memories.remove, { id: s.id }, { context: s.ana });
  await expect(move(s.ana, s.id, { scope: "agent", agentId: s.clerk.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("private memory › each person has their own with Stem, as with any agent, and none with an agent of another workspace", async () => {
  const s = await setup();
  const write = (context: typeof s.ana, agentId: string) =>
    call(router.memories.write, { where: { scope: "person", agentId }, entry: PRIVATE as never }, { context });
  const withStem = async (context: typeof s.ana) =>
    (await call(router.memories.list, { scope: "person", agentId: s.stem }, { context })).entries.map((m) => m.id);
  await expect(write(s.ana, "agent_elsewhere")).rejects.toMatchObject(NOT_FOUND);
  // Ana opened Stem first: Bo's own with it is Bo's all the same.
  await write(s.ana, s.stem);
  await write(s.bo, s.stem);
  const [anas, bos] = [await withStem(s.ana), await withStem(s.bo)];
  expect([anas.length, bos.length]).toEqual([1, 1]);
  expect(anas).not.toEqual(bos);
  for (const manager of [s.mia, s.owner]) expect(await withStem(manager)).toEqual([]);
  await write(s.ana, s.clerk.id);
  // By name, Stem in its place.
  expect((await call(router.memories.mine, undefined, { context: s.ana })).map((a) => a.id)).toEqual([s.clerk.id, s.quill.id, s.stem]);
});

test("private memory › each person and agent have their own paths and their own 100 entries", async () => {
  const s = await setup();
  const write = (context: typeof s.ana, agentId: string, path: string) =>
    call(router.memories.write, { where: { scope: "person", agentId }, entry: entry(path, "x") as never }, { context });
  await write(s.bo, s.quill.id, PRIVATE.path);
  await write(s.ana, s.clerk.id, PRIVATE.path);
  for (let i = 1; i < MAX_MEMORY_ENTRIES; i++) await write(s.ana, s.quill.id, `n/${i}.md`);
  await expect(write(s.ana, s.quill.id, "over.md")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await s.tool(s.chat, "memory_add", { scope: "person", ...entry("over.md", "x") })).toMatchObject({ ok: false, error: expect.stringContaining("100") });
  await write(s.bo, s.quill.id, "over.md");
  await write(s.ana, s.clerk.id, "over.md");
  expect((await call(router.memories.list, { scope: "person", agentId: s.quill.id }, { context: s.bo })).entries).toHaveLength(2);
});

test("private memory › it goes with its person and with its agent, history included; the Audit counts what a deleted agent took, never whose", async () => {
  const s = await setup();
  await call(router.memories.write, { where: { scope: "person", agentId: s.clerk.id }, entry: PRIVATE as never }, { context: s.ana });
  await call(router.memories.write, { where: { scope: "person", agentId: s.clerk.id }, entry: PRIVATE as never }, { context: s.bo });
  await call(router.memories.write, { where: { scope: "person", agentId: s.quill.id }, entry: PRIVATE as never }, { context: s.bo });
  for (const path of ["a.md", "b.md", "c.md"])
    await call(router.memories.write, { where: { scope: "agent", agentId: s.quill.id }, entry: entry(path, "shared") as never }, { context: s.ana });
  await call(router.agents.delete, { id: s.quill.id }, { context: s.owner });
  const [deleted] = await s.db.select().from(audit).where(eq(audit.action, "agent.deleted"));
  expect(deleted).toMatchObject({ actor: { type: "user", userId: s.owner.ownerId }, resourceId: s.quill.id });
  expect(deleted!.details).toEqual({ agentName: "Quill", access: "workspace", memories: 3, privateMemories: 2 });
  expect((await s.db.select().from(memories)).map((m) => m.personId).sort((a, b) => (a! < b! ? -1 : 1))).toEqual(["ana", "bo"]);
  await s.db.delete(runs).where(eq(runs.ownerId, "ana"));
  await s.db.delete(user).where(eq(user.id, "ana"));
  expect((await s.db.select().from(memories)).map((m) => m.personId)).toEqual(["bo"]);
  expect(await s.db.select().from(memoryRevisions)).toHaveLength(1);
});

test("private memory › while its person is out of the workspace it stays, read by nobody, and is theirs again when they come back", async () => {
  const s = await setup();
  const membership = (await s.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "ana")))[0]!;
  await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "ana"));
  const list = () => call(router.memories.list, { scope: "person", agentId: s.quill.id }, { context: s.ana });
  await expect(list()).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|FORBIDDEN/) });
  await s.db.insert(workspaceMembers).values(membership);
  expect((await list()).entries).toMatchObject([{ id: s.id }]);
});

test("private memory › its telemetry and its Audit rows say its scope and ids, never its words or whose it is", async () => {
  const s = await setup();
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const next = await s.start(s.ana, s.quill, "chat");
  await s.tool(next, "memory_read", { scope: "person", path: PRIVATE.path });
  await s.tool(next, "memory_update", { scope: "person", ...PRIVATE });
  const sent = JSON.stringify([telemetry.spans(), await telemetry.metrics()]);
  expect(sent).toContain('"person"');
  expect(sent).not.toContain(SECRET);
  const rows = await s.db.select().from(audit).where(eq(audit.resourceId, s.id));
  expect(rows).toHaveLength(2);
  expect(rows[0]!.details).toEqual({ memoryId: s.id, scope: "person", operation: "add", agentId: s.quill.id });
  expect(JSON.stringify(await s.db.select().from(audit))).not.toContain(SECRET);
});
