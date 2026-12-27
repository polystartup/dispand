import { call } from "@orpc/server";
import { eq, getTableColumns, getTableName, inArray, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import type { History, Setup } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { signedInAs } from "../runners/test-support.ts";
import { readableIds } from "../workspace/access.ts";
import { fixture, load, marked, naming, type Owner, setUp, withOthers } from "./test-support.ts";
import { exported } from "./test-support-compare.ts";

// Who reads each thing only some may read, before an export and after its import: exactly the same people, never more, on an
// install alone and on one with other workspaces, once whoever was invited accepted.

/** The columns that decide who reads a row: each kind they make is listed below, so a new one fails until it is. */
const DECIDING = /^(managers_only|conversation_id|shared_at|addressee_id)$/;
/** Of these, what decides nothing a person reads: which conversations a chat read, and what an import holds (no procedure reads it). */
const NOT_READ = new Set(["conversation_reads.conversation_id", "held_records.conversation_id"]);
/** A person's own things, whose owner column decides it but is named as any other. */
const OWN = ["memories.person_id", "pages.owner_id"];

type Reader = Owner;
const ID = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/;
/** Every id in what a procedure answered. */
function idsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === "string" && ID.test(value)) found.add(value);
  else if (Array.isArray(value)) for (const v of value) idsIn(v, found);
  else if (value && typeof value === "object") for (const v of Object.values(value)) idsIn(v, found);
  return found;
}
/** Of the rows of `table` a reader was given, what says the same on both installs: when each was made. */
async function made(at: Reader, table: typeof db.questions | typeof db.notes, answer: unknown): Promise<string[]> {
  const ids = [...idsIn(answer)];
  if (!ids.length) return [];
  const rows = await at.db.select({ createdAt: table.createdAt }).from(table).where(inArray(table.id, ids));
  return rows.map((r) => r.createdAt.toISOString()).sort();
}
async function runsRead(at: Reader): Promise<string[]> {
  const all = await at.db.select().from(db.runs).where(eq(db.runs.workspaceId, at.workspaceId));
  const open = await readableIds(
    at,
    all.map((r) => r.id),
  );
  return all
    .filter((r) => open.has(r.id))
    .map((r) => `${r.createdAt.toISOString()} ${r.status} ${r.source} ${r.agentName ?? ""} ${r.managersOnly}`)
    .sort();
}
const READERS: Record<string, (at: Reader) => Promise<string[]>> = {
  "tables.managers_only": async (at) => (await call(router.tables.list, undefined, { context: at })).map((t) => t.name).sort(),
  "runs.managers_only": runsRead,
  "runs.conversation_id": runsRead,
  "runs.shared_at": runsRead,
  "questions.addressee_id": async (at) => made(at, db.questions, await call(router.questions.list, { status: "all" }, { context: at })),
  "notes.addressee_id": async (at) => made(at, db.notes, await call(router.notes.list, undefined, { context: at })),
  "memories.person_id": async (at) => {
    const found: string[] = [];
    for (const agent of await call(router.memories.mine, undefined, { context: at }))
      for (const m of (await call(router.memories.list, { scope: "person", agentId: agent.id }, { context: at })).entries)
        found.push(`${agent.name} ${m.path}`);
    return found.sort();
  },
  "pages.owner_id": async (at) => (await call(router.pages.list, undefined, { context: at })).map((p) => p.title).sort(),
};

test("each column that decides who reads a row has its kind listed here", () => {
  const deciding: string[] = [];
  for (const table of Object.values(db))
    if (is(table, PgTable))
      for (const column of Object.values(getTableColumns(table))) if (DECIDING.test(column.name)) deciding.push(`${getTableName(table)}.${column.name}`);
  expect(Object.keys(READERS).sort()).toEqual([...deciding.filter((c) => !NOT_READ.has(c)), ...OWN].sort());
});

/** Bob's own and the managers': a run only managers read, his chat, memory and page, and an item passed to him. */
function shaped(given: Setup & History) {
  marked(given);
  const job = given.jobs.find((j) => j.conversationId === null && j.id !== "j2")!;
  job.managersOnly = true;
  // Ada passed her item to Bob.
  given.questions.find((q) => q.route?.reason === "passed")!.addresseeId = "p2";
}
/** Bob, with an account here before anything is loaded, as each install has him. */
const withBob = async (at: Owner) => {
  await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com", emailVerified: true });
  const bob = await signedInAs(at, "bob");
  return { ...at, ownerId: "bob", headers: naming(bob.headers, at) } as Owner;
};
const linkOf = (done: Awaited<ReturnType<typeof load>>, email: string) => {
  const person = done.people.listed.find((p) => p.email === email);
  if (person?.is !== "invited") throw new Error(`${email} isn't invited`);
  return person.link.split("#")[1]!;
};
async function readers(people: { owner: Reader; bob: Reader }) {
  const found: Record<string, { owner: string[]; bob: string[] }> = {};
  for (const [kind, read] of Object.entries(READERS)) found[kind] = { owner: await read(people.owner), bob: await read(people.bob) };
  return found;
}

test("who reads each kind only some may read is the same after an import as before its export, alone and beside other workspaces", async () => {
  const first = await setUp();
  const bob = await withBob(first);
  await load(first, await fixture(shaped));
  const before = await readers({ owner: first, bob });
  // Each kind says something to someone, and something is kept from Bob.
  for (const [kind, by] of Object.entries(before)) expect(by.owner.length + by.bob.length, kind).toBeGreaterThan(0);
  expect(before["tables.managers_only"]!.bob.length).toBeLessThan(before["tables.managers_only"]!.owner.length);
  expect(before["runs.managers_only"]!.owner).not.toEqual(before["runs.managers_only"]!.bob);
  // The marks are there before the export, each read as they say: the file can't drop one unseen.
  const [marked] = await first.db.select().from(db.runs).where(eq(db.runs.managersOnly, true));
  expect(await readableIds(first, [marked!.id])).toEqual(new Set([marked!.id]));
  expect(await readableIds(bob, [marked!.id])).toEqual(new Set());
  const [passed] = await first.db
    .select()
    .from(db.questions)
    .where(sql`${db.questions.route}->>'reason' = 'passed'`);
  expect(passed!.addresseeId).toBe("bob");
  expect(before["questions.addressee_id"]!.bob).toContain(passed!.createdAt.toISOString());
  const file = await exported(first);

  const alone = await setUp();
  const bobAlone = await withBob(alone);
  await load(alone, file);
  expect(await readers({ owner: alone, bob: bobAlone })).toEqual(before);

  const beside = await withOthers();
  const bobBeside = await withBob(beside);
  const done = await load(beside, file);
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bobBeside });
  expect(await readers({ owner: beside, bob: bobBeside })).toEqual(before);
});
