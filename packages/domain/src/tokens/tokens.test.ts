import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { accessTokens, audit, organizationMembers, user, workspaceMembers } from "../db/schema.ts";
import { PAGE_POWERS } from "../pages/powers.ts";
import { router } from "../rpc/router.ts";
import { failingAudit, jobIdentity, ownerContext, personContext, recordingDb, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { findAccessToken } from "./tokens.ts";

const DAY = 24 * 3600_000;
const missing = { code: "NOT_FOUND" };
const pooled = !!process.env.DISPAND_TEST_DATABASE_URL;

type Owner = Awaited<ReturnType<typeof ownerContext>>;
type Groups = ("jobs" | "rows" | "audit" | "usage")[];

const make = (context: Owner, name = "Nightly export", groups: Groups = ["jobs"]) =>
  call(router.accessTokens.create, { name, days: 30, groups }, { context, path: ["accessTokens", "create"] });
const list = (context: Owner) => call(router.accessTokens.list, undefined, { context });
const revoke = (context: Owner, tokenId: string) => call(router.accessTokens.revoke, { tokenId }, { context });
/** The person's requests, naming the workspace. */
const at = (context: Owner, workspaceId: string): Owner => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId, [WORKSPACE_HEADER]: workspaceId }),
});
const ids = (tokens: { id: string }[] | null) => tokens?.map((t) => t.id).sort() ?? null;
const held = async (db: Db) => ids(await db.select({ id: accessTokens.id }).from(accessTokens));
/** The Audit rows about tokens, oldest first. */
const tokenRows = (db: Db) =>
  db
    .select({ action: audit.action, id: audit.resourceId, workspaceId: audit.workspaceId, ownerId: audit.ownerId, actor: audit.actor, details: audit.details })
    .from(audit)
    .where(eq(audit.resourceType, "token"))
    .orderBy(audit.at, audit.id);

test("a token is shown once, by the call that makes it; it answers for its person, workspace and groups until its end", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const made = await call(router.accessTokens.create, { name: "  Nightly export ", days: 90, groups: ["rows", "jobs", "rows"] }, { context: pat });
  expect(made.token).toMatch(/^dpt_[A-Za-z0-9_-]{43}$/);
  expect(made).toMatchObject({ name: "Nightly export", groups: ["jobs", "rows"], prefix: made.token.slice(0, 8), lastUsedAt: null });
  expect(made.endsAt.getTime() - made.createdAt.getTime()).toBe(90 * DAY);
  const { token, ...shown } = made;
  expect(await list(pat)).toEqual({ mine: [shown], others: null });
  expect(await findAccessToken(owner.db, token)).toEqual({
    id: made.id,
    userId: "pat",
    organizationId: owner.organizationId,
    workspaceId: owner.workspaceId,
    role: "member",
    groups: ["jobs", "rows"],
  });
  expect(await tokenRows(owner.db)).toEqual([
    {
      action: "token.created",
      id: made.id,
      workspaceId: owner.workspaceId,
      ownerId: "pat",
      actor: { type: "user", userId: "pat" },
      details: { tokenName: "Nightly export", groups: "jobs,rows" },
    },
  ]);
});

test("a token needs a name, one of the three ends and a known group", async () => {
  const owner = await ownerContext();
  const good = { name: "Export", days: 30 as const, groups: ["jobs"] as Groups };
  for (const bad of [{ name: " " }, { name: "x".repeat(101) }, { days: 31 }, { days: undefined }, { groups: [] }, { groups: ["people"] }]) {
    await expect(call(router.accessTokens.create, { ...good, ...bad } as never, { context: owner }), JSON.stringify(bad)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
  expect(await held(owner.db)).toEqual([]);
});

test("only a manager chooses the groups that need one, and a reader makes no token", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const mia = await personContext(owner, "mia", "manager");
  const rae = await personContext(owner, "rae", "reader");
  for (const group of ["audit", "usage"] as const) await expect(make(pat, "Export", ["jobs", group])).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(make(rae)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await held(owner.db)).toEqual([]);
  expect((await make(mia, "Export", ["audit", "usage"])).groups).toEqual(["audit", "usage"]);
  expect((await make(owner, "Export", ["audit"])).groups).toEqual(["audit"]);
});

test("a token is refused past its end, for a reader and for someone archived, and gives the role its person has now", async () => {
  const owner = await ownerContext();
  const { db } = owner;
  const mia = await personContext(owner, "mia", "manager");
  const { id, token } = await make(mia);
  const role = async () => (await findAccessToken(db, token))?.role ?? null;
  const become = (to: "manager" | "member" | "reader") => db.update(workspaceMembers).set({ role: to }).where(eq(workspaceMembers.userId, "mia"));
  expect(await role()).toBe("manager");
  await become("member");
  expect(await role()).toBe("member");
  await become("reader");
  expect(await role()).toBeNull();
  await become("member");
  await db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "mia"));
  expect(await role()).toBeNull();
  await db.update(user).set({ archivedAt: null }).where(eq(user.id, "mia"));
  expect(await role()).toBe("member");
  await db.update(accessTokens).set({ endsAt: new Date() }).where(eq(accessTokens.id, id));
  expect(await role()).toBeNull();
  // Past its end it just stops: no row says so.
  expect((await tokenRows(db)).map((r) => r.action)).toEqual(["token.created"]);
});

test("a bearer not shaped as an access token is refused before any query", { tags: ["pglite-only"] }, async () => {
  const { db, statements } = await recordingDb();
  const body = "a".repeat(43);
  for (const bearer of ["", body, `dc_${body}`, `dpt_${body}a`, `dpt_${body.slice(1)}`, `Bearer dpt_${body}`, `dpt_${body}\n`, `dpt_${body.slice(1)}!`])
    expect(await findAccessToken(db, bearer), bearer).toBeNull();
  expect(statements).toEqual([]);
  // One of the right shape that nobody made is looked up, and refused.
  expect(await findAccessToken(db, `dpt_${body}`)).toBeNull();
  expect(statements).toHaveLength(1);
});

test("the last use is written at most once a minute", async () => {
  const owner = await ownerContext();
  const { id, token } = await make(owner);
  const used = async () => (await list(owner)).mine[0]!.lastUsedAt;
  const set = (lastUsedAt: Date) => owner.db.update(accessTokens).set({ lastUsedAt }).where(eq(accessTokens.id, id));
  await findAccessToken(owner.db, token);
  expect(Date.now() - (await used())!.getTime()).toBeLessThan(30_000);
  const recent = new Date(Date.now() - 20_000);
  await set(recent);
  await findAccessToken(owner.db, token);
  expect(await used()).toEqual(recent);
  await set(new Date(Date.now() - 61_000));
  await findAccessToken(owner.db, token);
  expect(Date.now() - (await used())!.getTime()).toBeLessThan(30_000);
});

test("a member lists and revokes only their own; a manager also those of their workspace, by person; a revoked token stops at once", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const mia = await personContext(owner, "mia", "manager");
  const pats = await make(pat, "Pat's");
  const pats2 = await make(pat, "Pat's other");
  const owners = await make(owner, "Ada's");

  const asPat = await list(pat);
  expect([ids(asPat.mine), asPat.others]).toEqual([[pats.id, pats2.id].sort(), null]);
  await expect(revoke(pat, owners.id)).rejects.toMatchObject(missing);
  const asMia = await list(mia);
  expect(asMia.mine).toEqual([]);
  expect(asMia.others?.map((t) => [t.id, t.person]).sort()).toEqual(
    [
      [owners.id, "Ada"],
      [pats.id, "pat"],
      [pats2.id, "pat"],
    ].sort(),
  );

  expect(await revoke(pat, pats.id)).toEqual({ revoked: true });
  expect(await revoke(mia, pats2.id)).toEqual({ revoked: true });
  expect(await findAccessToken(owner.db, pats.token)).toBeNull();
  expect(await findAccessToken(owner.db, pats2.token)).toBeNull();
  await expect(revoke(pat, pats.id)).rejects.toMatchObject(missing);
  expect(await held(owner.db)).toEqual([owners.id]);
  const row = { action: "token.revoked", workspaceId: owner.workspaceId, ownerId: "pat" };
  expect((await tokenRows(owner.db)).filter((r) => r.action === "token.revoked")).toEqual([
    { ...row, id: pats.id, actor: { type: "user", userId: "pat" }, details: { tokenName: "Pat's", groups: "jobs", by: "self" } },
    { ...row, id: pats2.id, actor: { type: "user", userId: "mia" }, details: { tokenName: "Pat's other", groups: "jobs", by: "manager" } },
  ]);
});

test("a token is revoked while its workspace is held, and stops at once; none is made there meanwhile", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const pats = await make(pat, "Pat's");
  await setHeld(owner, true);
  expect(await revoke(pat, pats.id)).toEqual({ revoked: true });
  expect(await findAccessToken(owner.db, pats.token)).toBeNull();
  await expect(make(pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.held" } });
  // The held workspace takes no Audit row.
  expect((await tokenRows(owner.db)).filter((r) => r.action === "token.revoked")).toEqual([]);
});

test("a reader lists and revokes only their own tokens, made before they only read, and makes none", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const rae = await personContext(owner, "rae", "manager");
  const pats = await make(pat, "Pat's");
  const raes = await make(rae, "Rae's", ["jobs", "audit"]);
  const raes2 = await make(rae, "Rae's other");
  await owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "rae"));
  const seen = await list(rae);
  expect([ids(seen.mine), seen.others]).toEqual([[raes.id, raes2.id].sort(), null]);
  await expect(revoke(rae, pats.id)).rejects.toMatchObject(missing);
  await expect(make(rae)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
  expect(await revoke(rae, raes.id)).toEqual({ revoked: true });
  expect(await held(owner.db)).toEqual([pats.id, raes2.id].sort());
  expect((await tokenRows(owner.db)).filter((r) => r.action === "token.revoked")).toEqual([
    {
      action: "token.revoked",
      id: raes.id,
      workspaceId: owner.workspaceId,
      ownerId: "rae",
      actor: { type: "user", userId: "rae" },
      details: { tokenName: "Rae's", groups: "jobs,audit", by: "self" },
    },
  ]);
  // Out of the workspace, they are told nothing of it.
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "rae"));
  await expect(list(rae)).rejects.toMatchObject(missing);
  await expect(revoke(rae, raes2.id)).rejects.toMatchObject(missing);
});

test("a token of another workspace is neither listed nor revoked here, and never answers for this one", async () => {
  const owner = await ownerContext();
  const { a, b } = await secondWorkspace(owner);
  const pat = await personContext(owner, "pat", "member");
  await owner.db.insert(workspaceMembers).values({ workspaceId: b.workspaceId, userId: "pat", role: "manager" });
  const [here, there] = [at(pat, a.workspaceId), at(pat, b.workspaceId)];
  const made = await make(there, "There", ["audit"]);
  const seen = await list(here);
  expect([seen.mine, seen.others]).toEqual([[], null]);
  expect((await list(a)).others).toEqual([]);
  await expect(revoke(here, made.id)).rejects.toMatchObject(missing);
  await expect(revoke(a, made.id)).rejects.toMatchObject(missing);
  expect(await findAccessToken(owner.db, made.token)).toMatchObject({ workspaceId: b.workspaceId, role: "manager" });
  // Out of that workspace, still a member of this one: the token answers for neither.
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, b.workspaceId));
  expect(await findAccessToken(owner.db, made.token)).toBeNull();
});

test("no Job makes, lists or revokes a token, and no built page's code calls these", async () => {
  const owner = await ownerContext();
  const made = await make(owner);
  const job = { ...owner, job: await jobIdentity(owner) };
  for (const attempt of [() => make(job), () => list(job), () => revoke(job, made.id)]) await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await held(owner.db)).toEqual([made.id]);
  expect(Object.values(PAGE_POWERS).flatMap((p) => p.calls.filter((c) => /token/i.test(c)))).toEqual([]);
});

test("the token and its digest reach no span, log, metric or Audit row, and the token no table", async () => {
  const owner = await ownerContext();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { id, token } = await make(owner);
  expect(await findAccessToken(owner.db, token)).not.toBeNull();
  await list(owner);
  await expect(revoke(owner, token)).rejects.toMatchObject(missing);
  /** Everything the database holds, by table. */
  const stored = async () => {
    const { rows } = (await owner.db.execute(sql`select tablename from pg_tables where schemaname = 'public'`)) as unknown as { rows: { tablename: string }[] };
    const all = new Map<string, string>();
    for (const { tablename } of rows) {
      const { rows: held } = (await owner.db.execute(sql.raw(`select coalesce(json_agg(t), '[]')::text as held from "${tablename}" t`))) as unknown as {
        rows: { held: string }[];
      };
      all.set(tablename, held[0]!.held);
    }
    return all;
  };
  const secret = token.slice(4);
  const digest = createHash("sha256").update(token).digest("hex");
  const tables = await stored();
  // The digest is where the lookup reads it, and nowhere else.
  expect([...tables].filter(([, rows]) => rows.includes(digest)).map(([name]) => name)).toEqual(["access_tokens"]);
  expect([...tables].filter(([, rows]) => rows.includes(secret)).map(([name]) => name)).toEqual([]);
  await revoke(owner, id);
  expect([...(await stored())].filter(([, rows]) => rows.includes(digest) || rows.includes(secret))).toEqual([]);
  const sent = await t.all();
  expect(sent).toContain("accessTokens.create");
  expect(sent).not.toContain(secret);
  expect(sent).not.toContain(digest);
});

/** Pat, with a token here and one in a second workspace of the organization, the owner's calls naming the organization. */
async function tokensInTwo() {
  const owner = await ownerContext();
  const { a, b } = await secondWorkspace(owner);
  const pat = await personContext(owner, "pat", "member");
  await owner.db.insert(workspaceMembers).values({ workspaceId: b.workspaceId, userId: "pat", role: "member" });
  const here = await make(at(pat, a.workspaceId), "Here");
  const there = await make(at(pat, b.workspaceId), "There");
  const place = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  const ended = async () =>
    (await tokenRows(owner.db))
      .filter((r) => r.action === "token.ended")
      .map((r) => ({ id: r.id, workspaceId: r.workspaceId, ownerId: r.ownerId, actor: r.actor, details: r.details }));
  /** The row of a token ended by the owner. */
  const row = (token: typeof here, workspaceId: string) => ({
    id: token.id,
    workspaceId,
    ownerId: "pat",
    actor: { type: "user", userId: owner.ownerId },
    details: { tokenName: token.name, groups: "jobs", reason: "accessLost" },
  });
  return { owner: a, db: owner.db, a, b, pat, here, there, place, ended, row };
}

test("taking a person off a workspace ends their tokens there, and only there: added again, they find none", async () => {
  const s = await tokensInTwo();
  await call(router.workspace.removePerson, { ...s.place, userId: "pat" }, { context: s.owner });
  expect(await held(s.db)).toEqual([s.there.id]);
  expect(await s.ended()).toEqual([s.row(s.here, s.a.workspaceId)]);
  await call(router.organization.assign, { userId: "pat", workspaceId: s.a.workspaceId, role: "member" }, { context: s.owner });
  expect((await list(at(s.pat, s.a.workspaceId))).mine).toEqual([]);
  expect(await findAccessToken(s.db, s.here.token)).toBeNull();
  expect(await findAccessToken(s.db, s.there.token)).not.toBeNull();
  await call(router.organization.unassign, { userId: "pat", workspaceId: s.b.workspaceId }, { context: s.owner });
  expect(await held(s.db)).toEqual([]);
  expect(await s.ended()).toEqual([s.row(s.here, s.a.workspaceId), s.row(s.there, s.b.workspaceId)]);
});

test.each(["removeMember", "archiveMember"] as const)("a person out of the organization (%s) leaves no token in any of its workspaces", async (how) => {
  const s = await tokensInTwo();
  if (how === "removeMember") await call(router.organization.removeMember, { userId: "pat" }, { context: s.owner });
  else await call(router.organization.archiveMember, { userId: "pat" }, { context: s.owner });
  expect(await held(s.db)).toEqual([]);
  const rows = await s.ended();
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([s.row(s.here, s.a.workspaceId), s.row(s.there, s.b.workspaceId)]));
});

test("a former owner keeps their tokens only where they are still assigned", async () => {
  const s = await tokensInTwo();
  await s.db.insert(workspaceMembers).values({ workspaceId: s.a.workspaceId, userId: s.owner.ownerId, role: "member" });
  const kept = await make(s.a, "Kept");
  const lost = await make(s.b, "Lost");
  await call(router.organization.transferOwnership, { userId: "pat" }, { context: s.owner });
  expect(await held(s.db)).toEqual([s.here.id, s.there.id, kept.id].sort());
  expect(await s.ended()).toEqual([{ ...s.row(lost, s.b.workspaceId), ownerId: s.owner.ownerId }]);
});

test("a manager's token reads no manager-only group while its person is a member, and all of its groups once they manage again", async () => {
  const s = await tokensInTwo();
  const { workspaceId } = s.a;
  const assign = (by: Owner, userId: string, role: "manager" | "member") => call(router.organization.assign, { userId, workspaceId, role }, { context: by });
  const gives = async (token: string) => {
    const found = await findAccessToken(s.db, token);
    return found && { role: found.role, groups: found.groups };
  };
  const all: Groups = ["jobs", "audit", "usage"];
  await assign(s.owner, "pat", "manager");
  const pats = await make(at(s.pat, workspaceId), "Pat's", all);
  expect(await gives(pats.token)).toEqual({ role: "manager", groups: all });
  await assign(s.owner, "pat", "member");
  expect(await gives(pats.token)).toEqual({ role: "member", groups: ["jobs"] });
  await assign(s.owner, "pat", "manager");
  expect(await gives(pats.token)).toEqual({ role: "manager", groups: all });

  // A former owner who stays a member, then manages.
  const formerId = s.owner.ownerId;
  await assign(s.owner, formerId, "member");
  const formers = await make(s.owner, "Ada's", all);
  expect(await gives(formers.token)).toEqual({ role: "owner", groups: all });
  await call(router.organization.transferOwnership, { userId: "pat" }, { context: s.owner });
  expect(await gives(formers.token)).toEqual({ role: "member", groups: ["jobs"] });
  await assign(at(s.pat, workspaceId), formerId, "manager");
  expect(await gives(formers.token)).toEqual({ role: "manager", groups: all });
});

test("a removal and the end of the person's tokens commit together, or not at all", async () => {
  const s = await tokensInTwo();
  const failing = failingAudit(s.db, "token.ended");
  onTestFinished(() => failing.mockRestore());
  await expect(call(router.workspace.removePerson, { ...s.place, userId: "pat" }, { context: s.owner })).rejects.toThrow();
  await expect(call(router.organization.removeMember, { userId: "pat" }, { context: s.owner })).rejects.toThrow();
  failing.mockRestore();
  expect(await held(s.db)).toEqual([s.here.id, s.there.id].sort());
  expect(await s.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "pat"))).toHaveLength(2);
  expect(await s.db.select().from(organizationMembers).where(eq(organizationMembers.userId, "pat"))).toHaveLength(1);
});

// Two transactions at once: only a PostgreSQL server runs them so (PGlite has one connection).
test.runIf(pooled)("a token made while its person is being removed doesn't outlive the removal", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const place = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const holding = new Promise<void>((resolve) => (locked = resolve));
  const waiting = async () => {
    const { rows } = (await owner.db.execute(
      sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )) as unknown as { rows: { n: number }[] };
    return rows[0]!.n;
  };
  // The table is held against inserts, so the make has read its person's role and waits to write its token.
  const holder = owner.db.transaction(async (tx) => {
    await tx.execute(sql`lock table access_tokens in share mode`);
    locked();
    await gate;
  });
  await holding;
  const making = make(pat);
  await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 10_000 });
  const removing = call(router.workspace.removePerson, { ...place, userId: "pat" }, { context: owner });
  await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 10_000 });
  release();
  await Promise.all([holder, making, removing]);
  expect(await held(owner.db)).toEqual([]);
});

test("every end of a token goes through the one end path, and every end of a membership ends its tokens: both are listed here", () => {
  const root = join(import.meta.dirname, "..");
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const matching = (pattern: RegExp) => sources.filter((f) => pattern.test(readFileSync(join(root, f), "utf8"))).sort();
  // tokens.ts: a person's lost access. procedures.ts: a revocation, by the person or a manager.
  expect(matching(/\bendTokens\(/)).toEqual(["tokens/procedures.ts", "tokens/tokens.ts"]);
  expect(matching(/\.delete\(accessTokens\)/)).toEqual(["tokens/tokens.ts"]);
  // A new way out of a workspace or an organization is listed here once it calls `endPersonTokens` in its transaction.
  // people.ts: `removeAssignments`, for every removal from a workspace. organization.ts: leaving the organization or being
  // deleted, both through `removeAssignments`, and a former owner after a transfer.
  const ENDS = ["workspace/organization.ts", "workspace/people.ts"];
  // roles.ts replaces a role's row in one transaction: the membership goes on.
  expect(matching(/\.delete\((workspaceMembers|organizationMembers)\)|\.update\(organizationMembers\)/)).toEqual([...ENDS, "workspace/roles.ts"]);
  expect(matching(/\bendPersonTokens\(/)).toEqual([...ENDS, "tokens/tokens.ts"].sort());
  // Gone by cascade: with their workspace (`deleteWorkspaceIn`), and a purged person, who belongs to no organization, so has none left.
  expect(matching(/\.delete\((workspaces|organizations|user)\)/)).toEqual(["workspace/deletion.ts"]);
  expect(matching(/select dispand_purge_person\(/)).toEqual(["workspace/purge.ts"]);
});
