import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, pages, pageVersions, runs, tables, workspaceMembers } from "../db/schema.ts";
import { memoryForJob } from "../memory/read.ts";
import { say } from "../messages/index.ts";
import { callPlatformTool } from "../platform/call.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { hiddenTables } from "./table-access.ts";
import { approveAs, failingAudit, jobIdentity, ownerContext, personContext, stemOf } from "../runners/test-support.ts";

// A table only managers open, for agents: a Job reads it when its agent was given it by name and the person it works for
// manages the workspace, both read at each call; from its first use on, its run is a managers' record.

type Ctx = Awaited<ReturnType<typeof ownerContext>>;
type Job = Awaited<ReturnType<typeof jobIdentity>>;
const NOT_FOUND = { ok: false, error: "Not found" };

/** Clients, whose rows name a row of Salaries, which only managers open; Clerk, given both by name, and Roamer, on every table. */
async function setup() {
  const owner = await ownerContext();
  const manager = await personContext(owner, "man", "manager");
  const member = await personContext(owner, "mem", "member");
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: owner });
  const nameId = salaries.fields[0]!.id;
  const secret = await call(router.rows.create, { tableId: salaries.id, values: { [nameId]: "Boss earns 9" } }, { context: owner });
  const clients = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const link = await call(router.fields.create, { tableId: clients.id, name: "Payer", type: "reference", referencesTableId: salaries.id }, { context: owner });
  const client = await call(router.rows.create, { tableId: clients.id, values: { [clients.fields[0]!.id]: "Acme", [link.id]: secret.id } }, { context: owner });
  const plain = await call(router.rows.create, { tableId: clients.id, values: { [clients.fields[0]!.id]: "Plain" } }, { context: owner });
  const first = await jobIdentity(owner);
  const { harnessId } = (await call(router.agents.list, undefined, { context: owner }))[0]!;
  const input = (name: string, dataTables: "all" | string[]) => ({
    ...{ name, harnessId, systemPrompt: "", skillPackageIds: [] as string[], toolIds: [], bundles: ["data" as const, "configure" as const], dataTables },
    selfLearning: ["workspace" as const, "agent" as const, "data" as const],
  });
  const clerkInput = input("Clerk", [salaries.id, clients.id]);
  const clerk = await call(router.agents.create, clerkInput, { context: owner });
  const roamer = await call(router.agents.create, input("Roamer", "all"), { context: owner });
  /** A Job started by hand by this person; made by the owner, whose triggers a member may start. */
  const start = async (context: Ctx, agentId = clerk.id): Promise<Job> => {
    const trigger = await call(
      router.triggers.create,
      { name: "Start", agentId, instructions: "Go", config: { kind: "manual", placement: "button" } },
      { context: owner },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    return { runId, ownerId: context.ownerId, workspaceId: owner.workspaceId, agentId };
  };
  const tool = (job: Job, name: string, given: unknown = {}) => callPlatformTool(owner, job, name, given);
  const marked = async (job: Pick<Job, "runId">) => (await owner.db.select().from(runs).where(eq(runs.id, job.runId)))[0]!.managersOnly;
  const become = (userId: string, role: "manager" | "member") =>
    owner.db
      .update(workspaceMembers)
      .set({ role })
      .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, owner.workspaceId)));
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: owner });
  const things = { salaries, nameId, secret, clients, link, client, plain, harnessId, clerk, clerkInput, roamer };
  return { owner, manager, member, ...things, first, input, start, tool, marked, become };
}

test("managers only › an agent given it by name reads it for a manager; for a member, or on every table, it isn't there", async () => {
  const s = await setup();
  const calls = [
    ["tables_get", { id: s.salaries.id }],
    ["rows_list", { tableId: s.salaries.id }],
    ["rows_get", { id: s.secret.id }],
    ["rows_update", { id: s.secret.id, values: { [s.nameId]: "Boss earns 8" } }],
    ["memory_read", { scope: "table", tableId: s.salaries.id }],
  ] as const;
  const given = await s.start(s.manager);
  for (const [name, input] of calls) expect(await s.tool(given, name, input), name).toMatchObject({ ok: true });
  expect(await s.tool(given, "tables_list")).toMatchObject({ output: [{ name: "Clients" }, { name: "Salaries" }] });
  for (const job of [await s.start(s.member), await s.start(s.manager, s.roamer.id)]) {
    for (const [name, input] of calls) expect(await s.tool(job, name, input), name).toEqual(NOT_FOUND);
    expect(await s.tool(job, "tables_list")).toMatchObject({ output: [{ name: "Clients" }] });
    // Its other tables are there, without the label of its row.
    expect(await s.tool(job, "rows_get", { id: s.client.id })).toMatchObject({ ok: true, output: { references: {} } });
    expect(await s.marked(job)).toBe(false);
  }
});

test("managers only › a Job's right is read at each call: its person's role, and the table's name on its agent", async () => {
  const s = await setup();
  const job = await s.start(s.member);
  const read = () => s.tool(job, "rows_get", { id: s.secret.id });
  expect(await read()).toEqual(NOT_FOUND);
  await s.become("mem", "manager");
  expect(await read()).toMatchObject({ ok: true });
  await s.become("mem", "member");
  expect(await read()).toEqual(NOT_FOUND);
  await s.become("mem", "manager");
  await call(router.agents.update, { ...s.clerkInput, id: s.clerk.id, dataTables: [s.clients.id] }, { context: s.owner });
  expect(await read()).toEqual(NOT_FOUND);
});

test("managers only › of two such tables, a Job is told only of the one its agent was given", async () => {
  const s = await setup();
  const bonuses = await call(router.tables.create, { name: "Bonuses" }, { context: s.owner });
  const other = await call(router.rows.create, { tableId: bonuses.id, values: { [bonuses.fields[0]!.id]: "Boss gets 5" } }, { context: s.owner });
  const second = await call(
    router.fields.create,
    { tableId: s.clients.id, name: "Bonus", type: "reference", referencesTableId: bonuses.id },
    { context: s.owner },
  );
  await call(router.rows.update, { id: s.client.id, values: { [second.id]: other.id } }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: bonuses.id, managersOnly: true }, { context: s.owner });
  const job = await s.start(s.manager);
  const got = JSON.stringify(await s.tool(job, "rows_get", { id: s.client.id }));
  expect(got).toContain("Boss earns 9");
  expect(got).not.toContain("Boss gets 5");
});

test("managers only › a Job's run is marked at its first use, with its Audit row once, and never by what isn't one", async () => {
  const s = await setup();
  const job = await s.start(s.manager);
  await s.tool(job, "rows_get", { id: s.plain.id });
  await s.tool(job, "agents_list");
  expect(await s.marked(job)).toBe(false);
  // The label of its row is told with another table's row.
  expect(JSON.stringify(await s.tool(job, "rows_get", { id: s.client.id }))).toContain("Boss earns 9");
  expect(await s.marked(job)).toBe(true);
  await s.tool(job, "rows_get", { id: s.secret.id });
  const rows = await s.owner.db.select().from(audit).where(eq(audit.action, "job.managersOnly"));
  expect(rows.map((r) => [r.jobId, r.actor, r.details])).toEqual([[job.runId, { type: "job", runId: job.runId }, { tableId: s.salaries.id }]]);
  // Never cleared, by the table opened to everyone either.
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: false }, { context: s.owner });
  expect(await s.marked(job)).toBe(true);
  // Its name in a listing is a use too.
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: true }, { context: s.owner });
  const lister = await s.start(s.manager);
  await s.tool(lister, "tables_list");
  expect(await s.marked(lister)).toBe(true);
});

test("managers only › the mark comes first: a use that then fails leaves the run marked", async () => {
  const s = await setup();
  const job = await s.start(s.manager);
  const spy = failingAudit(s.owner.db, "platform.call");
  const made = await s.tool(job, "rows_create", { tableId: s.salaries.id, values: { [s.nameId]: "Boss earns 7" } });
  spy.mockRestore();
  expect(made).toMatchObject({ ok: false });
  expect(await s.marked(job)).toBe(true);
  // A mark that can't be written gives nothing.
  const other = await s.start(s.manager);
  const unmarked = failingAudit(s.owner.db, "job.managersOnly");
  const read = await s.tool(other, "rows_get", { id: s.secret.id });
  unmarked.mockRestore();
  expect(read).toMatchObject({ ok: false });
  expect(JSON.stringify(read)).not.toContain("Boss");
  expect(await s.marked(other)).toBe(false);
});

test("managers only › Stem's save refuses it, even a manager's, and Stem never opens one it named before", async () => {
  const s = await setup();
  const stem = await stemOf(s.manager, s.harnessId);
  const saved = await call(router.agents.get, { id: stem.agentId }, { context: s.manager });
  const save = (dataTables: "all" | string[]) =>
    call(
      router.agents.update,
      { id: stem.agentId, name: saved.name, harnessId: s.harnessId, systemPrompt: saved.systemPrompt, dataTables },
      { context: s.owner },
    );
  await expect(save([s.salaries.id])).rejects.toMatchObject({ code: "FORBIDDEN", data: say("agent.guard.managersOnlyTable") });
  await save("all");
  const job = await s.start(s.manager, stem.agentId);
  expect(await s.tool(job, "rows_list", { tableId: s.salaries.id })).toEqual(NOT_FOUND);
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: false }, { context: s.owner });
  await save([s.salaries.id]);
  await call(router.tables.setManagersOnly, { id: s.salaries.id, managersOnly: true }, { context: s.owner });
  const named = await s.start(s.manager, stem.agentId);
  expect(await s.tool(named, "rows_list", { tableId: s.salaries.id })).toEqual(NOT_FOUND);
  expect(await s.marked(named)).toBe(false);
});

test("managers only › a Job that opens it still names it nowhere without its approver, a manager", async () => {
  const s = await setup();
  const job = await s.start(s.manager);
  const linking = { tableId: s.clients.id, name: "Second", type: "reference", referencesTableId: s.salaries.id };
  expect(await s.tool(job, "fields_create", linking)).toMatchObject({ ok: false, error: "Only a manager can link to this table." });
  // An agent given it is a manager's to make: the role of who approved it, as it is written.
  const items = [{ tool: "agents_create", input: { ...s.input("Second", [s.salaries.id]) } }];
  const propose = async () =>
    (await s.tool(job, "propose", { outcome: "An agent", difference: "One more.", items })) as { ok: true; output: { proposalId: string } };
  const apply = async (proposalId: string) => JSON.stringify(await s.tool(job, "proposal_apply", { proposalId }));
  const { output: byMember } = await propose();
  await approveAs(s.owner.db, byMember.proposalId, "mem");
  expect(await apply(byMember.proposalId)).toContain("Only a manager can give this table to an agent.");
  const { output: byManager } = await propose();
  await approveAs(s.owner.db, byManager.proposalId, "man");
  expect(await apply(byManager.proposalId)).toContain("Every item is made.");
});

test("managers only › a marked Job writes no memory a member reads: its person's private one and that table's stay open", async () => {
  const s = await setup();
  const entry = (path: string) => ({ path, name: "Pay", description: "Pay", type: "fact", body: "Boss earns 9" });
  const job = await s.start(s.manager);
  expect(await s.tool(job, "memory_add", { scope: "workspace", ...entry("before.md") })).toMatchObject({ ok: true });
  expect(await s.tool(job, "memory_add", { scope: "table", tableId: s.salaries.id, ...entry("pay.md") })).toMatchObject({ ok: true });
  expect(await s.marked(job)).toBe(true);
  for (const where of [{ scope: "workspace" }, { scope: "agent" }, { scope: "table", tableId: s.clients.id }]) {
    expect(await s.tool(job, "memory_add", { ...where, ...entry("pay.md") }), JSON.stringify(where)).toMatchObject({ ok: false });
    // Nor as an item a person would approve.
    const proposed = await s.tool(job, "propose", {
      outcome: "Pay",
      difference: "Pay.",
      items: [{ tool: "memory_add", input: { ...where, ...entry("p.md") } }],
    });
    expect(proposed, JSON.stringify(where)).toMatchObject({ ok: false });
  }
  expect(await s.tool(job, "memory_remove", { scope: "workspace", path: "before.md" })).toMatchObject({ ok: false });
  expect(await s.tool(job, "memory_update", { scope: "table", tableId: s.salaries.id, ...entry("pay.md") })).toMatchObject({ ok: true });
  // A private conversation keeps its person's private memory.
  await s.owner.db.update(runs).set({ conversationId: job.runId }).where(eq(runs.id, job.runId));
  expect(await s.tool(job, "memory_add", { scope: "person", ...entry("mine.md") })).toMatchObject({ ok: true });
});

test("managers only › its memory reaches the start of a Job that opens it alone, which is marked for it", async () => {
  const s = await setup();
  const { db } = s.owner;
  const read = async (job: Job) => (await memoryForJob(db, (await db.select().from(runs).where(eq(runs.id, job.runId)))[0]!)).scopes.map((m) => m.label);
  const empty = await s.start(s.manager);
  await read(empty);
  // Nothing of it was there to tell.
  expect(await s.marked(empty)).toBe(false);
  const where = { scope: "table" as const, tableId: s.salaries.id };
  const entry = { path: "pay.md", name: "Pay day", description: "When", type: "fact" as const, body: "The 25th" };
  await call(router.memories.write, { where, entry }, { context: s.owner });
  const [given, member] = [await s.start(s.manager), await s.start(s.member)];
  expect((await read(given)).join()).toContain("Salaries");
  expect(await s.marked(given)).toBe(true);
  expect((await read(member)).join()).not.toContain("Salaries");
  expect(await s.marked(member)).toBe(false);
});

test("managers only › a Job's Audit leaves out the rows of it and of marked runs, unless it opens the table", async () => {
  const s = await setup();
  const used = await s.start(s.manager);
  await s.tool(used, "rows_get", { id: s.secret.id });
  const listed = async (job: Job, filter: object = {}) => {
    const out = (await s.tool(job, "audit_list", filter)) as { ok: true; output: { rows: { jobId: string | null }[] } };
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
    return JSON.stringify(out.output.rows);
  };
  const roamer = await s.start(s.manager, s.roamer.id);
  const roamed = await listed(roamer);
  for (const named of [s.salaries.id, used.runId]) expect(roamed).not.toContain(named);
  const given = await s.start(s.manager);
  const own = await listed(given, { resourceType: "table" });
  expect(own).toContain(s.salaries.id);
  expect(own).not.toContain(used.runId);
  // Another marked run may hold a table this agent wasn't given: only a person who manages the workspace reads it.
  expect(await listed(given)).not.toContain(used.runId);
});

test("managers only › a page and a proposal that name it tell a Job nothing it may not open", async () => {
  const s = await setup();
  await s.owner.db.insert(pages).values({ id: "page_pay", workspaceId: s.owner.workspaceId, title: "Pay", access: "workspace" });
  await s.owner.db
    .insert(pageVersions)
    .values({ pageId: "page_pay", version: 1, code: "<p>Boss</p>", powers: { read: [s.salaries.id] }, agentId: s.clerk.id, approvedBy: s.owner.ownerId });
  const [given, roamer] = [await s.start(s.manager), await s.start(s.manager, s.roamer.id)];
  expect(await s.tool(roamer, "pages_get", { id: "page_pay" })).toEqual(NOT_FOUND);
  expect(await s.tool(given, "pages_get", { id: "page_pay" })).toMatchObject({ ok: true, output: { code: "<p>Boss</p>" } });
  expect(await s.marked(given)).toBe(true);
  // A Job reading its own proposal, which named the table by an id it was told.
  const items = [{ tool: "agents_create", input: { ...s.input("Second", [s.salaries.id]) } }];
  const viewed = async (job: Job) => {
    const made = (await s.tool(job, "propose", { outcome: "An agent", difference: "One.", items })) as { ok: true; output: { proposalId: string } };
    return JSON.stringify(await proposalView(s.owner.db, job, made.output.proposalId));
  };
  expect(await viewed(roamer)).not.toContain("Salaries");
  expect(await viewed(given)).toContain("Salaries");
});

test("managers only › what a deletion refused for it says to a Job doesn't name it", async () => {
  const s = await setup();
  const payee = await call(
    router.fields.create,
    { tableId: s.salaries.id, name: "Client", type: "reference", referencesTableId: s.clients.id },
    { context: s.owner },
  );
  await call(router.rows.update, { id: s.secret.id, values: { [payee.id]: s.plain.id } }, { context: s.owner });
  await call(router.tables.setPrimitive, { id: s.salaries.id, primitive: true, parent: { tableId: s.clients.id, required: true } }, { context: s.owner });
  const job = await s.start(s.manager);
  const refused = await s.tool(job, "rows_delete", { ids: [s.plain.id] });
  expect(refused).toMatchObject({ ok: false });
  expect(JSON.stringify(refused)).not.toContain("Salaries");
  expect(await s.owner.db.select().from(tables).where(eq(tables.id, s.clients.id))).toHaveLength(1);
});

test("managers only › once it is deleted, a Job is told of what still names it only for a manager, marked first, and Stem never", async () => {
  const s = await setup();
  await s.owner.db.insert(pages).values({ id: "page_pay", workspaceId: s.owner.workspaceId, title: "Pay", access: "workspace" });
  await s.owner.db
    .insert(pageVersions)
    .values({ pageId: "page_pay", version: 1, code: "<p>Boss</p>", powers: { read: [s.salaries.id] }, agentId: s.clerk.id, approvedBy: s.owner.ownerId });
  await call(router.fields.delete, { id: s.link.id }, { context: s.manager });
  await call(router.tables.delete, { id: s.salaries.id }, { context: s.manager });
  const [roamer, given, members] = [await s.start(s.manager, s.roamer.id), await s.start(s.manager), await s.start(s.member)];
  const listed = await s.tool(roamer, "audit_list");
  expect(listed).toMatchObject({ ok: true });
  expect(JSON.stringify(listed).includes(s.salaries.id)).toBe(false);
  // An id of nothing, asked for, is no use of a table.
  expect(await s.tool(roamer, "tables_get", { id: s.salaries.id })).toMatchObject({ ok: false });
  expect(await s.marked(roamer)).toBe(false);
  expect(await s.tool(members, "pages_get", { id: "page_pay" })).toEqual(NOT_FOUND);
  expect(await s.tool(given, "pages_get", { id: "page_pay" })).toMatchObject({ ok: true, output: { code: "<p>Boss</p>" } });
  expect([await s.marked(members), await s.marked(given)]).toEqual([false, true]);
  const stem = await stemOf(s.owner, s.harnessId);
  const caller = { type: "agent" as const, agentId: stem.agentId, personId: s.owner.ownerId, workspaceId: s.owner.workspaceId };
  expect([...(await hiddenTables(s.owner.db, caller, [s.salaries.id]))]).toEqual([s.salaries.id]);
});
