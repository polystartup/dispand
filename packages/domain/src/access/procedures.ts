import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { AuditAction, AuditResource } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import { ACCESS_KINDS, ACCESS_LEVELS, accessGrants, BUILTIN_TEAMS, type AccessLevel, teams as teamsTable, user, workspaces } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, memberProcedure, notJob } from "../rpc/context.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { workspacePeopleRows } from "../workspace/people.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { teamPeople } from "../workspace/teams.ts";
import type { Caller } from "./check.ts";
import { grantsOf, hasLevel, holders, type Item, itemRow, ownerNow, type Setting, versionOf, type Grant } from "./items.ts";
import { type CheckedKind, KINDS } from "./kinds.ts";
import { missingAccess, usedBy } from "./missing.ts";

// "Who has access" on an item: what it is, who may do what with it, what a change would do, and the change itself. A person's
// own acts: no Job reaches them (`notJob`), and an agent changes access only through a proposal, once a kind takes one.

const SETTINGS = ["private", "workspace", "custom"] as const;
const Subject = z.union([
  z.object({ userId: z.string().min(1).max(64) }),
  z.object({ teamId: z.string().min(1).max(64) }),
  z.object({ everyone: z.literal(true) }),
]);
const GrantInput = z.object({ subject: Subject, level: z.enum(ACCESS_LEVELS) });
const ItemInput = z.object({ kind: z.enum(ACCESS_KINDS), id: z.string().min(1).max(64) });
const Change = ItemInput.extend({ access: z.enum(SETTINGS), grants: z.array(GrantInput).max(200) });
const Save = Change.extend({ version: z.string().max(64) });

/**
 * The settings `set` accepts for each kind, which `get` tells the dialog: none, while a kind can't be changed. A kind's own
 * PR fills its list, with its refused saves, its Audit row and its tests. The one list both read.
 */
// Pages: Private or Workspace; Custom comes later.
export const SETTINGS_OF: Record<CheckedKind, readonly Setting[]> = { agent: [], trigger: [], page: ["private", "workspace"], runner: [], harness: [] };

const settingsOf = (kind: CheckedKind): readonly Setting[] => SETTINGS_OF[kind];

/** The Audit action of a change to who has access to an item, for each kind `set` changes: a kind's own PR names it with its list. */
const AUDITED: Record<CheckedKind, AuditAction | null> = { agent: null, trigger: null, page: "page.accessChanged", runner: null, harness: null };

type Context = InitialContext & Admitted;
const callerOf = (context: Context, db: Db | Tx = context.db): Caller => ({ db, ownerId: context.actorId });
const notFound = () => new ORPCError("NOT_FOUND", message("access.notFound"));
// shortcut: a runner's or a harness's dialog would name who registered it, which ties them to its CLI login's use; served once
// its own PR decides what the dialog shows of one.
const UNSERVED: readonly string[] = ["runner", "harness"];
const checked = (kind: string): kind is CheckedKind => Object.hasOwn(KINDS, kind) && !UNSERVED.includes(kind);

/** The item, while the caller may open it: anything else, of another workspace or none, is the same "not found". */
async function opened(context: Context, db: Db | Tx, input: { kind: string; id: string }) {
  if (!checked(input.kind)) throw notFound();
  const item: Item = { kind: input.kind, id: input.id };
  const { workspaceId } = context.access;
  // Read and checked in one statement: the row as the caller may see it, or none.
  const row = await itemRow(db, workspaceId, item, callerOf(context, db));
  if (!row) throw notFound();
  return { item, row };
}

/** Names of people by id, in the order given. */
async function namesOf(db: Db | Tx, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids));
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map((r) => r.name));
}

/** A few names and how many more: what a dialog shows of a list of people. */
const SHOWN = 5;
async function someOf(db: Db | Tx, ids: string[]) {
  return { names: await namesOf(db, ids.slice(0, SHOWN)), others: Math.max(0, ids.length - SHOWN) };
}

const get = memberProcedure
  .use(notJob)
  .input(ItemInput)
  .handler(async ({ input, context }) => {
    const { db } = context;
    const { workspaceId } = context.access;
    const { item, row } = await opened(context, db, input);
    const grants = await grantsOf(db, workspaceId, item);
    const owner = await ownerNow(db, workspaceId, row.ownerId);
    const [workspace] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
    return {
      version: versionOf(row.access, row.ownerId, grants),
      name: row.name,
      owner: owner ? { userId: owner.userId, name: owner.name } : null,
      access: row.access,
      gives: KINDS[item.kind].gives,
      settings: [...settingsOf(item.kind)],
      grants,
      manage: await hasLevel(callerOf(context), workspaceId, item, "manage"),
      you: context.actorId,
      workspace: workspace?.name ?? "",
    };
  });

/**
 * Everyone who can open the workspace and its teams, by name: what a list may name. No e-mail, no role but read-only. The built-in
 * teams apart (`builtins`, named by the page), without their people: who is a manager isn't the directory's to say.
 */
const directory = memberProcedure.use(notJob).handler(async ({ context }) => {
  const { db, access } = context;
  await db.transaction((tx) => ensureBuiltinTeams(tx, access.workspaceId));
  const people = await workspacePeopleRows(db, access, canRead(db, user.id, access.workspaceId));
  const teamRows = await db
    .select({ teamId: teamsTable.id, name: teamsTable.name, builtin: teamsTable.builtin })
    .from(teamsTable)
    .where(eq(teamsTable.workspaceId, access.workspaceId))
    .orderBy(asc(sql`lower(${teamsTable.name})`));
  const members = await teamPeople(db, access.workspaceId);
  return {
    people: people.map((p) => ({ userId: p.userId, name: p.name, readOnly: p.organizationRole !== "owner" && p.workspaceRole === "reader" })),
    teams: teamRows.flatMap(({ teamId, name, builtin }) =>
      builtin ? [] : [{ teamId, name, people: members.filter((m) => m.id === teamId).map((m) => m.userId) }],
    ),
    builtins: BUILTIN_TEAMS.flatMap((builtin) => {
      const row = teamRows.find((t) => t.builtin === builtin);
      return row ? [{ teamId: row.teamId, builtin }] : [];
    }),
  };
});

/** Thrown to roll back a transaction that only tried a change, with what it found. */
class Tried<T> extends Error {
  constructor(readonly found: T) {
    super("tried");
  }
}

/** Runs `work` in a transaction that is never kept, and returns what it found. */
async function tried<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    await db.transaction(async (tx) => {
      throw new Tried(await work(tx));
    });
  } catch (error) {
    if (error instanceof Tried) return error.found as T;
    throw error;
  }
  throw new Error("unreachable");
}

/**
 * Refuses a list that names anyone but the workspace's: a team of the workspace, built-in ones included, and a person who can
 * open it, the organization's owner included; a read-only person at View alone; each once.
 */
async function checkSubjects(tx: Tx, workspaceId: string, grants: Grant[]): Promise<void> {
  const keys = grants.map(({ subject: s }) => ("userId" in s ? `u:${s.userId}` : "teamId" in s ? `t:${s.teamId}` : "everyone"));
  if (new Set(keys).size < keys.length) throw new ORPCError("BAD_REQUEST", message("access.namedTwice"));
  const teamIds = grants.flatMap(({ subject: s }) => ("teamId" in s ? [s.teamId] : []));
  if (teamIds.length) {
    const found = await tx
      .select({ id: teamsTable.id })
      .from(teamsTable)
      .where(and(eq(teamsTable.workspaceId, workspaceId), inArray(teamsTable.id, teamIds)));
    if (found.length < teamIds.length) throw new ORPCError("BAD_REQUEST", message("access.notOfWorkspace"));
  }
  for (const { subject: s, level } of grants) {
    if (!("userId" in s)) continue;
    const [here] = await tx
      .select({ reads: sql<boolean>`${canRead(tx, s.userId, workspaceId)}`, edits: sql<boolean>`${hasRole(tx, s.userId, workspaceId)}` })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!here?.reads) throw new ORPCError("BAD_REQUEST", message("access.notOfWorkspace"));
    if (!here.edits && level !== "view") throw new ORPCError("BAD_REQUEST", message("access.readOnlyViews"));
  }
}

/** Writes a setting and list on an item, in the caller's transaction. Each subject must be of the workspace (`checkSubjects`). */
async function apply(tx: Tx, workspaceId: string, item: Item, access: Setting, grants: Grant[]): Promise<void> {
  if (!SETTINGS_OF[item.kind].includes(access)) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
  if (access === "custom") await checkSubjects(tx, workspaceId, grants);
  const { table } = KINDS[item.kind];
  // Made Private, an item whose owner is gone becomes the one of whoever owns it now (`ownerNow`): private to nobody, nobody could open it.
  const [row] = access === "private" ? await tx.select({ ownerId: table.ownerId }).from(table).where(eq(table.id, item.id)) : [];
  const owner = row ? { ownerId: (await ownerNow(tx, workspaceId, row.ownerId))?.userId ?? row.ownerId } : {};
  await tx
    .update(table)
    .set({ access: access as never, ...owner })
    .where(eq(table.id, item.id));
  await tx.delete(accessGrants).where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.itemType, item.kind), eq(accessGrants.itemId, item.id)));
  if (access !== "custom" || !grants.length) return;
  await tx.insert(accessGrants).values(
    grants.map((g) => ({
      id: newId("grant"),
      workspaceId,
      itemType: item.kind,
      itemId: item.id,
      userId: "userId" in g.subject ? g.subject.userId : null,
      teamId: "teamId" in g.subject ? g.subject.teamId : null,
      everyone: "everyone" in g.subject,
      level: g.level,
    })),
  );
}

/** Of `items`, those the caller may open by name and kind, and how many others: never the name of one they can't open. */
async function shown(context: Context, db: Db | Tx, items: Item[]) {
  const { workspaceId } = context.access;
  const open: { kind: CheckedKind; id: string; name: string; manage: boolean; manager: string | null }[] = [];
  let restricted = 0;
  for (const item of items) {
    const row = await itemRow(db, workspaceId, item, callerOf(context, db));
    if (!row) {
      restricted++;
      continue;
    }
    const manage = await hasLevel(callerOf(context, db), workspaceId, item, "manage");
    open.push({ ...item, name: row.name, manage, manager: manage ? null : ((await ownerNow(db, workspaceId, row.ownerId))?.name ?? null) });
  }
  return { open, restricted };
}

/**
 * What a change would do, tried in a transaction that is never kept: who would lose View, what uses the item and would stop
 * working for some of its people, how many agents and workflows would stop changing it (a table's), and whether the caller
 * would lose Manage. Names only people and what the caller may open; the rest are counted.
 */
const preview = memberProcedure
  .use(notJob)
  .input(Change)
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    return tried(context.db, async (tx) => {
      const { item } = await opened(context, tx, input);
      // Refused as `set` refuses it, before anything is written: only its manager tries a change, and only one `set` would take.
      if (!settingsOf(item.kind).includes(input.access)) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
      if (!(await hasLevel(callerOf(context, tx), workspaceId, item, "manage"))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
      const before = await holders(tx, workspaceId, item, "view");
      await apply(tx, workspaceId, item, input.access, input.grants);
      const after = new Set(await holders(tx, workspaceId, item, "view"));
      const stopping: Item[] = [];
      for (const user of await usedBy(tx, item)) if ((await missingAccess(tx, workspaceId, user)).people.length) stopping.push(user);
      const { open, restricted } = await shown(context, tx, stopping);
      return {
        losing: await someOf(
          tx,
          before.filter((id) => !after.has(id)),
        ),
        using: { names: open.map((o) => o.name), restricted },
        stopChanging: 0,
        selfLosesManage: !(await hasLevel(callerOf(context, tx), workspaceId, item, "manage")),
      };
    });
  });

type Refused = {
  people: { names: string[]; others: number };
  missing: z.infer<typeof Subject>[];
  items: { kind: CheckedKind; id: string; name: string; manage: boolean; manager: string | null }[];
  restricted: number;
  fit: { access: Setting; grants: Grant[] };
};
type Saved = { version: string } | { changed: true } | { refused: Refused };

/**
 * Changes who has access to an item, and with it, in the same transaction, a second one (`with`: the way out a refusal offered),
 * each checked for Manage and locked in a fixed order. Refused, nothing written, when someone it lets in can't open what the
 * item uses: who, what, and the setting that would fit. `takeOver`: the caller becomes its owner. A changed item is `changed`.
 */
const set = memberProcedure
  .use(notJob)
  .input(Save.extend({ takeOver: z.boolean().default(false), with: Save.optional() }))
  .handler(async ({ input, context }): Promise<Saved> => {
    const { workspaceId } = context.access;
    const saves = [input, ...(input.with ? [input.with] : [])].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
    try {
      return await context.db.transaction(async (tx): Promise<Saved> => {
        const items: { item: Item; before: string[] }[] = [];
        // Refused before any lock: an item the caller can't open, or whose access they don't manage, is never locked.
        for (const save of saves) {
          const { item } = await opened(context, tx, save);
          if (!settingsOf(item.kind).includes(save.access)) throw new ORPCError("BAD_REQUEST", message("access.fixed"));
          if (!(await hasLevel(callerOf(context, tx), workspaceId, item, "manage"))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
        }
        for (const save of saves) {
          const { table } = KINDS[save.kind as CheckedKind];
          await tx.select({ id: table.id }).from(table).where(eq(table.id, save.id)).for("update");
          const { item, row } = await opened(context, tx, save);
          if (!(await hasLevel(callerOf(context, tx), workspaceId, item, "manage"))) throw new ORPCError("FORBIDDEN", message("access.notManager"));
          if (versionOf(row.access, row.ownerId, await grantsOf(tx, workspaceId, item)) !== save.version) return { changed: true };
          items.push({ item, before: await holders(tx, workspaceId, item, "view") });
        }
        for (const save of saves) await apply(tx, workspaceId, { kind: save.kind as CheckedKind, id: save.id }, save.access, save.grants);
        const main = items.find((i) => i.item.kind === input.kind && i.item.id === input.id)!.item;
        if (input.takeOver) await tx.update(KINDS[main.kind].table).set({ ownerId: context.actorId }).where(eq(KINDS[main.kind].table.id, main.id));
        // Only what the save adds counts: people it lets in, each checked against what the item uses.
        for (const { item, before } of items) {
          const added = (await holders(tx, workspaceId, item, "view")).filter((id) => !before.includes(id));
          const missing = added.length ? await missingAccess(tx, workspaceId, item, added) : { people: [], items: [] };
          if (!missing.people.length) continue;
          const { open, restricted } = await shown(context, tx, missing.items);
          const after = await holders(tx, workspaceId, item, "view");
          const fit = after.filter((id) => !missing.people.includes(id)).map((userId) => ({ subject: { userId }, level: "view" as AccessLevel }));
          // Nothing of the save is kept.
          throw new Tried<Saved>({
            refused: {
              people: await someOf(tx, missing.people),
              missing: missing.people.map((userId) => ({ userId })),
              items: open,
              restricted,
              fit: { access: "custom" as const, grants: fit },
            },
          });
        }
        const row = (await itemRow(tx, workspaceId, main))!;
        // Each change, as who made it, once nothing refused it.
        for (const save of saves) {
          const action = AUDITED[save.kind as CheckedKind];
          const access = save.access as "private" | "workspace";
          const taken = input.takeOver && save.kind === main.kind && save.id === main.id ? { userId: context.actorId } : {};
          if (action)
            await recordAudit(tx, { ...calledBy(context), action, resource: { type: save.kind as AuditResource, id: save.id }, details: { access, ...taken } });
        }
        return { version: versionOf(row.access, row.ownerId, await grantsOf(tx, workspaceId, main)) };
      });
    } catch (error) {
      if (error instanceof Tried) return error.found as Saved;
      throw error;
    }
  });

export const access = { get, directory, preview, set };
