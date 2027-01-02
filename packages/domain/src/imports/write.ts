import { ownersAlone } from "../access/kinds.ts";
import { and, eq, exists, getTableName, inArray, not, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { PLUGIN_MANIFESTS } from "@dispand/runner-protocol";
import { FROZEN_REVISION, schemaPrint, type StrictTargets, strictTargets, toolPermissionTarget } from "../agents/tool-ask.ts";
import type { EntryReader } from "../archive/entries.ts";
import { fileEntry, type Kind, textEntry } from "../archive/format.ts";
import type { HistoryRecord, WorkspaceModel } from "../archive/history.ts";
import { each, longTexts } from "../archive/parts.ts";
import { syncPlatformSkill } from "../assistant/skill.ts";
import type { Tx } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { agentPrint } from "../engine/agent-print.ts";
import { pollSource } from "../engine/kept-input.ts";
import { defOf } from "../engine/step-rows.ts";
import { stepOutputs } from "../engine/wait-step.ts";
import { recordWait, WAIT_MOVED_TEXT } from "../engine/waits.ts";
import { apiKeyAad } from "../harnesses/cloud.ts";
import { errorCode } from "../log.ts";
import { type Message, say } from "../messages/index.ts";
import { issueJobToken } from "../platform/token.ts";
import { storeNativeFiles, storePluginFiles } from "../plugins/runner-servers.ts";
import { subscriptionKeysAad } from "../push/keys.ts";
import type { SecretBox } from "../secrets.ts";
import { type SkillFile, validatePackage } from "../skills/package.ts";
import { store, storeUpstream } from "../skills/procedures.ts";
import { toolKey } from "../tools/cloud.ts";
import { OWNER_AWAY } from "../tools/effects.ts";
import type { OAuthState } from "../tools/oauth-provider.ts";
import { openState, sealState } from "../tools/oauth-store.ts";
import { headerAad, splitSecretUrl, toolMark, urlAad } from "../tools/store.ts";
import { signingSecretAad } from "../triggers/signatures.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { newId } from "../ids.ts";
import type { Ground, Named, Person } from "./ground.ts";
import { Holder, signInAad } from "./held.ts";
import type { Into } from "./ids.ts";
import { isIn } from "./people.ts";
import { entryOf, offeredBy } from "./plugins.ts";
import { type Made, Rows } from "./rows.ts";
import * as values from "./values.ts";
import { GONE, jsonOf, kept } from "./values.ts";

// Writes a reviewed archive into its workspace, which has nothing: every kind in the order its rows name each other, in one transaction. Each
// row is made here of a parsed record, whose ids are this install's by then (`IdMap.record`): no column is ever copied.

type Read<K extends Kind> = WorkspaceModel[K] extends AsyncIterable<infer R> ? R : never;
type Tool = typeof schema.tools.$inferSelect;

/** Everything an archive gives, and where it goes. */
export type Loading = {
  tx: Tx;
  archive: EntryReader;
  model: WorkspaceModel;
  ground: Ground;
  into: Into;
  secrets: SecretBox;
  now: Date;
  /** The file's address isn't this install's. */
  moves: boolean;
  /** Its browsers go on, as this install takes the file's key pair. */
  takesPushKeys: boolean;
  /** Its connected apps go on. */
  keepsApps: boolean;
  gitFileUrls: boolean;
  /** Says what isn't loaded as it was. */
  repair: (say: Message) => void;
};
/** What a writer writes: an archive, or what is given back to someone (`join.ts`), whose records are this install's already. */
export type Writing = Omit<Loading, "ground"> & { ground: Named; joined?: { userId: string } };

/** The kinds of the workspace's own whose `jobId` is a key, which the product clears as the Job goes. */
const LINKS = new Set<Kind>(["conflicts", "releaseNotes", "fires", "eventFires", "items", "takes"]);

export async function bytesOf(archive: EntryReader, id: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of archive.open(fileEntry(id))) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function textOf(archive: EntryReader, id: string): Promise<string> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";
  for await (const chunk of archive.open(textEntry(id))) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/** What a place that may hold a long text has: the text, wherever it is; null for none. */
export async function textIn(archive: EntryReader, value: unknown): Promise<string | null> {
  const { textId } = (typeof value === "object" && value !== null ? value : {}) as { textId?: string };
  return textId === undefined ? ((value as string | null | undefined) ?? null) : textOf(archive, textId);
}

/** Whose file a row says it is, as its store keeps it: an uploader who is gone has an id of no one's. */
export const fileOwner = (ground: Pick<Named, "map" | "absent">, file: Pick<Read<"files">, "ownerId">, held: boolean, ownerId: string): string => {
  const uploader = file.ownerId === null ? `user_${GONE}` : ground.map.of(file.ownerId);
  return !held && ground.absent(uploader) ? ownerId : uploader;
};

export class Writer {
  readonly #at: Writing;
  readonly #rows: Rows;
  readonly #holder: Holder;
  /** The tools as loaded, for the marks of what was allowed with each. */
  #tools = new Map<string, Tool>();
  readonly #polls = new Map<string, string>();
  readonly #owners = new Map<string, string | null>();
  readonly #strict = new Map<string, StrictTargets | null>();
  /** The triggers that wait for whom they belong to. */
  readonly #waiting = new Map<string, Person>();
  /** Each change's row version as stored, by its id: the database's trigger numbers it from the row at insert, before any row is in. */
  readonly #rowVersions = new Map<string, number>();
  /** The pages that ask fewer people for an Approval, said by their number alone. */
  readonly #asksFewer = new Set<string>();
  /** The Questions about a call of a private account whose person is away (`#asked`): held for them, as the call is. */
  readonly #heldQuestions = new Set<string>();
  /** The Jobs whose content was removed, by archive id: none of it comes back with them, nor is held. */
  readonly #erased = new Set<string>();
  /** Jobs of an archive from before Custom workflows: whether a Private workflow started each is read from its limits. */
  readonly #startsUntold: string[] = [];
  /** The first node of a trigger's Jobs, by the id the trigger had in its install: that node has its trigger's (`jobDef`). */
  readonly #nodes = new Map<string, string>();
  /** The steps that waited on a wait, which stays behind: each goes on here, told it can't be met (`#waitsEnded`). */
  readonly #waited: { id: string; runId: string; kind: schema.WaitKind; dueAt: string; ofStep: boolean }[] = [];
  /** A workflow's wait steps for a time, which wait here for the same time: their new waits. */
  readonly #kept: { id: string; stepRunId: string; runId: string; dueAt: string }[] = [];
  constructor(at: Writing) {
    this.#at = at;
    this.#rows = new Rows(at.tx, { late: !!at.joined });
    this.#holder = new Holder(this.#rows, at.into.workspaceId, at.now);
  }

  async write(): Promise<void> {
    if (this.#at.joined) await this.#triggersThere();
    else await this.#people();
    await this.#teams();
    await this.#sources();
    await this.#tables();
    await this.#toolsAndSkills();
    await this.#agents();
    await this.#work();
    await this.#secrets();
    await this.#permissions();
    await this.#jobs();
    await this.#cases();
    await this.#steps();
    await this.#asked();
    await this.#fired();
    await this.#own();
    await this.#install();
    await this.#data();
    await this.#holder.end();
    await this.#rows.flush();
    await this.#waitsEnded();
    await this.#versions();
  }

  /**
   * The steps whose wait stayed behind (`#steps`), with their runs, waiting only on their pending Questions, as `syncWaiting` sets
   * them; each wait's end in the Audit, and each new wait of a workflow's wait step for a time.
   */
  async #waitsEnded(): Promise<void> {
    const { tx } = this.#at;
    for (const w of this.#kept) await recordWait(tx, { ...w, kind: "time" }, "job.waiting", { type: "scheduler" });
    if (!this.#waited.length) return;
    const pending = (key: typeof schema.questions.stepRunId | typeof schema.questions.runId, of: typeof schema.stepRuns.id | typeof schema.runs.id) =>
      sql`exists (select 1 from ${schema.questions} q where q.${sql.identifier(key.name)} = ${of} and q.status = 'pending' and q.root_id is null and not q.apart)`;
    const steps = this.#waited.map((w) => w.id);
    // A run that keeps a time wait (`#kept`) stays waiting on it.
    const keeps = new Set(this.#kept.map((k) => k.runId));
    const ran = [...new Set(this.#waited.map((w) => w.runId))].filter((r) => !keeps.has(r));
    await tx
      .update(schema.stepRuns)
      .set({ status: "waiting" })
      .where(and(inArray(schema.stepRuns.id, steps), pending(schema.questions.stepRunId, schema.stepRuns.id)));
    await tx
      .update(schema.runs)
      .set({ status: "running" })
      .where(and(inArray(schema.runs.id, ran), eq(schema.runs.status, "waiting"), not(pending(schema.questions.runId, schema.runs.id))));
    const ended = await tx.select().from(schema.waits).where(inArray(schema.waits.stepRunId, steps));
    for (const w of ended) await recordWait(tx, w, "job.waitUnmet", { type: "scheduler" });
  }

  /** Each change's row version as the file gives it, then the sequence past every row's: a later write numbers above them. */
  async #versions(): Promise<void> {
    const { tx } = this.#at;
    const all = [...this.#rowVersions];
    for (let i = 0; i < all.length; i += 1000) {
      const given = sql.join(
        all.slice(i, i + 1000).map(([id, version]) => sql`(${id}, ${version}::bigint)`),
        sql`, `,
      );
      await tx.execute(sql`update events set row_version = v.version from (values ${given}) as v(id, version) where events.id = v.id`);
    }
    // A login may have only `usage` on the sequence, which `setval` needs more than: it takes each version up to the highest.
    // shortcut: one `nextval` per version between, seconds per million; use `setval` once every login may.
    await tx.execute(
      sql`select count(nextval('public.rows_version_seq')) from generate_series(nextval('public.rows_version_seq') + 1, (select max("version") from rows))`,
    );
  }

  /**
   * Each record of a kind that isn't held for someone, with this install's ids, then what waits of its rows. `drops`: whether nothing of a
   * record is loaded nor kept, asked with the archive's ids.
   */
  async #all<K extends Kind>(kind: K, use: (record: Read<K>) => Promise<void> | void, drops?: (record: Read<K>) => boolean): Promise<void> {
    const { archive, model, ground } = this.#at;
    await each(model[kind] as AsyncIterable<Read<K> & { id: string }>, async (record) => {
      if (drops?.(record)) return;
      const held = ground.holds(kind, record);
      // Of a Job that is held, no key can name it.
      const of = record as { jobId?: string | null };
      if (!held && of.jobId && LINKS.has(kind)) {
        const whose = ground.holds("jobs", { id: of.jobId } as Read<"jobs">);
        // Kept with it, to name it again.
        if (whose) await this.#holder.authored(whose.person, kind, "jobId", `${ground.map.of(record.id)} ${ground.map.of(of.jobId)}`, null);
        if (whose) of.jobId = null;
      }
      for (const { of, key } of longTexts(kind, record)) of[key] = await textIn(archive, of[key]);
      const made = ground.map.record(kind as "tables", record);
      const sealed = held && kind === "accounts" ? this.#at.secrets.seal(JSON.stringify(made), signInAad(made.id as string)) : undefined;
      if (held) await this.#holder.keep(kind, made, held, (id) => ground.map.of(id), sealed);
      else await use(made as Read<K>);
    });
    await this.#rows.flush();
  }
  async #add<T extends PgTable>(table: T, row: Made<T>, options?: { again: boolean }): Promise<void> {
    const { id } = row as { id?: string };
    if (id) for (const person of this.#at.ground.absentIn(row)) await this.#holder.named(person, getTableName(table), id);
    await this.#rows.add(table, row, options);
  }
  /** The teams, of whoever is in the workspace: a place in one waits for someone who isn't here yet, as their membership does. */
  async #teams(): Promise<void> {
    const { into, ground } = this.#at;
    const out = new Set([...ground.people.values()].flatMap((p) => (p.is === "owner" || p.is === "absent" || isIn(p) ? [] : [p.userId])));
    await this.#all("teams", async ({ memberIds, permissions, ...t }) => {
      await this.#add(schema.teams, { ...t, workspaceId: into.workspaceId });
      for (const permission of permissions) await this.#add(schema.teamPermissions, { teamId: t.id, permission });
      for (const userId of memberIds)
        if (!out.has(userId) && (await this.#by("teams", t.id, "memberIds[]", userId, null)))
          await this.#add(schema.teamMembers, { teamId: t.id, userId }, { again: true });
    });
  }
  /** Whoever isn't here yet: who they are, their profile and how they signed in, for another export to have. */
  async #people(): Promise<void> {
    for (const person of this.#at.ground.people.values()) if (person.is === "absent") await this.#holder.person(person);
    // Those whose account comes with it have it already (`people.ts`).
    for (const kind of ["people", "accounts"] as const) await this.#all(kind, () => {});
  }
  /** The triggers as they are, for what is given back of theirs. */
  async #triggersThere(): Promise<void> {
    const { tx, into } = this.#at;
    const { triggers: t, agents } = schema;
    const there = await tx
      .select({ id: t.id, ownerId: t.ownerId, config: t.config })
      .from(t)
      .innerJoin(agents, eq(agents.id, t.agentId))
      .where(eq(agents.workspaceId, into.workspaceId));
    for (const { id, ownerId, config } of there) {
      this.#owners.set(id, ownerId);
      if (config.kind === "poll") this.#polls.set(id, pollSource(config));
    }
  }

  /**
   * Who a row names by a key at `at`: whoever loaded the archive, or `orElse`, for someone who isn't here yet, which is kept for them. A
   * place of a JSON column goes on naming them by an id of no account's.
   */
  async #by(kind: Kind, id: string, at: string, person: string | null, orElse: string | null = this.#at.into.ownerId): Promise<string | null> {
    const absent = this.#at.ground.absent(person);
    if (!absent) return person;
    await this.#holder.authored(absent, kind, at, id, orElse);
    return orElse;
  }
  /** Whom a page may ask, of those here: one who isn't yet isn't given back, and a power that asks nobody goes (it does less, never more). */
  #asking<P extends { askApproval?: { to: string[]; teams?: string[] } }>(pageId: string, powers: P): P {
    const { askApproval, ...rest } = powers;
    const { teams = [], ...asks } = askApproval ?? { to: [] };
    const people = asks.to.filter((person) => !this.#at.ground.absent(person));
    if (askApproval && people.length < askApproval.to.length) this.#asksFewer.add(pageId);
    // Its teams asked again with its people, as the page names them (`powers.askApproval.to`).
    const to = [...people, ...teams];
    return (to.length > 0 ? { ...rest, askApproval: { ...asks, to } } : rest) as P;
  }
  #owner = (kind: Kind, r: { id: string; ownerId: string | null }) => this.#by(kind, r.id, "ownerId", r.ownerId);
  /** A private one's owner: until someone the file names accepts, nobody's, so that nobody else opens it (`openAgent`); any other's, the loader's meanwhile. */
  #privateOwner = (
    kind: "agents" | "triggers" | "pages" | "ownPages" | "workflows" | "deletedWorkflows" | "skills",
    r: { id: string; ownerId: string | null; access: "private" | "workspace" | "custom" },
  ) => this.#by(kind, r.id, "ownerId", r.ownerId, ownersAlone(r) ? null : this.#at.into.ownerId);

  async #sources() {
    const { tx, into, archive, gitFileUrls, repair } = this.#at;
    const { workspaceId } = into;
    await this.#all("runners", async (r) =>
      this.#add(schema.runners, {
        ...{ id: r.id, workspaceId, ownerId: await this.#owner("runners", r), name: r.name, lastSeq: r.lastSeq },
        planCaps: Object.fromEntries(Object.entries(r.planCaps).flatMap(([cli, caps]) => (caps.length > 0 ? [[cli, values.capsOf(caps)]] : []))),
        ...{ createdAt: r.createdAt, revokedAt: r.revokedAt },
      }),
    );
    await this.#all("harnesses", async (h) => {
      const { id, name, kind, model, effort, maxWorking } = h;
      const all = { id, workspaceId, ownerId: await this.#owner("harnesses", h), name, kind, model, effort, maxWorking };
      if ("runnerId" in h) return this.#add(schema.harnesses, { ...all, type: "cli", runnerId: h.runnerId, permissionMode: h.permissionMode });
      const { baseUrl, systemPrompt, maxTokens, temperature, addressChangedAt } = h;
      return this.#add(schema.harnesses, { ...all, type: "cloud", baseUrl, systemPrompt, maxTokens, temperature, addressChangedAt });
    });
    const kinds = new Map<string, Read<"marketplaces">["kind"]>();
    await this.#all("marketplaces", async (m) => {
      kinds.set(m.id, m.kind);
      await this.#add(schema.marketplaces, { ...m, workspaceId, ownerId: await this.#owner("marketplaces", m) });
    });
    // By their ids in the archive: a file is read there.
    const files = new Map<string, SkillFile[]>();
    const packaged = async (list: { path: string; fileId: string }[]) => {
      const read: SkillFile[] = [];
      for (const { path, fileId } of list) read.push({ path, content: await bytesOf(archive, fileId) });
      return read;
    };
    await each(this.#at.model.plugins, async (p) => {
      if (p.source === "site") files.set(this.#at.ground.map.of(p.id), await packaged(p.files));
    });
    const entries = new Map<string, ReturnType<typeof entryOf>[]>();
    await this.#all("plugins", async (p) => {
      const kind = p.source === "generated" ? "marketplace" : kinds.get(p.marketplaceId)!;
      const its = files.get(p.id) ?? [];
      files.delete(p.id);
      const { offered, unread, native } = { native: undefined, ...(await offeredBy(p, its, kind, gitFileUrls)) };
      if (unread) repair(say("import.repair.plugin", { name: p.name }));
      const lists = { table: p.created.tables, field: p.created.fields, agent: p.created.agents, trigger: p.created.triggers, tool: p.created.tools };
      const made = Object.entries(lists).map(
        ([of, list]) => [of, list.map((one) => ({ id: (one as Record<string, string>)[`${of}Id`]!, from: one.from }))] as const,
      );
      const from = Object.fromEntries(made.flatMap(([, list]) => list.flatMap((one) => (one.from === null ? [] : [[one.from, one.id]]))));
      const created = {
        ...Object.fromEntries(made.flatMap(([of, list]) => (list.length > 0 ? [[of, list.map((one) => one.id)]] : []))),
        ...(Object.keys(from).length > 0 && { from }),
      };
      const row = {
        ...{ id: p.id, workspaceId, ownerId: await this.#owner("plugins", p), name: p.name, description: p.description, created },
        ...{ layout: offered.layout, components: offered.components, definitions: offered.definitions, notImported: offered.notImported },
      };
      if (p.source === "generated") {
        await tx.insert(schema.plugins).values({ ...row, source: "generated" });
        return;
      }
      const autoUpdateBy = await this.#by("plugins", p.id, "autoUpdateById", p.autoUpdateById, null);
      entries.set(p.marketplaceId, [...(entries.get(p.marketplaceId) ?? []), entryOf(p)]);
      const { marketplaceId, entryName, url, sha, version, community, contentDigest } = p;
      const updatedAt = sql`${p.updatedAt}::timestamptz`;
      await tx
        .insert(schema.plugins)
        .values({ ...row, source: "marketplace", marketplaceId, entryName, url, sha, version, community, contentDigest, autoUpdateBy, updatedAt });
      const pinned = p.source === "git" ? p.native : null;
      const digest = await storePluginFiles(tx, p.id, offered.files);
      // Only what this install read again and found as approved: the file's own native files and digests are its claims, never run.
      // A listed manifest the pin doesn't name: approved again by a manager.
      const reviewed = native?.every((f) => !PLUGIN_MANIFESTS.includes(f.path) || pinned!.manifests.includes(f.path));
      let nativeDigest = pinned && (await storeNativeFiles(tx, p.id, (reviewed && native) || undefined));
      if (pinned && nativeDigest !== pinned.digest) {
        await storeNativeFiles(tx, p.id, undefined);
        nativeDigest = null;
        repair(say("import.repair.native", { name: p.name }));
      }
      await tx
        .update(schema.plugins)
        .set({
          ...{ digest, nativeRoot: p.source === "git" ? p.root : null },
          ...(nativeDigest && { nativeDigest, nativeSha: pinned!.sha, nativeScanDigest: pinned!.scanDigest }),
        })
        .where(eq(schema.plugins.id, p.id));
    });
    for (const [id, list] of entries) await tx.update(schema.marketplaces).set({ entries: list }).where(eq(schema.marketplaces.id, id));
  }

  async #tables() {
    const { tx, into } = this.#at;
    const ofPlugin = new Map<string, Read<"pluginTables">>();
    const fieldNames = new Map<string, string>();
    await this.#all("pluginTables", (t) => {
      ofPlugin.set(t.tableId, t);
      for (const { fieldId, name } of t.fields) fieldNames.set(fieldId, name);
    });
    const nested: { id: string; parentFieldId: string }[] = [];
    await this.#all("tables", async (t) => {
      const { id, name, primitive, parentFieldId, parentRequired, managersOnly } = t;
      const plugin = ofPlugin.get(id);
      if (parentFieldId) nested.push({ id, parentFieldId });
      await this.#add(schema.tables, {
        ...{ id, workspaceId: into.workspaceId, ownerId: await this.#owner("tables", t), name, primitive, parentRequired, managersOnly },
        ...(plugin && { pluginId: plugin.pluginId, pluginComponent: plugin.component, definition: plugin.definition as never }),
      });
    });
    await this.#all("fields", async (f) =>
      this.#add(schema.fields, { ...f, ownerId: await this.#owner("fields", f), pluginField: fieldNames.get(f.id) ?? null }),
    );
    for (const { id, parentFieldId } of nested) await tx.update(schema.tables).set({ parentFieldId }).where(eq(schema.tables.id, id));
  }

  async #toolsAndSkills() {
    const { tx, into, archive, moves, model, ground } = this.#at;
    const { workspaceId, ownerId } = into;
    await this.#all("tools", async (t) => {
      const actions = t.actions.map(({ inputSchema, outputSchema, ...action }) => ({
        ...{ ...action, inputSchema: JSON.parse(inputSchema) as never },
        ...(outputSchema === undefined ? {} : { outputSchema: JSON.parse(outputSchema) as never }),
      }));
      const { id, name, kind, actionsLeftOut, refreshedAt, disabled, pollable, plugin } = t;
      const all = {
        ...{
          id,
          workspaceId,
          ownerId: await this.#owner("tools", t),
          name,
          access: t.access,
          kind,
          actions,
          actionsLeftOut,
          refreshedAt,
          disabled,
          pollable,
          catalogId: t.catalog,
        },
        ...{
          pluginId: plugin?.pluginId ?? null,
          pluginComponent: plugin?.component ?? null,
          upstream: plugin?.upstream ?? null,
          overridden: plugin?.overridden ?? [],
        },
      };
      if (t.kind === "runner") return this.#add(schema.tools, { ...all, runnerId: t.runnerId, runnerTool: t.runnerTool });
      // Its sign-in sends its person back to the address it was made at, and two installs that refresh one end each other's.
      const oauthStatus = moves && t.oauthStatus === "connected" ? "reauthorize" : t.oauthStatus;
      const { url, transport, auth, signedInAt } = t;
      const signedInBy = await this.#by("tools", id, "signedInById", t.signedInById);
      // Its shared account is theirs to disconnect, once they are here: nobody's meanwhile.
      const connectedBy = await this.#by("tools", id, "connectedById", t.connectedById, null);
      return this.#add(schema.tools, { ...all, url, transport, auth, oauthStatus, signedInAt, signedInBy, signInMode: t.signInMode, connectedBy });
    });
    // By their ids in the archive, as their files are read there.
    const files = new Map<string, Pick<Read<"skills">, "files" | "upstream">>();
    await each(model.skills, (s) => void files.set(ground.map.of(s.id), { files: s.files, upstream: s.upstream }));
    const read = async (list: { path: string; fileId: string }[]) => {
      const found: SkillFile[] = [];
      for (const { path, fileId } of list) found.push({ path, content: await bytesOf(archive, fileId) });
      return found;
    };
    await this.#all("skills", async (s) => {
      const { id, name, description, pluginId, builtIn, community } = s;
      await tx
        .insert(schema.skillPackages)
        .values({ id, workspaceId, ownerId: await this.#privateOwner("skills", s), access: s.access, name, description, pluginId, builtIn, community });
      // Each install brings its own.
      if (builtIn) await syncPlatformSkill(tx, workspaceId, ownerId);
      else {
        const its = files.get(id)!;
        const inEffect = await read(its.files);
        await store(tx, null, id, inEffect, validatePackage(inEffect).skills);
        await storeUpstream(tx, id, await read(its.upstream));
      }
      for (const toolId of s.requiredToolIds) await this.#add(schema.skillPackageTools, { packageId: id, toolId });
    });
  }

  async #agents() {
    const { into, ground } = this.#at;
    const { workspaceId } = into;
    const consulted: { agentId: string; consultedId: string }[] = [];
    await this.#all("agents", async (a) => {
      const {
        id,
        name,
        harnessId,
        systemPrompt,
        description,
        model,
        effort,
        bundles,
        selfLearning,
        consultMode,
        escalateMode,
        preferAgents,
        cliRules,
        builtIn,
      } = a;
      await this.#add(schema.agents, {
        ...{ id, workspaceId, ownerId: await this.#privateOwner("agents", a), access: a.access, name, harnessId, systemPrompt, description, model, effort },
        ...{ bundles, selfLearning, canWait: a.canWait, pushDefaultBranch: a.pushDefaultBranch ?? false },
        ...{ consultMode, escalateMode, preferAgents, cliRules, builtIn, allTables: a.dataTables === "all", modelRule: values.ruleOf(a.modelRule) as never },
        ...{ pluginId: a.plugin?.pluginId ?? null, pluginComponent: a.plugin?.component ?? null, extraInstructions: a.extraInstructions },
      });
      if (a.dataTables !== "all")
        for (const tableId of a.dataTables)
          await this.#add(schema.agentTables, { agentId: id, tableId, templateName: a.plugin?.tables.find((t) => t.tableId === tableId)?.name ?? null });
      for (const packageId of a.skillPackageIds) await this.#add(schema.agentSkills, { agentId: id, packageId });
      for (const toolId of a.toolIds) await this.#add(schema.agentTools, { agentId: id, toolId });
      for (const pluginId of a.nativePluginIds) await this.#add(schema.agentNativePlugins, { agentId: id, pluginId });
      for (const consultedId of a.consults) consulted.push({ agentId: id, consultedId });
      // It asks nobody in the place of someone who isn't here.
      for (const userId of a.escalations)
        if (await this.#by("agents", id, "escalations[]", userId, null)) await this.#add(schema.agentEscalations, { agentId: id, userId }, { again: true });
    });
    for (const row of consulted) await this.#add(schema.agentConsults, row);
    await this.#all("triggers", async (t) => {
      const { id, agentId, enabled, name, instructions, concurrency, rateCap, nextFireAt, lastCheckedAt, pollCursor, webhookUrlAt, webhookSignature } = t;
      const config = values.configOf(t.config);
      // Off until its person accepts their invitation, and theirs again then, as it was. A chat or a button goes on: it runs as whoever starts it.
      const waits = config.kind === "manual" ? undefined : ground.absent(t.ownerId);
      // A private one waits for its person with nobody's name on it: whoever loads the file doesn't see it.
      const ownerId = waits ? (ownersAlone(t) ? null : into.ownerId) : await this.#privateOwner("triggers", t);
      if (waits) {
        this.#waiting.set(id, waits);
        await this.#holder.off(waits, id, enabled);
      }
      this.#owners.set(id, ownerId);
      if (config.kind === "poll") this.#polls.set(id, pollSource(config));
      const { config: its, doneWhen, ...rest } = t.plugin?.upstream ?? {};
      await this.#add(schema.triggers, {
        ...{
          id,
          ownerId,
          access: t.access,
          agentId,
          kind: config.kind,
          enabled: enabled && !waits,
          name,
          instructions,
          concurrency,
          rateCap,
          config,
          doneWhen: values.checkOf(t.doneWhen),
        },
        ...{ nextFireAt, lastCheckedAt, webhookUrlAt, webhookSignature, workspaceKey: t.workspaceKey, createdAt: t.createdAt, updatedAt: t.updatedAt },
        pollCursor: pollCursor && {
          ...{ lastPoll: pollCursor.lastPoll, startedAt: pollCursor.startedAt, token: pollCursor.nextPage },
          ...{ ...(pollCursor.cutShort > 0 && { cutShort: pollCursor.cutShort }), ...kept({ tokenLost: pollCursor.tokenLost }) },
        },
        changedBy: await this.#by("triggers", id, "changedById", t.changedById),
        ...{ heldAt: t.heldAt, heldBy: await this.#by("triggers", id, "heldById", t.heldById, null), heldByAgent: t.heldByAgent },
        webhookFiltered: Object.fromEntries(t.webhookFiltered.map(({ name, count, at }) => [name, { count, at }])),
        ...{ pluginId: t.plugin?.pluginId ?? null, pluginComponent: t.plugin?.component ?? null, overridden: t.plugin?.overridden ?? [] },
        upstream: t.plugin?.upstream
          ? { ...rest, ...(its && { config: values.configOf(its) }), ...(doneWhen !== undefined && { doneWhen: values.checkOf(doneWhen) }) }
          : null,
      });
    });
  }

  /** The workflows, the shared pages and memory, the settings and the budgets. */
  async #work() {
    const { tx, into, ground } = this.#at;
    const { workspaceId } = into;
    await this.#all("workflows", async (w) => {
      const { id, name, access, version, schedule, def } = w;
      await this.#add(schema.workflows, { id, workspaceId, ownerId: await this.#privateOwner("workflows", w), access, name, currentVersion: version });
      const savedBy = await this.#by("versions", `${id} ${version}`, "savedById", w.savedById);
      await this.#add(schema.workflowVersions, { workflowId: id, version, ownerId: savedBy, def: values.definitionOf(def) });
      if (!schedule || def.trigger.type !== "schedule") return;
      const { cron, timezone } = def.trigger.field;
      const { enabled, workspaceKey, nextFireAt, lastCheckedAt } = schedule;
      const waits = ground.absent(schedule.ownerId);
      if (waits) await this.#holder.off(waits, id, enabled);
      const its = { ownerId: waits ? into.ownerId : schedule.ownerId, enabled: enabled && !waits };
      await this.#add(schema.schedules, { workflowId: id, ...its, cron, timezone, workspaceKey, nextFireAt, lastCheckedAt });
    });
    await this.#all("deletedWorkflows", async (w) => {
      const { id, name, access, version, createdAt, deletedAt } = w;
      await this.#add(schema.workflows, {
        ...{
          id,
          workspaceId,
          ownerId: await this.#privateOwner("deletedWorkflows", w),
          access,
          name,
          currentVersion: version,
          createdAt,
          archivedAt: deletedAt,
        },
      });
    });
    await this.#all("versions", async (v) => {
      const { workflowId, version, def, createdAt } = v;
      const ownerId = await this.#by("versions", `${workflowId} ${version}`, "savedById", v.savedById);
      await this.#add(schema.workflowVersions, { workflowId, version, ownerId, def: values.definitionOf(def), createdAt });
    });
    await this.#all("pages", async (p) => {
      const ownerId = await this.#privateOwner("pages", p);
      await this.#add(schema.pages, { id: p.id, workspaceId, ownerId, title: p.title, access: p.access, createdAt: p.createdAt });
      for (const { version, code, powers, agentId, approvedById, approvedAt } of p.approvals) {
        const approvedBy = await this.#by("pages", `${p.id} ${version}`, "approvals[].approvedById", approvedById);
        await this.#add(schema.pageVersions, { pageId: p.id, version, code, powers: this.#asking(p.id, powers), agentId, approvedBy, createdAt: approvedAt });
      }
    });
    if (this.#asksFewer.size > 0) this.#at.repair(say("import.repair.asksFewer", { count: this.#asksFewer.size }));
    await this.#all("grants", ({ item, subject: s, ...g }) =>
      this.#add(
        schema.accessGrants,
        {
          ...{ ...g, workspaceId, itemType: item.kind, itemId: item.id },
          ...{ userId: s.kind === "person" ? s.personId : null, teamId: s.kind === "team" ? s.teamId : null, everyone: s.kind === "everyone" },
        },
        // Given back as someone accepts, it may have been given them again meanwhile.
        { again: true },
      ),
    );
    await this.#all("memories", async (m) => {
      const { id, tableId, agentId, path, name, description, type, body, acceptedAt, removedAt, updatedAt } = m;
      const scope = tableId ? "table" : agentId ? "agent" : "workspace";
      await this.#add(schema.memories, {
        ...{ id, workspaceId, ownerId: await this.#owner("memories", m), scope, tableId, agentId, path, name, description, type, body },
        ...{ author: agentWrote(m.writtenBy), acceptedAt, removedAt, updatedAt, revision: 1 },
      });
    });
    await this.#all("settings", async (s) => {
      const releaseNotesBy = await this.#by("settings", workspaceId, "releaseNotesById", s.releaseNotesById, null);
      const { checkpoint, strictPermissions, budgetTimeZone, budgetsSince, automationsHeldAt } = s;
      await this.#add(schema.workspaceSettings, { workspaceId, checkpoint, strictPermissions, budgetTimeZone, releaseNotesBy });
      // The automations hold travels: a loaded copy doesn't start what someone deliberately stopped.
      const held = automationsHeldAt
        ? {
            automationsHeldAt: new Date(automationsHeldAt),
            automationsHeldBy: await this.#by("settings", workspaceId, "automationsHeldById", s.automationsHeldById, null),
          }
        : {};
      if (budgetsSince || automationsHeldAt)
        await tx
          .update(schema.workspaces)
          .set({ ...(budgetsSince ? { budgetsSince: new Date(budgetsSince) } : {}), ...held })
          .where(eq(schema.workspaces.id, workspaceId));
    });
    await this.#all("budgets", async (b) => {
      const { id, kind, agentId, triggerId, period, cents: amountCents } = b;
      const scope = agentId ? "agent" : triggerId ? "trigger" : "workspace";
      await this.#add(schema.spendingLimits, {
        ...{ id, workspaceId, kind, scope, agentId, triggerId, period, amountCents, setBy: await this.#by("budgets", id, "setById", b.setById) },
      });
    });
    await this.#all("endedBudgets", async (b) => {
      const { id, kind, triggerId, name, period, cents: amountCents, endsAt } = b;
      const setBy = await this.#by("endedBudgets", id, "setById", b.setById);
      await this.#add(schema.spendingLimits, { id, workspaceId, kind, scope: "trigger", triggerId, name, period, amountCents, setBy, endsAt });
    });
    await this.#all("prices", async ({ harnessId, model, rates, setById }) => {
      const setBy = await this.#by("prices", `${harnessId} ${model}`, "setById", setById);
      const { input: inputMicros, output: outputMicros, cacheRead: cacheReadMicros, cacheWrite: cacheWriteMicros } = rates ?? {};
      await this.#add(schema.modelPrices, { harnessId, model, free: rates === null, inputMicros, outputMicros, cacheReadMicros, cacheWriteMicros, setBy });
    });
  }

  /** The secrets, each sealed anew where the product keeps it. */
  async #secrets() {
    const { tx, secrets, repair } = this.#at;
    /** Writes a hash the install finds its thing by: taken by another workspace's, as a second copy of a file has it, it stays theirs. */
    const unlessTaken = async (write: (inner: Tx) => Promise<unknown>, otherwise: () => Promise<Message>) => {
      try {
        await tx.transaction((inner) => write(inner));
      } catch (err) {
        if (errorCode(err) !== "23505") throw err;
        repair(await otherwise());
      }
    };
    const toolOf = async (id: string) => (await tx.select().from(schema.tools).where(eq(schema.tools.id, id)))[0]!;
    const setTool = (id: string, set: Partial<Tool>) => tx.update(schema.tools).set(set).where(eq(schema.tools.id, id));
    const signIn = async (toolId: string, change: (state: OAuthState) => void) => {
      const state = openState(secrets, toolId, (await toolOf(toolId)).oauthSealed);
      change(state);
      await setTool(toolId, sealState(secrets, toolId, state));
    };
    await this.#all("secrets", async (s) => {
      switch (s.field) {
        case "apiKey":
          await tx
            .update(schema.harnesses)
            .set({ apiKeySealed: secrets.seal(s.value, apiKeyAad(s.harnessId)) })
            .where(eq(schema.harnesses.id, s.harnessId));
          return;
        case "baseUrl":
          await tx.update(schema.harnesses).set({ baseUrl: s.value }).where(eq(schema.harnesses.id, s.harnessId));
          return;
        case "url":
          await setTool(s.toolId, { urlSealed: secrets.seal(JSON.stringify(s.value), urlAad(s.toolId)) });
          return;
        case "pluginUrl": {
          const tool = await toolOf(s.toolId);
          // With a setting's place in it, one its owner left alone is the tool's own address too.
          const own = s.value.includes("${") && tool.urlSealed === null && splitSecretUrl(s.value).url === tool.url;
          await setTool(s.toolId, { upstream: { ...tool.upstream, url: s.value }, ...(own && { url: s.value }) });
          return;
        }
        case "header": {
          const { url, headersSealed } = await toolOf(s.toolId);
          await setTool(s.toolId, { headersSealed: { ...headersSealed, [s.name]: secrets.seal(s.value, headerAad(s.toolId, s.name, url!)) } });
          return;
        }
        case "oauth": {
          const { current, signIn: id, entered, provided } = s.value;
          await signIn(s.toolId, (state) => Object.assign(state, kept({ current, signIn: id, entered: entered && kept(entered), provided })));
          return;
        }
        case "oauthClient":
          return signIn(s.toolId, (state) => void (state.issuers[s.issuer] = { ...state.issuers[s.issuer], client: JSON.parse(s.value) as never }));
        case "oauthTokens":
          return signIn(s.toolId, (state) => void (state.issuers[s.issuer] = { ...state.issuers[s.issuer], tokens: JSON.parse(s.value) as never }));
        case "oauthDiscovery":
          return signIn(s.toolId, (state) => void (state.discovery = JSON.parse(s.value) as never));
        case "signingSecret":
          await tx
            .update(schema.triggers)
            .set({ webhookSigningSecretSealed: secrets.seal(s.value, signingSecretAad(s.triggerId)) })
            .where(eq(schema.triggers.id, s.triggerId));
          return;
        case "webhookUrlHash":
          return unlessTaken(
            (inner) => inner.update(schema.triggers).set({ webhookSecretHash: s.value }).where(eq(schema.triggers.id, s.triggerId)),
            async () => {
              const [row] = await tx
                .update(schema.triggers)
                .set({ webhookUrlAt: null })
                .where(eq(schema.triggers.id, s.triggerId))
                .returning({ name: schema.triggers.name });
              return say("import.repair.webhook", { name: row!.name });
            },
          );
        case "runnerTokenHash":
          return unlessTaken(
            (inner) => inner.update(schema.runners).set({ tokenHash: s.value }).where(eq(schema.runners.id, s.runnerId)),
            async () => {
              const [row] = await tx.select({ name: schema.runners.name }).from(schema.runners).where(eq(schema.runners.id, s.runnerId));
              return say("import.repair.runner", { name: row!.name });
            },
          );
      }
    });
  }

  /** What each agent may do with its tools, bound to both as they are loaded. */
  async #permissions() {
    const { tx, into } = this.#at;
    for (const tool of await tx.select().from(schema.tools).where(eq(schema.tools.workspaceId, into.workspaceId))) this.#tools.set(tool.id, tool);
    await this.#all("decisions", async ({ agentId, toolId, action, decision, strict, limits }) => {
      const strictTarget = strict || limits?.ended === null ? await this.#strictTarget(agentId, toolId) : null;
      await this.#add(schema.agentToolDecisions, {
        ...{ agentId, toolId, action, decision, strictTarget: strict ? strictTarget : null },
        limits: limits && this.#limitsOf(toolId, action, limits, strictTarget),
      });
    });
  }
  /**
   * An action's limits as they are saved here: bound to the input the action takes here and to the tool as strict permissions
   * review it, while they held; ended, for the same reason (strict: by a target that matches nothing, as `endedLimits` reads it).
   */
  #limitsOf(toolId: string, action: string, limits: NonNullable<Read<"decisions">["limits"]>, strictTarget: string | null) {
    const { runWhen, neverWhen, ended } = limits;
    const listed = this.#tools.get(toolId)?.actions?.find((a) => a.name === action);
    const schema = listed ? schemaPrint(listed.inputSchema) : GONE;
    if (ended === "strict") return { runWhen, neverWhen, schema, strictTarget: GONE };
    if (ended || !listed) return { runWhen, neverWhen, schema, strictTarget: null, ended: ended ?? ("tool" as const) };
    return { runWhen, neverWhen, schema, strictTarget };
  }
  /** Under strict permissions, what the tool is for the agent as both are; null without them. `revision`: a proposal's, which names no agent's. */
  async #strictTarget(agentId: string, toolId: string, revision?: number): Promise<string | null> {
    const { tx, into } = this.#at;
    const of = revision === undefined ? agentId : "";
    if (!this.#strict.has(of)) this.#strict.set(of, await strictTargets(tx, into.workspaceId, of, [...this.#tools.values()], revision));
    const tool = this.#tools.get(toolId);
    return (tool && this.#strict.get(of)?.(tool)) ?? null;
  }
  /** What a permission was given for: the tool as it is here, or something it isn't any more. */
  #targetOf(toolId: string, current: boolean): string {
    const tool = current ? this.#tools.get(toolId) : undefined;
    return tool ? toolPermissionTarget(tool) : GONE;
  }
  #markOf(toolId: string, current: boolean): string {
    const tool = current ? this.#tools.get(toolId) : undefined;
    return tool ? toolMark(this.#at.secrets, { tool, mine: null }) : GONE;
  }
  #keyOf(tool: NonNullable<HistoryRecord<"sessions">["running"]>["tool"] | null): string | null {
    return tool === null || typeof tool === "string" ? tool : toolKey(tool.toolId, this.#markOf(tool.toolId, tool.current), tool.action);
  }
  async #subjectOf(s: HistoryRecord<"jobs">["remembered"]["allow"][number]) {
    if (s.kind === "cli") return s;
    const { kind, agentId, toolId, action, current, strict } = s;
    const strictTarget = strict ? ((current ? await this.#strictTarget(agentId, toolId) : null) ?? GONE) : null;
    return { kind, agentId, toolId, action, target: this.#targetOf(toolId, current), ...kept({ strictTarget }) };
  }

  /** The Job of `jobId`, by its id in the archive, unless it is held: its key would name nothing. */
  #link(was: string | null, id: string | null): string | null {
    return was !== null && this.#at.ground.isHeld(was) ? null : id;
  }

  /** The definition of a Job of `triggerId`, whose first node has that trigger's id, as every reader of its steps expects. */
  #withTrigger(def: WorkflowDef, triggerId: string | null): WorkflowDef {
    const { trigger, edges } = def;
    const was = trigger.field.id;
    if (triggerId === null) return def;
    this.#nodes.set(was, triggerId);
    const field = { ...trigger.field, id: triggerId };
    return {
      ...def,
      trigger: { ...trigger, field } as typeof trigger,
      edges: edges.map((e) => (e.from === was ? { ...e, from: triggerId } : e)),
    };
  }

  async #jobs() {
    const { tx, into, secrets, model, ground } = this.#at;
    const { workspaceId } = into;
    const linked = { conversation: false, rerun: false };
    await this.#all("roots", async (r) => {
      const { id, kind, jobId: runId, jobs, countedFrom, state, dontAsk, declinedJobId, createdAt } = r;
      const root = { id, workspaceId, ownerId: await this.#owner("roots", r), kind, runId, jobs, countedFrom, state, dontAsk, createdAt };
      await this.#add(schema.roots, { ...root, declinedJobId: declinedJobId ?? null });
    });
    const prints = new Map<string, string | null>();
    /** The hash of the agent a conversation is with, as it is loaded: what its person knows, unless it was changed since. */
    const printOf = async (j: Read<"jobs">, def: ReturnType<typeof values.definitionOf> | null): Promise<string | null> => {
      if (j.agentChanged === null) return null;
      if (j.agentChanged) return GONE;
      let of = def;
      if (!of && j.workflowId) {
        const { workflowVersions: v } = schema;
        const [found] = await tx
          .select({ def: v.def })
          .from(v)
          .where(and(eq(v.workflowId, j.workflowId), eq(v.version, j.version)));
        of = found?.def ?? null;
      }
      const field = of?.trigger.field;
      const agentId = j.agentId ?? (field?.type === "chat" ? field.agentId : null);
      if (!agentId) return GONE;
      if (!prints.has(agentId)) prints.set(agentId, await agentPrint(tx, { agentId } as never, of));
      return prints.get(agentId) ?? GONE;
    };
    await this.#all(
      "jobs",
      async (j) => {
        const { id, source, workflowId, version, agentId, agentName, triggerId, madeBy, rootId, status, error, createdAt, finishedAt } = j;
        const { contentRemovedAt, steeredAt, managersOnly, conversationId, sharedAt, shareVersion, setupWakeAt, setupPostponedAt, planOverrideUntil } = j;
        const def = j.def && this.#withTrigger(values.definitionOf(j.def), triggerId);
        const itself = conversationId === id;
        if (conversationId && !itself) linked.conversation = true;
        if (j.rerunOfId) linked.rerun = true;
        const [allow, deny] = [[], []] as [unknown[], unknown[]];
        for (const s of j.remembered.allow) allow.push(await this.#subjectOf(s));
        for (const s of j.remembered.deny) deny.push(await this.#subjectOf(s));
        // Its session asks for one as it goes on; an ended chat's is made as it is opened again.
        const token = source === "agent" && (status === "running" || status === "waiting") ? issueJobToken(secrets, id) : null;
        if (j.privateStart === null) this.#startsUntold.push(id);
        await this.#add(schema.runs, {
          ...{ id, workspaceId, ownerId: await this.#owner("jobs", j), source, workflowId, version, agentId, agentName, triggerId },
          ...{ jobTriggerId: madeBy?.triggerId ?? null, jobTriggerName: madeBy?.name ?? null, jobLimitCents: madeBy?.limitCents ?? null, def },
          ...{ snapshot: j.agent && values.snapshotOf(j.agent, 0), remembered: { allow, deny } as never, cause: values.causeOf(j.cause), rootId, status },
          ...{ tokenHash: token?.hash ?? null, tokenSealed: token?.sealed ?? null, trigger: values.firingOf(j, (t) => this.#polls.get(t) ?? GONE), error },
          ...{ createdAt, finishedAt, failureAcknowledgedAt: j.failureSeenAt, contentRemovedAt, steeredAt, managersOnly, sharedAt, shareVersion },
          privateStart: j.privateStart ?? false,
          failureAcknowledgedBy: await this.#by("jobs", id, "failureSeenById", j.failureSeenById),
          ...{ conversationId: itself ? id : null, agentPrint: await printOf(j, def), setupWakeAt, setupPostponedAt, planOverrideUntil },
          ...{ wouldHave: values.wouldHaveOf(j.wouldHave), proof: values.proofOf(j.proof, contentRemovedAt !== null) },
        });
      },
      (j) => {
        // Known before a Job is held or loaded, by its archive id: its helpers are dropped even when it is held for someone.
        if (j.contentRemovedAt !== null) this.#erased.add(j.id);
        return false;
      },
    );
    // The Jobs they name are all there by now, in whichever order the file has them.
    if (!linked.conversation && !linked.rerun) return;
    let links: { id: string; conversationId: string | null; rerunOf: string | null }[] = [];
    const link = async () => {
      const rows = JSON.stringify(links);
      links = [];
      // One it was run again from may be gone, for what is given back later.
      await tx.execute(sql`update ${schema.runs} set conversation_id = coalesce(l."conversationId", ${schema.runs}.conversation_id),
          rerun_of = (select was.id from ${schema.runs} was where was.id = l."rerunOf")
        from jsonb_to_recordset(${rows}::jsonb) as l(id text, "conversationId" text, "rerunOf" text) where ${schema.runs}.id = l.id`);
    };
    await each(model.jobs, async (j) => {
      const conversation = j.conversationId === j.id ? null : j.conversationId;
      if ((!conversation && !j.rerunOfId) || ground.isHeld(j.id)) return;
      const rerunOf = this.#link(j.rerunOfId, j.rerunOfId && ground.map.of(j.rerunOfId));
      links.push({ id: ground.map.of(j.id), conversationId: conversation && ground.map.of(conversation), rerunOf });
      if (links.length === 1000) await link();
    });
    if (links.length > 0) await link();
  }

  async #cases() {
    const { workspaceId } = this.#at.into;
    await this.#all("cases", async ({ id, agentId, input, title, note, jobId: sourceRunId, keptById, createdAt, contentUntil }) =>
      this.#add(schema.cases, {
        ...{ id, workspaceId, agentId, input: values.caseInputOf(input), title, note, sourceRunId, createdAt, contentUntil },
        createdBy: await this.#by("cases", id, "keptById", keptById),
      }),
    );
  }

  /** Whether the node `nodeId` of the Job `runId`, written already, is a workflow's wait step, in the version its run is pinned to. */
  async #isWaitStep(runId: string, nodeId: string): Promise<boolean> {
    await this.#rows.flush();
    const { runs } = schema;
    const [run] = await this.#at.tx
      .select({ source: runs.source, workflowId: runs.workflowId, version: runs.version, def: runs.def })
      .from(runs)
      .where(eq(runs.id, runId));
    return run?.source === "workflow" && (await defOf(run, this.#at.tx)).steps.some((step) => step.id === nodeId && step.type === "wait");
  }

  /** Jobs of an archive from before Custom workflows, told a Private workflow's start by their limits: only a Private one kept itself as one then. */
  async #privateStarts() {
    const { tx } = this.#at;
    // A thousand at a time, as `#versions` writes: an archive's Jobs are more than one statement's parameters.
    for (let i = 0; i < this.#startsUntold.length; i += 1000)
      await tx
        .update(schema.runs)
        .set({ privateStart: true })
        .where(
          and(
            inArray(schema.runs.id, this.#startsUntold.slice(i, i + 1000)),
            exists(
              tx
                .select({ id: schema.runLimits.runId })
                .from(schema.runLimits)
                .where(and(eq(schema.runLimits.runId, schema.runs.id), eq(schema.runLimits.itemType, "workflow"))),
            ),
          ),
        );
  }

  async #steps() {
    const { tx, model, ground } = this.#at;
    let interrupted = false;
    await this.#all("steps", async (s) => {
      const { id, jobId: runId, nodeId, iteration, status, sessionId, startDeliveredAt, lastActivityAt, idleSince, shareVersion, eventSeq } = s;
      const { inputsNumbered, inputsReceived, startInput, carryFrom, error, startedAt, finishedAt, harnessId, matched, candidates, working, turnStatus } = s;
      interrupted ||= s.interruptedAfter !== null;
      // A chat whose session ended, its runner never having said how its last turn did: it is between turns, or nothing would ever complete it.
      const quiet = s.start?.interactive && status === "running" && s.resumeAfter?.ended && !working && turnStatus === "unknown";
      // A workflow's wait step has no agent to tell. For a time, which this install's clock reads as well, it waits here for the
      // same time, settled by the tick once the workspace is released (`notHeld`); else it completes as its wait ended, taking Else.
      const ofStep = !!s.wait && (await this.#isWaitStep(runId, nodeId));
      const kept = ofStep && s.wait!.kind === "time" ? newId("wait") : null;
      if (kept) this.#kept.push({ id: kept, stepRunId: id, runId, dueAt: s.wait!.until });
      else if (s.wait) this.#waited.push({ id, runId, kind: s.wait.kind, dueAt: s.wait.until, ofStep });
      await this.#add(schema.stepRuns, {
        ...({ id, runId, iteration, status, sessionId, startDeliveredAt, lastActivityAt, idleSince, shareVersion, eventSeq } as const),
        nodeId: this.#nodes.get(nodeId) ?? nodeId,
        ...{ inputsNumbered, inputsReceived, startInput, carryFrom, error, startedAt, finishedAt, harnessId, matched, candidates, working, turnStatus },
        ...{ turnId: s.turnId, interruptible: s.interruptible, codexInputId: s.codexInputId, workerStartedFor: s.workerStartedForId },
        ...{ queuedAt: s.queuedAt, queueClass: s.queueClass, nativePlugins: s.nativePlugins, ...(values.stepValues(s) as object) },
        ...(quiet && { turnStatus: "idle" as const, idleSince: idleSince ?? lastActivityAt ?? this.#at.now.toISOString() }),
        // Its wait ended, as `settleWait` ends one: it queues to go on, and its status is its Questions' (`#waitsEnded`).
        ...(kept && {
          ...{ status: "waiting" as const, working: false },
          pendingAction: { kind: "resume" as const, wait: { id: kept, until: s.wait!.until, made: this.#at.now.toISOString() } },
        }),
        ...(ofStep &&
          !kept && {
            ...{ status: "succeeded" as const, working: false, finishedAt: this.#at.now.toISOString(), pendingAction: null },
            outputs: await stepOutputs(tx, { kind: s.wait!.kind, workspaceId: this.#at.into.workspaceId }, "unmet", undefined),
          }),
        ...(s.wait &&
          !ofStep && {
            ...{ status: "running" as const, working: false, queuedAt: this.#at.now.toISOString(), queueClass: "resume" as const },
            pendingAction: { kind: s.runsOn === "cloud" ? ("deliver" as const) : ("resume" as const), over: true as const },
          }),
      });
    });
    await this.#all("messages", async (m) => {
      const { id, jobId: runId, stepId: stepRunId, role, text, toolCall, createdAt, endedAt, doneAt, denied, deliveredAt, writtenAt, input, carriedIn } = m;
      await this.#add(schema.messages, {
        ...{
          id,
          ownerId: await this.#by("messages", id, "authorId", m.authorId),
          runId,
          stepRunId,
          role,
          text: text as string,
          files: values.filesOf(m.files),
        },
        toolCall: toolCall && { toolCallId: toolCall.callId, turnId: toolCall.turnId, args: { id: toolCall.asked as string } },
        ...{ result: values.resultOf(m.shown, runId) as never, args: m.args?.map(({ name, value, cut }) => ({ name, value, ...(cut && { cut }) })) ?? null },
        ...{ createdAt, endedAt, doneAt, denied, deliveredAt, writtenAt, input, carriedIn },
      });
    });
    const now = this.#at.now.toISOString();
    for (const w of this.#kept) await this.#add(schema.waits, { ...w, workspaceId: this.#at.into.workspaceId, kind: "time", state: "waiting", createdAt: now });
    for (const w of this.#waited) {
      const { workspaceId } = this.#at.into;
      // Settled, so that a resume whose transcript stayed behind goes on in a new session (`wokenFromWait`).
      const wait = { id: newId("wait"), stepRunId: w.id, runId: w.runId, workspaceId, kind: w.kind, dueAt: w.dueAt, state: "unmet" as const };
      await this.#add(schema.waits, { ...wait, checkedAt: now, createdAt: now, settledAt: now });
      if (!w.ofStep)
        await this.#add(schema.messages, {
          ...{ id: newId("msg"), ownerId: null, runId: w.runId, stepRunId: w.id, role: "user", text: WAIT_MOVED_TEXT },
          ...{ result: { kind: "event", event: "wait-over" }, createdAt: now },
        });
    }
    if (interrupted)
      await each(model.steps, async (s) => {
        if (s.interruptedAfter === null || ground.isHeld(s.jobId)) return;
        const { messageId } = s.interruptedAfter;
        // Where the messages are is made as they are written; before all of them, for one with none.
        const [at] = messageId
          ? await tx
              .select({ position: schema.messages.position })
              .from(schema.messages)
              .where(eq(schema.messages.id, ground.map.of(messageId)))
          : [];
        await tx
          .update(schema.stepRuns)
          .set({ interruptAfterPosition: at?.position ?? 0 })
          .where(eq(schema.stepRuns.id, ground.map.of(s.id)));
      });
    await this.#all("artifacts", async (a) => {
      const { id, jobId: runId, stepId: stepRunId, messageId, title, format, code, replacesId: replaces, createdAt } = a;
      await this.#add(schema.artifacts, { id, runId, stepRunId, messageId, title, format, code, replaces, createdAt });
      for (const userId of a.runsForIds)
        if (await this.#by("artifacts", id, "runsForIds[]", userId, null))
          await this.#add(schema.artifactConsents, { artifactId: id, userId }, { again: true });
    });
    await this.#all("queued", async (q) => {
      const { jobId: runId, stepId: stepRunId, state, text, skillId, error, steerTurn, acknowledgedAt: ackedAt, createdAt, updatedAt } = q;
      // Once sent, it has the id of the message it became.
      const id = q.messageId ?? q.id;
      const ownerId = await this.#by("queued", id, "authorId", q.authorId);
      await this.#add(schema.chatQueue, {
        id,
        ownerId,
        runId,
        stepRunId,
        state,
        text,
        skillId,
        files: values.filesOf(q.files),
        error,
        steerTurn,
        ackedAt,
        createdAt,
        updatedAt,
      });
    });
    await this.#all("reads", ({ conversationId, source: s }) =>
      this.#add(schema.conversationReads, {
        conversationId,
        source: s.kind === "conversation" ? s.jobId : s.kind === "ranOn" ? `ran-on:${s.runnerId}` : s.kind,
      }),
    );
    await this.#all("limits", ({ jobId: runId, item, createdAt }) => this.#add(schema.runLimits, { runId, itemType: item.kind, itemId: item.id, createdAt }));
    await this.#privateStarts();
    await this.#all("sessions", async (s) => {
      const { id, stepId: stepRunId, harnessId, model: of, effort, status, turnId, pending, approved, running, reminded, seq, createdAt } = s;
      await this.#add(schema.cloudSessions, {
        ...{ id, stepRunId, harnessId, model: of, effort, start: values.startOf(s.start), status, turnId, reminded, seq, createdAt },
        queued: s.queued.map((q) => ({ text: q.text as string, ...kept({ files: values.filesOf(q.files), id: q.messageId }) })),
        pending: pending && {
          ...{ questionId: pending.sessionQuestion, payload: values.payloadOf(pending.payload) as never },
          ...kept({ callId: pending.callId as string | null, key: this.#keyOf(pending.tool) }),
        },
        ...{ approvedCall: (approved?.callId as string | undefined) ?? null, approvedKey: approved ? this.#keyOf(approved.tool) : null },
        // No ref: the call's record stayed with the old install (`tool_effects.call_id`), so its agent is told it was cut by a restart.
        ...{ inFlight: running && { callId: running.callId as string, key: this.#keyOf(running.tool)!, ref: "" }, lastEvent: jsonOf(s.lastEvent) as never },
      });
    });
    let items: { sessionId: string; items: object[] } | undefined;
    const append = async () => {
      if (!items) return;
      const { cloudSessions } = schema;
      await tx
        .update(cloudSessions)
        .set({ items: sql`${cloudSessions.items} || ${JSON.stringify(items.items)}::jsonb` })
        .where(eq(cloudSessions.id, items.sessionId));
      items = undefined;
    };
    await this.#all("transcript", async (t) => {
      if (items?.sessionId !== t.sessionId) await append();
      items ??= { sessionId: t.sessionId, items: [] };
      const { role } = t;
      if (role === "user") items.items.push({ role, text: t.text, ...kept({ files: values.filesOf(t.files), id: t.messageId }) });
      else if (role === "tool") items.items.push({ role, callId: t.callId, name: t.name, result: t.result, isError: t.isError });
      else {
        const toolCalls = t.toolCalls.map((c) => ({ id: c.callId, name: c.name, args: jsonOf(c.args) }));
        items.items.push({ role, text: t.text, toolCalls, ...(t.raw !== null && { raw: jsonOf(t.raw) }) });
      }
    });
    await append();
  }

  async #asked() {
    const { workspaceId } = this.#at.into;
    await this.#all("spending", async (s) => {
      const { toppedUpById, jobId: runId, ...rest } = s;
      await this.#add(schema.spending, { ...rest, workspaceId, runId, toppedUpBy: await this.#by("spending", s.id, "toppedUpById", toppedUpById) });
    });
    await this.#all("calls", async (c) => {
      const { jobId: runId, stepId: stepRunId, personId, ...rest } = c;
      // Whose subscription it used, which is nobody else's.
      await this.#add(schema.spendingCalls, { ...rest, workspaceId, runId, stepRunId, userId: await this.#by("calls", c.id, "personId", personId, null) });
    });
    await this.#all("toolEffects", async (e) => {
      const { id, jobId: runId, toolId, action, personId, stepId: stepRunId, questionId, startedAt } = e;
      // Its input's fingerprint was keyed by the old install and named the tool's id there: none here, so that while it blocks it
      // refuses every call of its tool's action, not none (`startEffect`).
      // A private account's stays private with its person away, or gone before the export: theirs alone, never shared.
      const ownUserId = e.personal ? ((await this.#by("toolEffects", id, "personId", personId, OWNER_AWAY)) ?? OWNER_AWAY) : null;
      // Its Question too, which only they may be asked (`mayKnow`): held for them, nobody's until they accept.
      if (ownUserId === OWNER_AWAY && questionId) this.#heldQuestions.add(questionId);
      const settledBy = e.settledBy === "person" ? await this.#by("toolEffects", id, "settledById", e.settledById, null) : e.settledBy;
      // One whose outcome nobody knew is taken as declined by nobody: nothing makes it again by itself, and its agent can still
      // lift that once it has checked (`settle_call`).
      const settled =
        e.state === "uncertain"
          ? { state: "declined" as const, settledBy: "nobody", settledAt: this.#at.now }
          : { state: e.state, settledBy, settledAt: e.settledAt };
      await this.#add(schema.toolEffects, { id, workspaceId, runId, toolId, action, inputHash: "", ownUserId, stepRunId, questionId, startedAt, ...settled });
    });
    await this.#all(
      "helpers",
      async (x) => {
        const { jobId: runId, stepId: stepRunId, ...rest } = x;
        // One of the same session's key twice is the first.
        await this.#add(schema.jobHelpers, { ...rest, runId, stepRunId }, { again: true });
      },
      // A helper is its Job's content, removed with it: neither loaded nor held.
      (x) => this.#erased.has(x.jobId),
    );
    await this.#all("questions", async (q) => {
      const { id, jobId: runId, spendingId, pluginId, stepId: stepRunId, sessionId, sessionQuestion, placement, kind, remember, status, about, route } = q;
      const { outcome, createdAt, answeredAt, proposalId, consumedAt, deliveredAt, input, carriedIn, orphaned, rootId, addresseeAgentId, answerBy, grantId } =
        q;
      const subject = remember && (await this.#subjectOf(remember.subject));
      const held = this.#heldQuestions.has(id) ? null : undefined;
      await this.#add(schema.questions, {
        ...{
          id,
          ownerId: await this.#by("questions", id, "ownerId", q.ownerId, held),
          runId,
          spendingId,
          pluginId,
          stepRunId,
          sessionId,
          runnerQuestionId: sessionQuestion,
          placement,
        },
        ...{ kind, payload: values.payloadOf(q.payload) as never, status, answer: values.answerOf(q.answer) as never, outcome, createdAt, answeredAt },
        remember: remember && {
          ...{ scopes: remember.scopes, subject: subject as never, ...kept({ decisions: remember.decisions }) },
          ...(remember.subject.kind === "tool" && { mark: this.#markOf(remember.subject.toolId, remember.marked) }),
        },
        ...{ answeredBy: values.answeredByOf(q.answeredBy), proposalId, consumedAt, deliveredAt, input, carriedIn, orphaned, rootId, apart: q.apart },
        about: about && { tool: about.tool, action: about.action, description: about.description, ...kept({ toolId: about.toolId, limit: about.limit }) },
        ...{ consultRunId: q.consultJobId, addresseeAgentId, addresseeId: await this.#by("questions", id, "addresseeId", q.addresseeId, held) },
        route: route && ({ hop: route.hop, reason: route.reason, tried: route.triedIds, ...kept({ by: route.byId, left: route.left }) } as never),
        ...{ answerBy, grantId, consent: values.consentOf(q.consent) },
      });
    });
    await this.#all("proposals", async (p) => {
      const { id, jobId: runId, agentId, plugin, outcome, difference, groups, status, questionId, createdAt, settledAt } = p;
      const items = [];
      for (const i of p.items) {
        const toolPermissions = [];
        for (const { toolId, unasked, current, strict } of i.toolPermissions ?? []) {
          const id = typeof toolId === "string" ? toolId : null;
          const strictTarget = strict ? ((id && current ? await this.#strictTarget("", id, FROZEN_REVISION) : null) ?? GONE) : null;
          toolPermissions.push({ toolId, unasked, target: id ? this.#targetOf(id, current) : GONE, ...kept({ strictTarget }) });
        }
        const said = (["pending", "failed", "interrupted", "contentRemoved"] as const).flatMap((flag) => (i[flag] ? [[flag, true]] : []));
        items.push({
          ...{
            tool: i.tool,
            input: jsonOf(i.input),
            ...kept({ from: i.from, usedAt: i.usedAt, overHold: i.overHold, reason: jsonOf(i.reason), createdId: i.created, nameFieldId: i.nameField }),
          },
          ...{ ...Object.fromEntries(said), ...(i.toolPermissions && { toolPermissions }), ...(i.shown !== null && { shown: jsonOf(i.shown) }) },
        });
      }
      await this.#add(schema.proposals, {
        ...{ id, ownerId: await this.#owner("proposals", p), runId, agentId, items: items as never, plugin, outcome, difference, groups },
        ...{ notes: values.notesOf(p.notes) as never, setupNotes: p.setupNotes, status, questionId, createdAt, settledAt },
      });
    });
    await this.#all("setupSteps", ({ jobId: runId, manager, ...s }) =>
      this.#add(schema.setupSteps, { ...s, runId, manager: values.managerOf(manager) as never }),
    );
  }

  /** Holds what a trigger that waits for its person had still to do: the scheduler refuses what waits for one that is off. */
  async #waits(kind: "items" | "eventFires", record: { id: string; triggerId: string; status: string }): Promise<boolean> {
    const person = record.status === "deferred" ? this.#waiting.get(record.triggerId) : undefined;
    if (person) await this.#holder.keep(kind, record, { person });
    return !!person;
  }

  async #fired() {
    const { workspaceId } = this.#at.into;
    const earlier = new Set<string>();
    await this.#all("conflicts", async (c) => {
      const { id, pluginId, kind, field, status, createdAt } = c;
      const elementId = c.kind === "tool" ? c.toolId : c.kind === "trigger" ? c.triggerId : c.kind === "table" ? c.tableId : c.skillId;
      await this.#add(schema.pluginConflicts, {
        ...{ id, ownerId: await this.#owner("conflicts", c), pluginId, kind, elementId, field, status, createdAt, runId: c.jobId },
        ...{ old: jsonOf(c.old), mine: jsonOf(c.mine), next: jsonOf(c.next), merged: jsonOf(c.merged) },
      });
    });
    await this.#all("releaseNotes", ({ id, pluginId, sha, version, jobId, status, reason, createdAt, ...r }) =>
      this.#add(schema.pluginReadings, {
        ...{ id, workspaceId, pluginId, sha, version, runId: jobId, status, reason, createdAt },
        facts: values.factsOf(r as HistoryRecord<"releaseNotes">),
      }),
    );
    await this.#all("fires", async (f) => {
      const { id, triggerId, workflowId, scheduledFor, status, jobId, message, createdAt } = f;
      const all = { id, ownerId: await this.#owner("fires", f), scheduledFor, status, runId: jobId, message, createdAt };
      await (triggerId ? this.#add(schema.triggerFires, { ...all, triggerId }) : this.#add(schema.scheduleFires, { ...all, workflowId: workflowId! }));
    });
    // A change's or an event's transaction id (`xid`) never travels: it means nothing in another database. Loaded with none, each
    // counts by its version alone (`aboveFloor`).
    await this.#all("changes", async (c) => {
      const { id, tableId, operation, rowVersion, changedFieldIds, before, after, personId, jobId, stepId, rootId, createdAt } = c;
      if (rowVersion !== null) this.#rowVersions.set(id, rowVersion);
      const actor = !jobId
        ? { type: "user" as const, userId: personId ?? GONE }
        : stepId
          ? { type: "step" as const, runId: jobId, stepId }
          : { type: "job" as const, runId: jobId };
      await this.#add(schema.events, {
        ...{ id, workspaceId, ownerId: await this.#owner("changes", c), tableId, rowId: c.rowId ?? GONE, operation, changedFieldIds, before, after, actor },
        actorAgentId: c.agentId,
        ...{ rootId, createdAt, processedAt: c.matched ? createdAt : null, xid: null },
      });
      for (const triggerId of c.waitingTriggerIds) {
        const fire = { id: newId("fire"), triggerId, eventId: id, status: "deferred" as const, createdAt };
        const person = this.#waiting.get(triggerId);
        if (person)
          await this.#holder.keep("eventFires", { ...fire, ownerId: person.userId, jobId: null, message: null, heldBy: null, startedAt: null }, { person });
        else await this.#add(schema.eventFires, { ...fire, ownerId: this.#owners.get(triggerId) ?? null });
      }
    });
    await this.#all("events", async (e) => {
      const { id, operation, actor, agentId, rootId, createdAt, processedAt, contentRemovedAt } = e;
      if (e.about.kind === "row" && e.about.rowVersion !== null) this.#rowVersions.set(id, e.about.rowVersion);
      await this.#add(schema.events, {
        ...{
          id,
          workspaceId,
          ownerId: await this.#owner("events", e),
          operation,
          actor: values.actorOf(actor),
          actorAgentId: agentId ?? null,
          rootId,
          createdAt,
          processedAt,
          contentRemovedAt,
          xid: null,
        },
        ...(values.eventValues(e) as ReturnType<typeof values.eventValues> & { before: never; after: never }),
      });
    });
    await this.#all("eventFires", async (f) => {
      const { id, triggerId, eventId, status, jobId, message, heldBy, createdAt, startedAt } = f;
      if (await this.#waits("eventFires", f)) return;
      const ownerId = await this.#owner("eventFires", f);
      await this.#add(schema.eventFires, {
        ...{ id, ownerId, triggerId, eventId, status, runId: jobId, message, heldBy: heldBy && values.holderOf(heldBy), createdAt, startedAt },
      });
    });
    await this.#all("items", async (i) => {
      const { id, triggerId, key, content, firstSeen, status, message, jobId, startedAt, contentRemovedAt } = i;
      if (await this.#waits("items", i)) return;
      await this.#add(schema.pollItems, {
        ...{ id, ownerId: this.#owners.get(triggerId) ?? null, triggerId, itemId: key, content, firstSeen, status, message, startedAt, contentRemovedAt },
        // Numbered here as it is loaded (`version`), and of no transaction: a transaction's id means nothing in another database.
        ...{ runId: jobId, xid: null },
      });
    });
    await this.#all("takes", ({ jobId: runId, ...t }) => this.#add(schema.takeRows, { ...t, workspaceId, runId }));
    await this.#all("polls", async (p) => this.#add(schema.polls, { ...p, ownerId: await this.#owner("polls", p) }));
    await this.#all("notes", ({ jobId: runId, ...n }) => this.#add(schema.notes, { ...n, runId }));
    await this.#all("audit", async (a) => {
      const { id, at, agentId: actorAgentId, jobId, resource: resourceType, resourceId, result } = a;
      let { action, details } = a;
      // One this version doesn't know is kept by its name, as its column has no place for it.
      if (typeof action !== "string") {
        if (!earlier.has(action.earlier)) this.#at.repair(say("import.repair.action", { action: action.earlier }));
        earlier.add(action.earlier);
        [action, details] = ["audit.earlier", { ...details, action: action.earlier }];
      }
      const actor = values.auditActorOf(a.actor);
      const ownerId = await this.#owner("audit", a);
      await this.#add(schema.audit, { id, workspaceId, ownerId, at, actor, actorAgentId, jobId, action, resourceType, resourceId, result, details });
    });
  }

  /** What is a person's own: of whoever is here, as the rest is held. */
  async #own() {
    const { tx, into, ground, repair, joined } = this.#at;
    const { workspaceId } = into;
    // Two of the archive's people may be one here, whoever loads it having had an account of their own there.
    const ids = [...ground.people.values()].map((p) => p.userId);
    const taken = joined || new Set(ids).size < ids.length ? new Set<string>() : undefined;
    // What they wrote before they accepted, given a role some other way, keeps its place.
    if (joined)
      for (const m of await tx
        .select({ agentId: schema.memories.agentId, path: schema.memories.path })
        .from(schema.memories)
        .where(and(eq(schema.memories.workspaceId, workspaceId), eq(schema.memories.personId, joined.userId))))
        taken!.add(`${m.agentId} ${joined.userId} ${m.path}`);
    await this.#all("privateMemories", async (m) => {
      const { id, personId, agentId, name, description, type, body, writtenBy, acceptedAt, removedAt, updatedAt } = m;
      let { path } = m;
      for (let n = 2; taken?.has(`${agentId} ${personId} ${path}`); n++) path = m.path.replace(/(\.[a-z]+)?$/, `-${n}$1`);
      taken?.add(`${agentId} ${personId} ${path}`);
      if (path !== m.path) repair(say("import.repair.memory", { path }));
      await this.#add(schema.memories, {
        ...{ id, workspaceId, ownerId: await this.#owner("privateMemories", m), scope: "person", personId, agentId, path, name, description, type, body },
        ...{ author: agentWrote(writtenBy), acceptedAt, removedAt, updatedAt, revision: 1 },
      });
    });
    await this.#all("revisions", ({ author, ...r }) =>
      this.#add(schema.memoryRevisions, {
        ...r,
        author: author.type === "user" ? author : { type: author.type, agentId: author.agentId, runId: author.jobId, configure: author.configure },
      }),
    );
    // The latest is the entry: which revision it is, and the Job that wrote it.
    const { memories, memoryRevisions } = schema;
    const written = and(eq(memories.workspaceId, workspaceId), joined && eq(memories.personId, joined.userId));
    await tx.execute(sql`update ${memories} set revision = r.revision, author = r.author
      from (select distinct on (memory_id) memory_id, revision, author from ${memoryRevisions}
        where memory_id in (select id from ${memories} where ${written}) order by memory_id, revision desc) r
      where r.memory_id = ${memories.id} and ${written}`);
    const owners = new Map<string, string | null>();
    // A Workspace one whose owner isn't here yet is whoever loads it until they accept, as a built page.
    await this.#all("ownPages", async (p) => {
      const { id, access, title, createdAt } = p;
      const ownerId = await this.#privateOwner("ownPages", p);
      owners.set(id, ownerId);
      return this.#add(schema.pages, { id, workspaceId, ownerId, title, access, createdAt });
    });
    await this.#all("widgets", (w) => {
      const { id, pageId, type, title, layout, createdAt } = w;
      return this.#add(schema.widgets, {
        ...{ id, ownerId: owners.get(pageId) ?? into.ownerId, pageId, type, title, layout, createdAt, config: values.widgetConfigOf(w) as never },
        ...{ workflowId: "workflowId" in w ? w.workflowId : null, triggerId: "triggerId" in w ? w.triggerId : null },
        tableId: "tableId" in w ? w.tableId : null,
      });
    });
    await this.#all("pins", ({ pageId, personId: userId, createdAt }) => this.#add(schema.pagePins, { pageId, userId, createdAt }, { again: true }));
  }

  /** What the install ties to its people. How they sign in and what their apps hold is with their accounts (`people.ts`). */
  async #install() {
    const { tx, into, ground, secrets, now, takesPushKeys, keepsApps } = this.#at;
    const { workspaceId, organizationId } = into;
    await this.#all("enrollments", async (e) => {
      const { id, runnerId, personId: userId, harness, identity, createdAt, limits } = e;
      // Never active from a file, which says whose runner and sign-in it is: its person enrolls it again, here.
      const waits = { enrolledAs: null, signInNeeded: true, connectAgain: true };
      await this.#add(schema.subscriptionEnrollments, { id, ...waits, workspaceId, runnerId, userId, harness, identity, createdAt });
      if (!limits) return;
      const windows = limits.windows.map(({ minutes, usedPercent, resetsAt, model, reportedAt }) => ({
        minutes,
        usedPercent,
        ...kept({ resetsAt, model, reportedAt }),
      }));
      const of = { enrollmentId: id, workspaceId, userId, limits: { windows, reached: limits.reached }, reportedAt: limits.reportedAt };
      await this.#add(schema.subscriptionLimits, of);
    });
    await this.#all("personalGrants", ({ stepId: stepRunId, personId: actorId, ...g }) =>
      this.#add(schema.personalGrants, { ...g, workspaceId, stepRunId, actorId }),
    );
    await this.#all("planCaps", ({ personId: userId, harness, caps, updatedAt }) =>
      this.#add(schema.subscriptionPlanCaps, { workspaceId, userId, harness, caps: values.capsOf(caps), updatedAt }, { again: true }),
    );
    const absent = (id: string) => ground.people.get(id)?.is === "absent";
    const apps = new Map<string, string>();
    await each(this.#at.model.clients, (c) => void apps.set(ground.map.of(c.id), c.identifier));
    // One that has to be made again is over here.
    await this.#all(
      "connections",
      ({ id, personId: userId, clientId, label, createdAt, endedAt, endReason }) => {
        const end = endedAt || keepsApps ? { endedAt, endReason } : { endedAt: now, endReason: "access-lost" as const };
        return this.#add(schema.connectorGrants, {
          id,
          userId,
          organizationId,
          workspaceId,
          clientId: apps.get(clientId) ?? clientId,
          label,
          createdAt,
          ...end,
        });
      },
      (c) => absent(c.personId),
    );
    if (takesPushKeys) {
      const browsers = new Map<string, string>();
      await this.#all(
        "pushSubscriptions",
        async ({ id, personId: ownerId, endpoint, keys, label, language, createdAt }) => {
          const row = { ownerId, keys: secrets.seal(JSON.stringify(keys), subscriptionKeysAad(endpoint)), label, language };
          const [there] = await tx
            .insert(schema.pushSubscriptions)
            .values({ id, endpoint, ...row, createdAt: sql`${createdAt}::timestamptz` })
            .onConflictDoUpdate({ target: schema.pushSubscriptions.endpoint, set: row })
            .returning({ id: schema.pushSubscriptions.id });
          browsers.set(id, there!.id);
        },
        (s) => absent(s.personId),
      );
      await this.#all(
        "pushDeliveries",
        ({ aboutId, subscriptionId: browser, sentAt }) => {
          const of = { subscriptionId: browsers.get(browser)!, sentAt };
          if (aboutId.startsWith("q_")) return this.#add(schema.pushDeliveries, { questionId: aboutId, ...of }, { again: true });
          if (aboutId.startsWith("run_")) return this.#add(schema.pushFailureDeliveries, { runId: aboutId, ...of }, { again: true });
          return this.#add(schema.notePushDeliveries, { noteId: aboutId, ...of }, { again: true });
        },
        (d) => ground.isHeld(d.aboutId) || !browsers.has(ground.map.of(d.subscriptionId)),
      );
    }
    // Someone who had an account here keeps what they chose, or never did; whoever loads it has asked for theirs.
    await this.#all(
      "notificationSettings",
      ({ personId: userId, ...s }) => this.#add(schema.notificationSettings, { ...kept(s), userId, updatedAt: s.updatedAt }, { again: true }),
      (s) => ground.people.get(s.personId)?.is === "here",
    );
    await this.#all("summaries", ({ personId: userId, on: summarizedOn, from: summarizedFrom, at: summarizedAt }) =>
      this.#add(schema.morningSummaries, { workspaceId, userId, summarizedOn, summarizedFrom, summarizedAt }, { again: true }),
    );
    await this.#all(
      "emailSends",
      ({ personId: userId, sentAt }) => this.#add(schema.emailSends, { userId, workspaceId, sentAt }, { again: true }),
      (s) => absent(s.personId),
    );
    await this.#all(
      "emailDeliveries",
      ({ aboutId, personId: userId, sentAt }) =>
        aboutId.startsWith("q_")
          ? this.#add(schema.emailDeliveries, { questionId: aboutId, userId, sentAt }, { again: true })
          : this.#add(schema.emailFailureDeliveries, { runId: aboutId, userId, sentAt }, { again: true }),
      (d) => absent(d.personId) || ground.isHeld(d.aboutId),
    );
  }

  /** The rows, then the files' own: each of those counts in the organization's total, whose row it then holds until the end. */
  async #data() {
    const { into, model, ground } = this.#at;
    const { workspaceId, ownerId } = into;
    await this.#all("rows", async ({ id, tableId, cells, createdAt, updatedAt, version, ...r }) =>
      this.#add(schema.rows, { id, tableId, ownerId: await this.#owner("rows", { id, ...r }), values: cells, createdAt, updatedAt, version }),
    );
    await each(model.files, async ({ bytes: _bytes, ...f }) => {
      if (ground.isPackaged(f)) return;
      const held = ground.holds("files", f as Read<"files">);
      const { name, mediaType: mime, size } = f;
      const id = ground.map.of(f.id);
      const jobId = held || !f.jobId || ground.isHeld(f.jobId) ? null : ground.map.of(f.jobId);
      if (!held && f.ownerId) await this.#by("files", id, "ownerId", ground.map.of(f.ownerId));
      // Whoever's it is, its bytes are kept by that too: both move at once (`join.ts`).
      await this.#rows.add(schema.attachments, {
        ...{ id, workspaceId, ownerId: fileOwner(ground, f, held !== undefined, ownerId), tableId: ground.tableOf(f.id) ?? null, jobId },
        ...{ name, mime, size, image: mime !== "application/octet-stream" },
      });
      // Its row is what keeps it: nobody opens it, as it is of an uploader no account is.
      if (held) await this.#holder.keep("files", ground.map.record("files", { ...f }), held, (id) => ground.map.of(id));
    });
  }
}

/** Who wrote a memory entry as it is. The Job that did is its last revision's to say. */
const agentWrote = (by: { agentId: string | null; configure: boolean } | null) =>
  by ? { type: "agent" as const, agentId: by.agentId ?? GONE, runId: GONE, configure: by.configure } : { type: "user" as const };
