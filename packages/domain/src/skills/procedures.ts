import { ORPCError } from "@orpc/server";
import { ownersAlone } from "../access/settings.ts";
import { assertSameWorkspace } from "../db/same-workspace.ts";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { beforeRemoval, recordAgentUpdated } from "../agents/audit.ts";
import { endRunsLostIn, endRunsLostWith } from "../agents/tool-ask.ts";
import { agentUsingPackage } from "../agents/usage.ts";
import { lockAgents } from "../engine/step-rows.ts";
import { refuseSkillChange } from "../data/managers-only.ts";
import {
  agents,
  agentSkills,
  plugins,
  skillFiles,
  skillFileUpstream,
  skillPackages,
  skillPackageTools,
  skills as skillsTable,
  tools as toolsTable,
  user,
} from "../db/schema.ts";
import { type AuditEntry, calledBy, recordAudit } from "../audit/record.ts";
import { RESTRICTED_ITEM } from "../audit/list.ts";
import { refuseOwnDelete } from "../plugins/overrides.ts";
import { newId } from "../ids.ts";
import { holds, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { restricted } from "../access/kinds.ts";
import { hasRole } from "../workspace/authorize.ts";
import { accessible } from "../access/check.ts";
import type { AccessLevel } from "../db/schema.ts";
import { onStem } from "./stem.ts";
import { StorableText } from "../workflows/model.ts";
import { MAX_DESCRIPTION, MAX_FILE_BYTES, MAX_FILES, PLATFORM_SKILL, SKILL_NAME, skillMd, type SkillFile, splitSkillMd, validatePackage } from "./package.ts";
import { message } from "../messages/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import type { Caller } from "../access/check.ts";
import { openAccount } from "../tools/access.ts";
import { uniqueConstraint } from "../db/unique.ts";

/** The most tools one package brings to the agents that carry it. */
export const MAX_REQUIRED_TOOLS = 20;

/** A file of a user-made skill, `path` inside the skill's folder. Bounds beyond these are `validatePackage`'s. */
const UploadedFile = z.object({
  path: z.string().max(255),
  base64: z.base64().max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
});

const Fields = z.object({
  name: z.string().regex(SKILL_NAME, "lowercase letters, digits and hyphens, at most 64"),
  description: StorableText(MAX_DESCRIPTION).trim().min(1),
  /** The Markdown after `SKILL.md`'s frontmatter. */
  instructions: StorableText(100_000),
  /** Files besides `SKILL.md`. Omitted on update, the current ones are kept. */
  files: z
    .array(UploadedFile)
    .max(MAX_FILES - 1)
    .optional(),
  requiredToolIds: z.array(z.string().max(64)).max(MAX_REQUIRED_TOOLS),
});
type Fields = z.infer<typeof Fields>;

const PackageId = z.object({ packageId: z.string().max(64) });

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Checks that every id is a tool of the package's workspace, and locks them (shared) so none is
 * deleted before the package that requires it is saved.
 */
export async function requireTools(
  tx: Tx,
  workspaceId: string,
  ids: string[],
  /** Who saves, and the package: a tool newly required must be one whose shared account they can use (`openAccount`); one it requires already stays. */
  by?: { reader: Caller; packageId: string },
): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  await assertSameWorkspace(tx, workspaceId, [{ table: toolsTable, ids: unique }]);
  const found = await tx
    .select({
      id: toolsTable.id,
      usable: by
        ? sql<boolean>`${openAccount(by.reader)} or exists (select 1 from ${skillPackageTools} where ${skillPackageTools.packageId} = ${by.packageId} and ${skillPackageTools.toolId} = ${toolsTable.id})`
        : sql<boolean>`true`,
    })
    .from(toolsTable)
    .where(and(inArray(toolsTable.id, unique), eq(toolsTable.workspaceId, workspaceId)))
    .for("share");
  if (found.length !== unique.length || found.some((t) => !t.usable)) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
}

function nameTaken(name: string) {
  return (err: unknown): never => {
    if (uniqueConstraint(err) !== null) throw new ORPCError("CONFLICT", message("skills.nameTaken", { name }));
    throw err;
  };
}

/** A hash of a package's files: what strict permissions bind a choice that came with the package to (`agents/tool-ask.ts`), and what a proposed change was read from (`skills/proposed.ts`). */
export function fingerprintOf(files: SkillFile[]): string {
  const hash = createHash("sha256");
  // Two paths `localeCompare` calls equal (NFC and NFD, say) by code unit, so the fingerprint doesn't follow their read order.
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
    hash.update(`${f.path}\0${f.content.length}\0`).update(f.content);
  return hash.digest("hex");
}

/** Who a skill's save is by (`calledBy`). */
export type SavedBy = Pick<AuditEntry, "ownerId" | "actor"> & { workspaceId: string; jobId?: string | null };

/**
 * Stores the package's skills and files in place of its current ones, the one writer of them, and says so in the Audit: who, which
 * package, whether its text changed and whether the tools it brings did (`access`), never what it says. `by` null, with no row: a
 * package just made, or the platform's own skill, which a new build brings.
 */
export async function store(
  tx: Tx,
  by: (SavedBy & { access?: boolean }) | null,
  packageId: string,
  files: SkillFile[],
  skills: { name: string; description: string }[],
): Promise<void> {
  await tx
    .update(skillPackages)
    .set({ fingerprint: fingerprintOf(files) })
    .where(eq(skillPackages.id, packageId));
  const had = await tx.delete(skillFiles).where(eq(skillFiles.packageId, packageId)).returning();
  await tx.delete(skillsTable).where(eq(skillsTable.packageId, packageId));
  await tx.insert(skillsTable).values(skills.map((s) => ({ id: newId("skill"), packageId, ...s })));
  await tx.insert(skillFiles).values(files.map((f) => ({ packageId, path: f.path, content: f.content })));
  if (!by) return;
  const { access, ...who } = by;
  const content = had.length !== files.length || files.some((f) => !had.some((h) => h.path === f.path && same(h.content, f.content)));
  await recordAudit(tx, {
    ...who,
    action: "skill.updated",
    resource: { type: "skill", id: packageId },
    details: { ...(content ? { content: "changed" } : {}), ...(access ? { access: "changed" } : {}) },
  });
}

/** A user-made package's files: its `SKILL.md` from the fields, then `extra` (paths inside the skill). */
function userFiles(fields: Fields, extra: { path: string; content: Uint8Array }[]): SkillFile[] {
  return [
    { path: `${fields.name}/SKILL.md`, content: skillMd(fields.name, fields.description, fields.instructions) },
    ...extra.map((f) => ({ path: `${fields.name}/${f.path}`, content: f.content })),
  ];
}

const decoded = (files: NonNullable<Fields["files"]>) => files.map((f) => ({ path: f.path, content: Buffer.from(f.base64, "base64") }));

async function find(db: Db | Tx, workspaceId: string, packageId: string, lock = false) {
  const query = db
    .select()
    .from(skillPackages)
    .where(and(eq(skillPackages.id, packageId), eq(skillPackages.workspaceId, workspaceId)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  return row;
}

type Context = Parameters<typeof calledBy>[0] & { db: Db; actorId: string; access: { workspaceId: string } };

/** Whether the person asking has `level` on the package, as a condition on its row (`accessible`). */
const mayOpen = (context: Pick<Context, "actorId"> & { db: Db | Tx }, level: AccessLevel) =>
  accessible("skill", { db: context.db, ownerId: context.actorId }, level);

/** The package, while the person asking has `level` on it: one they can't open is not found. */
async function findFor(context: Context, db: Db | Tx, packageId: string, level: AccessLevel, lock = false) {
  const row = await find(db, context.access.workspaceId, packageId, lock);
  const [open] = await db
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(eq(skillPackages.id, packageId), mayOpen({ db, actorId: context.actorId }, level)));
  if (!open) throw new ORPCError("NOT_FOUND", message("agent.skillNotFound"));
  return row;
}

/** A plugin's package is changed file by file and goes with its plugin, the platform skill only with the application. */
function refuseReadOnly(row: typeof skillPackages.$inferSelect) {
  if (row.builtIn) throw new ORPCError("FORBIDDEN", message("skills.builtIn"));
  if (row.pluginId !== null) throw new ORPCError("FORBIDDEN", message("skills.pluginSkill"));
}

/** Stores a plugin's files as the plugin has them, in place of the ones kept before. */
export async function storeUpstream(tx: Tx, packageId: string, files: SkillFile[]) {
  await tx.delete(skillFileUpstream).where(eq(skillFileUpstream.packageId, packageId));
  if (files.length) await tx.insert(skillFileUpstream).values(files.map((f) => ({ packageId, path: f.path, content: f.content })));
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

/**
 * The files in effect after a plugin's update to `next`: a file its owner left alone follows the
 * plugin (replaced, added or gone), one they changed, added or removed stays as they have it.
 */
export function rebaseFiles(current: SkillFile[], old: SkillFile[], next: SkillFile[]): SkillFile[] {
  const at = (files: SkillFile[], path: string) => files.find((f) => f.path === path);
  const kept = current.filter((f) => {
    const was = at(old, f.path);
    // The plugin's file, untouched: replaced below, or gone with the plugin's.
    return !(was && same(was.content, f.content));
  });
  const followed = next.filter((f) => {
    const was = at(old, f.path);
    const mine = at(current, f.path);
    // New upstream, or untouched: the plugin's. Removed or changed by the owner: theirs.
    return was ? mine !== undefined && same(was.content, mine.content) : mine === undefined;
  });
  return [...kept, ...followed];
}

/** Writes a plugin package's files in effect, checked as a whole, with the skills they make. */
async function writeFiles(tx: Tx, by: SavedBy, packageId: string, files: SkillFile[]) {
  const { skills } = validatePackage(files);
  await tx
    .update(skillPackages)
    .set({ updatedAt: sql`now()` })
    .where(eq(skillPackages.id, packageId));
  await store(tx, by, packageId, files, skills);
}

/** A skill Stem carries is changed, or taken off, as Stem is: by whoever may change the workspace's settings. */
async function refuseStemChange(tx: Tx, context: Parameters<typeof holds>[0], packageId: string) {
  if ((await onStem(tx, packageId)) && !(await holds({ ...context, db: tx }, "settings"))) throw new ORPCError("FORBIDDEN", message("skills.onStem"));
}

/** The plugin's package to change file by file, locked, with its files in effect. */
async function pluginPackage(tx: Tx, workspaceId: string, packageId: string) {
  const row = await find(tx, workspaceId, packageId, true);
  if (row.builtIn || row.pluginId === null) throw new ORPCError("BAD_REQUEST", message("skills.editedFromForm"));
  const files = await tx.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, packageId));
  return { row, files };
}

const FilePath = PackageId.extend({ path: z.string().min(1).max(500) });

/** The skill's revision as `get` or `readFile` gave it to who changes it; a save is refused if it changed since. */
const Revision = z.string().max(40).optional();

function refuseChanged(row: PackageRow, revision: z.infer<typeof Revision>) {
  if (revision !== undefined && revision !== revisionOf(row)) throw new ORPCError("CONFLICT", message("skills.changed"));
}

/** Sets one file of a plugin's skill: the owner's version of it, or a file of their own. */
const setFile = memberProcedure.input(FilePath.extend({ base64: UploadedFile.shape.base64, revision: Revision })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    const { row, files } = await pluginPackage(tx, context.access.workspaceId, input.packageId);
    refuseChanged(row, input.revision);
    await refuseSkillChange(tx, context, input.packageId);
    await refuseStemChange(tx, context, input.packageId);
    await writeFiles(tx, calledBy(context), input.packageId, [
      ...files.filter((f) => f.path !== input.path),
      { path: input.path, content: Buffer.from(input.base64, "base64") },
    ]);
  });
  await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
});

/** Removes one file of a plugin's skill; a file of the plugin's stays removed through its updates. */
const removeFile = memberProcedure.input(FilePath).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    const { files } = await pluginPackage(tx, context.access.workspaceId, input.packageId);
    await refuseSkillChange(tx, context, input.packageId);
    await refuseStemChange(tx, context, input.packageId);
    if (!files.some((f) => f.path === input.path)) throw new ORPCError("NOT_FOUND", message("skills.fileNotFound"));
    await writeFiles(
      tx,
      calledBy(context),
      input.packageId,
      files.filter((f) => f.path !== input.path),
    );
  });
  await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
});

/** Puts one path of a plugin's skill back to the plugin's: its file again, or gone when it was the owner's own. */
export async function resetFile(tx: Tx, by: SavedBy, packageId: string, path: string) {
  const { files } = await pluginPackage(tx, by.workspaceId, packageId);
  const [upstream] = await tx
    .select()
    .from(skillFileUpstream)
    .where(and(eq(skillFileUpstream.packageId, packageId), eq(skillFileUpstream.path, path)));
  if (!upstream && !files.some((f) => f.path === path)) throw new ORPCError("NOT_FOUND", message("skills.fileNotFound"));
  await putFile(tx, by, packageId, path, upstream?.content ?? null);
}

/** A plugin's skill's files with one path set to `content`, or without it when null; the package locked. */
async function withFile(tx: Tx, workspaceId: string, packageId: string, path: string, content: Uint8Array | null) {
  const { files } = await pluginPackage(tx, workspaceId, packageId);
  return [...files.filter((f) => f.path !== path), ...(content ? [{ path, content }] : [])];
}

/** Writes one path of a plugin's skill, the package locked and checked as a whole: `content`, or no file when null. */
export async function putFile(tx: Tx, by: SavedBy, packageId: string, path: string, content: Uint8Array | null) {
  await writeFiles(tx, by, packageId, await withFile(tx, by.workspaceId, packageId, path, content));
}

/** Whether the package would take one path set to `content`: BAD_REQUEST, with what is wrong, when it wouldn't. */
export async function checkFile(tx: Tx, workspaceId: string, packageId: string, path: string, content: Uint8Array | null) {
  validatePackage(await withFile(tx, workspaceId, packageId, path, content));
}

/** One file's text, for its editor: null for a file that isn't text. The revision is read first, so it is never newer than the text. */
const readFile = memberProcedure.input(FilePath).handler(async ({ input, context }) => {
  const revision = revisionOf(await findFor(context, context.db, input.packageId, "view"));
  const [file] = await context.db
    .select({ content: skillFiles.content })
    .from(skillFiles)
    .where(and(eq(skillFiles.packageId, input.packageId), eq(skillFiles.path, input.path)));
  if (!file) throw new ORPCError("NOT_FOUND", message("skills.fileNotFound"));
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(file.content), revision };
  } catch {
    return { text: null, revision };
  }
});

/** The platform skill's name stays free for it (`assistant/skill.ts`). */
function refuseReservedName(name: string) {
  if (name === PLATFORM_SKILL) throw new ORPCError("CONFLICT", message("skills.nameTaken", { name }));
}

/** Records that a skill package was made or removed, in the change's transaction: who, which package and its name, never its text. */
const recordSkillLife = (
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: "skill.created" | "skill.deleted",
  pkg: { id: string; name: string; access?: "private" | "workspace" },
) =>
  recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "skill", id: pkg.id },
    // A deletion says who the skill was open to, which decides who reads its name from now on (`audit/list.ts`).
    details: { skillName: pkg.name, ...(action === "skill.deleted" && pkg.access ? { access: pkg.access } : {}) },
  });

const create = memberProcedure.input(Fields).handler(async ({ input, context }) => {
  refuseReservedName(input.name);
  const files = userFiles(input, decoded(input.files ?? []));
  const { skills } = validatePackage(files);
  const packageId = newId("skillpkg");
  await context.db
    .transaction(async (tx) => {
      const workspaceId = context.access.workspaceId;
      await requireTools(tx, workspaceId, input.requiredToolIds, { reader: triggerReader({ ...context, db: tx }), packageId });
      await tx.insert(skillPackages).values({
        id: packageId,
        ownerId: context.actorId,
        workspaceId,
        name: input.name,
        description: input.description,
      });
      await setRequiredTools(tx, packageId, input.requiredToolIds);
      await store(tx, null, packageId, files, skills);
      await recordSkillLife(tx, context, "skill.created", { id: packageId, name: input.name });
    })
    .catch(nameTaken(input.name));
  return { packageId };
});

const Update = Fields.extend({ ...PackageId.shape, revision: Revision });

const update = memberProcedure.input(Update).handler(async ({ input, context }) => {
  const { packageId, revision, ...fields } = input;
  await context.db
    .transaction(async (tx) => {
      const row = await findFor(context, tx, packageId, "edit", true);
      refuseReadOnly(row);
      refuseChanged(row, revision);
      await refuseSkillChange(tx, context, packageId);
      await refuseStemChange(tx, context, packageId);
      refuseReservedName(fields.name);
      await requireTools(tx, row.workspaceId, fields.requiredToolIds, { reader: triggerReader({ ...context, db: tx }), packageId });
      const prefix = `${row.name}/`;
      const current = await tx.select().from(skillFiles).where(eq(skillFiles.packageId, packageId));
      // A package kept from an uninstalled plugin may hold other skills: they stay as they are.
      const others = current.filter((f) => !f.path.startsWith(prefix)).map((f) => ({ path: f.path, content: f.content }));
      if (others.some((f) => f.path.startsWith(`${fields.name}/`))) {
        throw new ORPCError("CONFLICT", message("skills.packageNameTaken", { name: fields.name }));
      }
      // Keeps the current files but SKILL.md, under the (maybe new) name.
      const extra = fields.files
        ? decoded(fields.files)
        : current
            .filter((f) => f.path.startsWith(prefix) && f.path !== `${prefix}SKILL.md`)
            .map((f) => ({ path: f.path.slice(prefix.length), content: f.content }));
      const files = [...userFiles(fields, extra), ...others];
      const { skills } = validatePackage(files);
      await tx
        .update(skillPackages)
        .set({ name: fields.name, description: fields.description, updatedAt: sql`now()` })
        .where(eq(skillPackages.id, packageId));
      const access = await setRequiredTools(tx, packageId, fields.requiredToolIds);
      for (const { agentId, toolId } of await endRunsLostWith(tx, packageId))
        await recordAgentUpdated(tx, calledBy(context), agentId, { permissions: "changed", toolId });
      await store(tx, { ...calledBy(context), access }, packageId, files, skills);
    })
    .catch(nameTaken(fields.name));
  await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
  return { packageId };
});

const remove = memberProcedure.input(PackageId).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    // The agents that have it first, as their saves take them before their skills.
    const having = tx.select({ id: agentSkills.agentId }).from(agentSkills).where(eq(agentSkills.packageId, input.packageId));
    await lockAgents(tx, and(eq(agents.workspaceId, context.access.workspaceId), inArray(agents.id, having)), "no key update");
    // Who may change it, or who oversees private items a private one they can't open.
    const oversees = await holds({ ...context, db: tx }, "oversee");
    let overseen = false;
    const row = await findFor(context, tx, input.packageId, "edit", true).catch(async (err: unknown) => {
      if (!oversees) throw err;
      const found = await find(tx, context.access.workspaceId, input.packageId, true);
      if (!ownersAlone(found)) throw err;
      overseen = true;
      return found;
    });
    await refuseOwnDelete(tx, row.pluginId);
    await refuseStemChange(tx, context, input.packageId);
    refuseReadOnly(row);
    const reader = { ...triggerReader(context), db: tx };
    await refuseSkillChange(tx, context, input.packageId, openAgent(reader));
    const agent = await agentUsingPackage(reader, input.packageId);
    if (agent) throw new ORPCError("CONFLICT", message("skills.usedByAgent", { agent: agent.name }));
    // Only private agents the caller can't open have it still: each loses it, as when a plugin goes, and the caller isn't told.
    const recordLoss = await beforeRemoval(tx, { skills: [input.packageId] });
    await tx.delete(agentSkills).where(eq(agentSkills.packageId, input.packageId));
    await tx.delete(skillPackages).where(eq(skillPackages.id, input.packageId));
    await endRunsLostIn(tx, context.access.workspaceId);
    await recordLoss(calledBy(context));
    // Who removes a private skill they can't open never reads its name, not even in their own row.
    await recordSkillLife(tx, context, "skill.deleted", overseen ? { ...row, name: RESTRICTED_ITEM } : row);
  });
  await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
});

type PackageRow = typeof skillPackages.$inferSelect;

/** What every save of the package changes. */
const revisionOf = (row: PackageRow) => row.updatedAt.toISOString();

/**
 * The package's required tools become `ids`, each once: those it drops go, the others stay or come. Whether any went or came.
 */
async function setRequiredTools(tx: Tx, packageId: string, ids: string[]): Promise<boolean> {
  const wanted = [...new Set(ids)];
  const gone = await tx
    .delete(skillPackageTools)
    .where(and(eq(skillPackageTools.packageId, packageId), ...(wanted.length ? [notInArray(skillPackageTools.toolId, wanted)] : [])))
    .returning();
  const come = wanted.length
    ? await tx
        .insert(skillPackageTools)
        .values(wanted.map((toolId) => ({ packageId, toolId })))
        .onConflictDoNothing()
        .returning()
    : [];
  return gone.length + come.length > 0;
}

/** The list view of packages: their skills, plugin and required tools. */
async function views(db: Db, rows: PackageRow[], reader?: Caller) {
  const ids = rows.map((r) => r.id);
  const skillRows = ids.length ? await db.select().from(skillsTable).where(inArray(skillsTable.packageId, ids)).orderBy(asc(skillsTable.name)) : [];
  const pluginIds = rows.flatMap((r) => (r.pluginId ? [r.pluginId] : []));
  const required = ids.length
    ? await db
        // A tool the reader can't use is kept by its id, unnamed: a save of the package keeps it.
        .select({
          packageId: skillPackageTools.packageId,
          id: toolsTable.id,
          name: reader ? sql<string | null>`case when ${openAccount(reader)} then ${toolsTable.name} end` : sql<string | null>`${toolsTable.name}`,
        })
        .from(skillPackageTools)
        .innerJoin(toolsTable, eq(toolsTable.id, skillPackageTools.toolId))
        .where(inArray(skillPackageTools.packageId, ids))
        .orderBy(asc(toolsTable.id))
    : [];
  const pluginRows = pluginIds.length ? await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(inArray(plugins.id, pluginIds)) : [];
  return rows.map((r) => ({
    packageId: r.id,
    name: r.name,
    description: r.description,
    builtIn: r.builtIn,
    access: r.access,
    plugin: pluginRows.find((p) => p.id === r.pluginId) ?? null,
    skills: skillRows.filter((s) => s.packageId === r.id).map((s) => ({ name: s.name, description: s.description })),
    requiredTools: required.filter((t) => t.packageId === r.id).map(({ id, name }) => ({ id, name })),
  }));
}

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select()
    .from(skillPackages)
    .where(and(eq(skillPackages.workspaceId, context.access.workspaceId), mayOpen(context, "view")))
    .orderBy(asc(skillPackages.name));
  return views(context.db, rows, triggerReader(context));
});

const get = memberProcedure.input(PackageId).handler(async ({ input, context }) => {
  const row = await findFor(context, context.db, input.packageId, "view");
  const [view] = await views(context.db, [row], triggerReader(context));
  // Beside the plugin's own files: what of a plugin's skill is its owner's change.
  const files = await context.db
    .select({
      path: skillFiles.path,
      size: sql<number>`octet_length(${skillFiles.content})`.mapWith(Number),
      overridden: sql<
        "changed" | "added" | null
      >`case when ${skillFileUpstream.path} is null then 'added' when ${skillFileUpstream.content} <> ${skillFiles.content} then 'changed' end`,
    })
    .from(skillFiles)
    .leftJoin(skillFileUpstream, and(eq(skillFileUpstream.packageId, skillFiles.packageId), eq(skillFileUpstream.path, skillFiles.path)))
    .where(eq(skillFiles.packageId, row.id))
    .orderBy(asc(skillFiles.path));
  const upstream = await context.db
    .select({ path: skillFileUpstream.path })
    .from(skillFileUpstream)
    .where(eq(skillFileUpstream.packageId, row.id))
    .orderBy(asc(skillFileUpstream.path));
  const removed = upstream.map((u) => u.path).filter((path) => !files.some((f) => f.path === path));
  // The package's own skill's SKILL.md (a user-made package has one skill, named like it).
  const [md] = await context.db
    .select({ content: skillFiles.content })
    .from(skillFiles)
    .where(and(eq(skillFiles.packageId, row.id), eq(skillFiles.path, `${row.name}/SKILL.md`)));
  const skillMdText = md ? new TextDecoder().decode(md.content) : null;
  return {
    ...view!,
    revision: revisionOf(row),
    // Only a plugin's skill has files of its plugin's to differ from.
    files: row.pluginId === null ? files.map((f) => ({ ...f, overridden: null })) : files,
    /** The plugin's files its owner removed. */
    removed,
    skillMd: skillMdText,
    instructions: skillMdText === null ? null : (splitSkillMd(skillMdText)?.body.replace(/^\r?\n/, "") ?? null),
  };
});

/**
 * To whoever oversees private items, the skills they can't open, other people's private ones: that each is there, and whose (`owner`
 * null once they may no longer open the workspace), never its name or text; they may delete it. Never a Job's read.
 */
const closed = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
    const { db, access } = context;
    const rows = await db
      .select({ id: skillPackages.id, ownerId: skillPackages.ownerId, createdAt: skillPackages.createdAt })
      .from(skillPackages)
      .where(
        and(
          eq(skillPackages.workspaceId, access.workspaceId),
          restricted("skill"),
          sql`(${accessible("skill", { db, ownerId: context.actorId }, "view")}) is not true`,
        ),
      )
      .orderBy(asc(skillPackages.createdAt), asc(skillPackages.id));
    const ids = rows.flatMap((r) => r.ownerId ?? []);
    const owners = ids.length
      ? await db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(and(inArray(user.id, ids), hasRole(db, user.id, access.workspaceId)))
      : [];
    // When it was made tells one of a person's skills from another, never naming it.
    return rows.map(({ id, ownerId, createdAt }) => {
      const owner = owners.find((o) => o.id === ownerId);
      return { id, owner: owner ? { name: owner.name } : null, createdAt };
    });
  });

export const skills = { create, update, delete: remove, list, get, setFile, removeFile, readFile, closed };
