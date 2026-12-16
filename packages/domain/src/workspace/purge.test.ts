import { call } from "@orpc/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { agents, audit, eventFires, events, memories, organizationMembers, organizations, runs, tables, triggers, user } from "../db/schema.ts";
import { forced } from "../db/test-support.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ORGANIZATION_HEADER } from "./authorize.ts";
import { purgeArchivedPeople } from "./purge.ts";

const day = 24 * 3600_000;

test("the purge deletes people archived longer than their organization's retention, read when it runs, with their Assistant; what they made stays", async () => {
  const owner = await ownerContext();
  const { db, organizationId, workspaceId } = owner;
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, organizationId]]) };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: owner },
  );
  const pat = await personContext(owner, "pat", "manager");
  await personContext(owner, "sam", "member");
  const { agentId } = await ensureAssistant(db, "pat", harness.id, workspaceId);
  const table = await call(router.tables.create, { name: "Notes" }, { context: pat });
  const { id: quill } = await call(router.agents.create, { name: "Quill", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const entry = { path: "a.md", name: "A", description: "About", type: "fact" as const, body: "Hers" };
  await call(router.memories.write, { where: { scope: "workspace" }, entry }, { context: pat });
  await call(router.memories.write, { where: { scope: "person", agentId: quill }, entry }, { context: pat });
  await call(router.memories.write, { where: { scope: "person", agentId: quill }, entry }, { context: owner });
  await call(router.organization.archiveMember, { userId: "pat" }, { context: named });
  await call(router.organization.archiveMember, { userId: "sam" }, { context: named });
  const now = Date.now();
  await db
    .update(user)
    .set({ archivedAt: new Date(now - 100 * day) })
    .where(eq(user.id, "pat"));
  await db
    .update(user)
    .set({ archivedAt: new Date(now - 10 * day) })
    .where(eq(user.id, "sam"));
  const people = async () =>
    (
      await db
        .select({ id: user.id })
        .from(user)
        .where(inArray(user.id, ["pat", "sam"]))
    )
      .map((u) => u.id)
      .sort();

  // 90 days by default: Pat (100 days) goes, Sam (10 days) stays.
  expect(await purgeArchivedPeople(owner, new Date(now))).toEqual({ purged: 1 });
  expect(await people()).toEqual(["sam"]);
  expect(await db.select().from(agents).where(eq(agents.id, agentId))).toEqual([]);
  // Their private memory with an agent too; a colleague's with it, and what they wrote for everyone, stay.
  expect(await db.select({ scope: memories.scope, personId: memories.personId }).from(memories).orderBy(memories.scope)).toEqual([
    { scope: "person", personId: owner.ownerId },
    { scope: "workspace", personId: null },
  ]);
  expect(await db.select({ ownerId: tables.ownerId }).from(tables).where(eq(tables.id, table.id))).toEqual([{ ownerId: null }]);
  expect(await db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.personPurged"))).toEqual([{ details: { userId: "pat" } }]);

  // A shorter period, read at the next run: Sam goes too.
  await call(router.organization.setRetention, { personDays: 7, auditDays: 730, contentDays: 90 }, { context: named });
  expect(await purgeArchivedPeople(owner, new Date(now))).toEqual({ purged: 1 });
  expect(await people()).toEqual([]);
  expect((await db.select().from(user).where(eq(user.id, owner.ownerId))).length).toBe(1);
  expect(await db.select({ days: organizations.personRetentionDays }).from(organizations)).toEqual([{ days: 7 }]);
});

test("the purge takes a person's conversations that aren't shared, with what they consulted; their shared ones stay, those with their Stem too, and their Jobs in none but the Stem's", async () => {
  const owner = await ownerContext();
  const { db, organizationId, workspaceId } = owner;
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, organizationId]]) };
  await personContext(owner, "pat", "manager");
  const run = (id: string, conversationId: string | null, sharedAt: Date | null = null) => ({
    id,
    workspaceId,
    ownerId: "pat",
    source: "agent" as const,
    version: 0,
    status: "succeeded" as const,
    conversationId,
    sharedAt,
  });
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const { agentId: stem } = await ensureAssistant(db, "pat", harnessId, workspaceId);
  const ofStem = { agentId: stem };
  await db
    .insert(runs)
    .values([
      ...[run("private", "private"), run("shared", "shared", new Date()), run("job", null)],
      ...[run("stem_private", "stem_private"), run("stem_shared", "stem_shared", new Date()), run("stem_job", null)].map((r) => ({ ...r, ...ofStem })),
    ]);
  await db.insert(runs).values([
    ...[run("private_consult", "private"), run("shared_consult", "shared"), run("stem_shared_consult", "stem_shared")],
    // Their Stem, consulted in another conversation of theirs that they shared.
    { ...run("shared_stem_consult", "shared"), ...ofStem },
  ]);
  await call(router.organization.archiveMember, { userId: "pat" }, { context: named });
  await db
    .update(user)
    .set({ archivedAt: new Date(Date.now() - 100 * day) })
    .where(eq(user.id, "pat"));
  expect(await purgeArchivedPeople(owner, new Date())).toEqual({ purged: 1 });
  // The Stem is gone; what stays of it keeps its name.
  expect(await db.select().from(agents).where(eq(agents.id, stem))).toEqual([]);
  const left = { id: runs.id, ownerId: runs.ownerId, agentId: runs.agentId, agentName: runs.agentName };
  const gone = { ownerId: null, agentId: null };
  expect(await db.select(left).from(runs).orderBy(runs.id)).toEqual([
    { id: "job", ...gone, agentName: null },
    { id: "shared", ...gone, agentName: null },
    { id: "shared_consult", ...gone, agentName: null },
    { id: "shared_stem_consult", ...gone, agentName: "Stem" },
    { id: "stem_shared", ...gone, agentName: "Stem" },
    { id: "stem_shared_consult", ...gone, agentName: null },
  ]);
  // A colleague still reads it.
  const bo = await personContext(owner, "bo", "member");
  expect((await call(router.runs.get, { runId: "stem_shared" }, { context: bo })).run.id).toBe("stem_shared");
  expect((await call(router.runs.access, { runId: "stem_shared" }, { context: bo })).conversation).toEqual({
    id: "stem_shared",
    workspaceId,
    shared: true,
    version: 0,
    mine: false,
    person: null,
  });
});

test("only the organization's owner reads and sets its data retention, within 1 to 3650 days", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const header = (c: typeof owner) => ({ ...c, headers: new Headers([...c.headers, [ORGANIZATION_HEADER, owner.organizationId]]) });
  const valid = { personDays: 30, auditDays: 730, contentDays: 90 };
  expect(await call(router.organization.retention, undefined, { context: header(owner) })).toEqual({ personDays: 90, auditDays: 730, contentDays: 90 });
  await expect(call(router.organization.setRetention, valid, { context: header(pat) })).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const key of ["personDays", "auditDays", "contentDays"] as const)
    for (const days of [0, 3651, 1.5])
      await expect(call(router.organization.setRetention, { ...valid, [key]: days }, { context: header(owner) }), `${key} ${days}`).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
  for (const days of [1, 3650])
    expect(await call(router.organization.setRetention, { personDays: days, auditDays: days, contentDays: days }, { context: header(owner) })).toEqual({
      personDays: days,
      auditDays: days,
      contentDays: days,
    });
  const signedOut = { ...owner, headers: new Headers([[ORGANIZATION_HEADER, owner.organizationId]]) };
  await expect(call(router.organization.retention, undefined, { context: signedOut })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(call(router.organization.setRetention, valid, { context: signedOut })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await call(router.organization.setRetention, valid, { context: header(owner) })).toEqual(valid);
  expect(await call(router.organization.retention, undefined, { context: header(owner) })).toEqual(valid);
  expect(await owner.db.select({ action: audit.action }).from(audit).where(eq(audit.action, "workspace.retentionChanged"))).toHaveLength(3);
});

test("an archive that raced an acceptance elsewhere: the person can't accept, and the purge keeps anyone still in an organization", async () => {
  const owner = await ownerContext();
  const { db, organizationId } = owner;
  const pat = await personContext(owner, "pat", "manager");
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, organizationId]]) };
  const invite = await call(
    router.workspace.invite,
    { organizationId, workspaceId: owner.workspaceId, email: "sam@example.com", role: "member" },
    { context: owner },
  );
  const sam = await personContext(owner, "sam", "member");
  await call(router.organization.archiveMember, { userId: "pat" }, { context: named });
  // The invitation finds Sam while they are not archived; archived (their session still open, as in a race), nothing.
  expect(await call(router.workspace.invitation, { token: invite.token }, { context: sam })).toMatchObject({ workspaceId: owner.workspaceId });
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "sam"));
  await expect(call(router.workspace.acceptInvitation, { token: invite.token }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Still a member (as if an acceptance won the race): never purged.
  await db
    .update(user)
    .set({ archivedAt: new Date(Date.now() - 200 * day) })
    .where(inArray(user.id, ["pat", "sam"]));
  expect(await purgeArchivedPeople(owner, new Date())).toEqual({ purged: 1 });
  expect(
    (
      await db
        .select({ id: user.id })
        .from(user)
        .where(inArray(user.id, ["pat", "sam"]))
    ).map((u) => u.id),
  ).toEqual(["sam"]);
  expect(pat.ownerId).toBe("pat");
});

test("dispand_purge_person runs as its owner with a pinned path, and purges no one it isn't meant to", async () => {
  const owner = await ownerContext();
  const { db, organizationId } = owner;
  const rows = async <T>(q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: T[] }).rows;
  const purge = async (id: string) => (await rows<{ purged: boolean }>(sql`select dispand_purge_person(${id}) as purged`))[0]!.purged;
  expect(
    await rows<{ definer: boolean; config: string[] }>(
      sql`select prosecdef as definer, proconfig as config from pg_proc where proname = 'dispand_purge_person'`,
    ),
  ).toEqual([{ definer: true, config: ["search_path=pg_catalog, public, pg_temp"] }]);
  // No EXECUTE for PUBLIC: only the owner, and whoever a database adapter grants it to.
  expect(await rows<{ public: boolean }>(sql`select has_function_privilege('public', 'dispand_purge_person(text, text)', 'execute') as public`)).toEqual([
    { public: false },
  ]);
  await personContext(owner, "pat", "member");
  const old = new Date(Date.now() - 200 * day);
  // Not archived.
  expect(await purge("pat")).toBe(false);
  // Archived, but still in an organization.
  await db.update(user).set({ archivedAt: old, archivedBy: organizationId }).where(eq(user.id, "pat"));
  expect(await purge("pat")).toBe(false);
  await db.delete(organizationMembers).where(eq(organizationMembers.userId, "pat"));
  // Archived and out of every organization, but within a longer retention.
  await db.update(organizations).set({ personRetentionDays: 365 });
  expect(await purge("pat")).toBe(false);
  expect((await db.select({ id: user.id }).from(user).where(eq(user.id, "pat"))).length).toBe(1);
  // Past it: purged, recorded, and only once.
  await db.update(organizations).set({ personRetentionDays: 90 });
  expect(await purge("pat")).toBe(true);
  expect(await purge("pat")).toBe(false);
  expect(await db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.personPurged"))).toEqual([{ details: { userId: "pat" } }]);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("a purge and a tick's claim that deadlock both go on: whichever is rolled back is tried again", async () => {
  const owner = await ownerContext();
  const { db, organizationId } = owner;
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, organizationId]]) };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: owner },
  );
  const pat = await personContext(owner, "pat", "manager");
  await personContext(owner, "sam", "member");
  // Pat's trigger on a table's new rows: the fires the tick records for it are Pat's.
  const clients = await call(router.tables.create, { name: "Clients" }, { context: pat });
  await call(router.tables.setPrimitive, { id: clients.id, primitive: true }, { context: pat });
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: pat });
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "New client", instructions: "Welcome them.", config: { kind: "primitive", tableId: clients.id, operations: ["created"] } },
    { context: pat },
  );
  await call(router.organization.archiveMember, { userId: "pat" }, { context: named });
  await call(router.organization.archiveMember, { userId: "sam" }, { context: named });
  const now = Date.now();
  await db
    .update(user)
    .set({ archivedAt: new Date(now - 100 * day) })
    .where(inArray(user.id, ["pat", "sam"]));
  await call(router.rows.create, { tableId: clients.id, values: {} }, { context: owner });
  const scheduler = new Scheduler(db, owner.engine);
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const people = async () =>
    (
      await db
        .select({ id: user.id })
        .from(user)
        .where(inArray(user.id, ["pat", "sam"]))
    ).map((u) => u.id);
  // The order that deadlocks: the tick, holding the row's event, waits for Pat's trigger; the purge
  // deletes Pat, then waits for it too, to clear its owner; once it is let go, the tick takes it and
  // records Pat's fire, which waits for Pat's row.
  const results = await forced(
    db,
    (tx) => tx.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, trigger.id)).for("update"),
    () => scheduler.claim(),
    () => purgeArchivedPeople(owner, new Date(now)),
  );
  // Neither throws: PostgreSQL rolls back one of them, the purge's person waits for the next night
  // (`people.purge deferred`) or the claim for the next tick (`scheduler.claim failed`).
  expect(results).toEqual([null, null]);
  expect(t.logs().filter((r) => r.attributes["db.response.status_code"] === "40P01")).toHaveLength(1);
  expect(await people()).not.toContain("sam");
  await purgeArchivedPeople(owner, new Date(now));
  expect(await people()).toEqual([]);
  // The row's event is claimed once, by the tick that won or at its next claim: one fire of Pat's trigger, and processed.
  await scheduler.claim();
  expect(await db.select({ id: eventFires.id }).from(eventFires).where(eq(eventFires.triggerId, trigger.id))).toHaveLength(1);
  expect(
    await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.tableId, clients.id), isNull(events.processedAt))),
  ).toEqual([]);
});

test("a person whose purge deadlocks waits for the next night while the others go; any other failure stops the purge", async () => {
  const owner = await ownerContext();
  const { db, organizationId } = owner;
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, organizationId]]) };
  await personContext(owner, "pat", "member");
  await personContext(owner, "sam", "member");
  await call(router.organization.archiveMember, { userId: "pat" }, { context: named });
  await call(router.organization.archiveMember, { userId: "sam" }, { context: named });
  const now = Date.now();
  await db
    .update(user)
    .set({ archivedAt: new Date(now - 100 * day) })
    .where(inArray(user.id, ["pat", "sam"]));
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const left = async () =>
    (
      await db
        .select({ id: user.id })
        .from(user)
        .where(inArray(user.id, ["pat", "sam"]))
    ).length;
  // As Drizzle throws it: the database's error, with its SQLSTATE, as the cause.
  const deadlock = new Error("Failed query", { cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }) });
  const execute = vi.spyOn(db, "execute");
  onTestFinished(() => execute.mockRestore());
  // Whoever goes first deadlocks: the other is purged after it, the same night.
  execute.mockRejectedValueOnce(deadlock);
  expect(await purgeArchivedPeople(owner, new Date(now))).toEqual({ purged: 1 });
  expect(await left()).toBe(1);
  expect(t.logs().filter((r) => r.body === "people.purge deferred" && r.attributes["db.response.status_code"] === "40P01")).toHaveLength(1);
  execute.mockRejectedValueOnce(new Error("connection lost"));
  await expect(purgeArchivedPeople(owner, new Date(now))).rejects.toThrow("connection lost");
  expect(await purgeArchivedPeople(owner, new Date(now))).toEqual({ purged: 1 });
  expect(await left()).toBe(0);
});
