// @module-tag long-running
import { call } from "@orpc/server";
import { eq, getTableColumns, getTableName, inArray, is, isNotNull, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import { agent, type History, type Setup, trigger } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { signedInAs } from "../runners/test-support.ts";
import { readableIds } from "../workspace/access.ts";
import { fixture, load, marked, naming, type Owner, setUp, withOthers } from "./test-support.ts";
import { exported } from "./test-support-compare.ts";

// Who reads each thing only some may read, before an export and after its import: exactly the same people, never more, on an
// install alone and on one with other workspaces, once whoever was invited accepted.

/** The columns that decide who reads a row: each kind they make is listed below, so a new one fails until it is. */
const DECIDING = /^(managers_only|conversation_id|shared_at|addressee_id|access|apart|sign_in_mode|private_opened_by)$/;
/** Of these, what decides nothing a person reads: which conversations a chat read, and what an import holds (no procedure reads it). */
const NOT_READ = new Set(["conversation_reads.conversation_id", "held_records.conversation_id"]);
/**
 * What no archive carries, so nobody reads it after a move (`archive/tables.ts`): a person's own accounts, and a trigger's use of
 * one; and a runner's and a harness's access, Workspace for every one until one can be made Private.
 */
const LEFT = ["tool_sign_ins.user_id", "triggers.private_opened_by", "runners.access", "harnesses.access"];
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
const agentsRead = async (at: Reader) => (await call(router.agents.list, undefined, { context: at })).map((a) => a.name).sort();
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
  "pages.access": async (at) => (await call(router.pages.list, undefined, { context: at })).map((p) => p.title).sort(),
  "agents.access": agentsRead,
  "workflows.access": async (at) => (await call(router.workflows.list, undefined, { context: at })).map((w) => w.name).sort(),
  "skill_packages.access": async (at) => (await call(router.skills.list, undefined, { context: at })).map((s) => s.name).sort(),
  "triggers.access": async (at) => {
    const found: string[] = [];
    for (const agent of await call(router.agents.list, undefined, { context: at }))
      for (const t of await call(router.triggers.list, { agentId: agent.id }, { context: at })) found.push(`${agent.name}: ${t.name}`);
    return found.sort();
  },
  "questions.apart": async (at) => made(at, db.questions, await call(router.questions.list, { status: "all" }, { context: at })),
  "tools.access": async (at) => (await call(router.tools.list, undefined, { context: at })).map((t) => t.name).sort(),
  "tools.sign_in_mode": async (at) => (await call(router.tools.list, undefined, { context: at })).map((t) => `${t.name} ${t.signInMode}`).sort(),
};

test("each column that decides who reads a row has its kind listed here", () => {
  const deciding: string[] = [];
  for (const table of Object.values(db))
    if (is(table, PgTable))
      for (const column of Object.values(getTableColumns(table))) if (DECIDING.test(column.name)) deciding.push(`${getTableName(table)}.${column.name}`);
  for (const column of LEFT) if (!deciding.includes(column)) deciding.push(column);
  expect(Object.keys(READERS).sort()).toEqual([...deciding.filter((c) => !NOT_READ.has(c) && !LEFT.includes(c)), ...OWN].sort());
});

/** Bob's own and the managers': a run only managers read, his chat, memory and page, and an item passed to him. */
function shaped(given: Setup & History) {
  marked(given);
  const job = given.jobs.find((j) => j.conversationId === null && j.id !== "j2")!;
  job.managersOnly = true;
  // Ada passed her item to Bob, asked apart as one about his own account is.
  Object.assign(
    given.questions.find((q) => q.route?.reason === "passed")!,
    { addresseeId: "p2", apart: true },
  );
  // Bob's private agent, a private button on it and a private schedule on the workspace's, and a tool where each connects their own account.
  given.agents.push({ ...agent, id: "ag3", ownerId: "p2", access: "private", name: "Bob's notes", plugin: null, consults: [], escalations: [] });
  // And one of his on a list that names nobody else: the loader's until he accepts, his alone then.
  given.agents.push({ ...agent, id: "ag4", ownerId: "p2", access: "custom", name: "Bob's ledger", plugin: null, consults: [], escalations: [] });
  given.triggers.push(trigger("tr8", { ownerId: "p2", access: "private", agentId: "ag3", name: "Bob's button" }));
  given.triggers.push({ ...given.triggers.find((t) => t.id === "tr2")!, id: "tr9", ownerId: "p2", access: "private", name: "Bob's morning", plugin: null });
  given.workflows.push({ ...given.workflows.find((w) => w.id === "w1")!, id: "w9", ownerId: "p2", access: "private", name: "Bob's flow" });
  // Bob's private skill.
  given.skills.push({
    ...given.skills.find((k) => k.id === "sk1")!,
    id: "sk9",
    ownerId: "p2",
    access: "private",
    name: "bobs-notes",
    pluginId: null,
    upstream: [],
  });
  const calendar = given.tools.find((t) => t.id === "tl3")!;
  given.tools.push({
    ...calendar,
    id: "tl9",
    name: "Own mail",
    url: "https://mail.example.com/mcp",
    oauthStatus: null,
    signedInAt: null,
    signedInById: null,
    connectedById: null,
    signInMode: "private",
  } as typeof calendar);
}
/** Of Bob's private things, what the owner reads: nothing. */
const BOBS = ["Bob's notes", "Bob's button", "Bob's morning", "Bob's flow"];
const seesNoneOfBobs = (found: Record<string, { owner: string[] }>) =>
  expect(
    [...found["agents.access"]!.owner, ...found["triggers.access"]!.owner, ...(found["workflows.access"]?.owner ?? [])].filter((name) =>
      BOBS.some((b) => name.includes(b)),
    ),
  ).toEqual([]);
/** Nothing of anyone's own account came: no sign-in, and no trigger uses one. */
async function noOwnAccount(at: Reader) {
  expect(await at.db.select().from(db.toolSignIns).where(eq(db.toolSignIns.workspaceId, at.workspaceId))).toEqual([]);
  const opened = await at.db.select({ by: db.triggers.privateOpenedBy }).from(db.triggers).where(isNotNull(db.triggers.privateOpenedBy));
  expect(opened).toEqual([]);
}
/** Bob, with an account here before anything is loaded, as each install has him. */
const withBob = async (at: Owner) => {
  await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com", emailVerified: true });
  const bob = await signedInAs(at, "bob");
  return { ...at, ownerId: "bob", headers: naming(bob.headers, at) };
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

// Loads or checks a whole file more than once: past a minute on a CI shard.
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
  expect(passed!.apart).toBe(true);
  // Bob's private agent and triggers are his alone, and the tool says each connects their own.
  seesNoneOfBobs(before);
  expect(before["agents.access"]!.bob).toContain("Bob's notes");
  expect(before["skill_packages.access"]!.bob).toContain("bobs-notes");
  expect(before["skill_packages.access"]!.owner).not.toContain("bobs-notes");
  expect(before["triggers.access"]!.bob).toEqual(expect.arrayContaining(["Bob's notes: Bob's button", expect.stringMatching(/: Bob's morning$/)]));
  expect(before["tools.sign_in_mode"]!.owner).toContain("Own mail private");
  const file = await exported(first);

  const alone = await setUp();
  const bobAlone = await withBob(alone);
  await load(alone, file);
  expect(await readers({ owner: alone, bob: bobAlone })).toEqual(before);
  await noOwnAccount(alone);

  const beside = await withOthers();
  const bobBeside = await withBob(beside);
  const done = await load(beside, file);
  // Until Bob accepts, nobody reads his private things, nothing of them runs, and no account of his is here.
  seesNoneOfBobs({ "agents.access": { owner: await agentsRead(beside) }, "triggers.access": { owner: await READERS["triggers.access"]!(beside) } });
  expect(await READERS["skill_packages.access"]!(beside)).not.toContain("bobs-notes");
  const skill = await beside.db.select().from(db.skillPackages).where(eq(db.skillPackages.name, "bobs-notes"));
  expect(skill.map((k) => [k.access, k.ownerId])).toEqual([["private", null]]);
  const bobs = await beside.db.select().from(db.agents).where(eq(db.agents.name, "Bob's notes"));
  expect(bobs.map((a) => [a.access, a.ownerId])).toEqual([["private", null]]);
  const waiting = await beside.db.select().from(db.triggers).where(inArray(db.triggers.name, BOBS));
  expect(waiting.map((t) => [t.name, t.access, t.ownerId, t.kind === "manual" || !t.enabled]).sort()).toEqual([
    ["Bob's button", "private", null, true],
    ["Bob's morning", "private", null, true],
  ]);
  await noOwnAccount(beside);
  // Until its owner accepts the invitation, a Custom item belongs to the person who loaded the copy.
  const ledger = () => beside.db.select({ ownerId: db.agents.ownerId }).from(db.agents).where(eq(db.agents.name, "Bob's ledger"));
  expect(await ledger()).toEqual([{ ownerId: beside.ownerId }]);
  expect(await agentsRead(beside)).toContain("Bob's ledger");
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bobBeside });
  expect(await ledger()).toEqual([{ ownerId: "bob" }]);
  expect(await agentsRead(beside)).not.toContain("Bob's ledger");
  expect(await readers({ owner: beside, bob: bobBeside })).toEqual(before);
  await noOwnAccount(beside);
});
