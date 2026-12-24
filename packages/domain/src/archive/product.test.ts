import { call } from "@orpc/server";
import { asc, eq, isNull } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { detectImage, sweepAttachments } from "../data/files.ts";
import * as db from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { buildPage } from "../pages/build.ts";
import { pinnedFiles } from "../plugins/runner-servers.ts";
import { hasPlaceholder } from "../plugins/components.ts";
import { fixtureRepo, installReviewed, updatePlugin } from "../plugins/test-support.ts";
import { agentsWithTables } from "../platform/rights.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { headerAad, originOf, splitSecretUrl, urlAad } from "../tools/store.ts";
import { JOB, type TriggerConfig } from "../triggers/model.ts";
import { memoryArchive } from "./entries.ts";
import { type ArchiveModel, ID, type Kind, KINDS, SETUP_KINDS, type SetupKind } from "./format.ts";
import { inCode } from "./ids.ts";
import { readArchive } from "./read.ts";
import type { SetupModel, SetupRecord } from "./setup.ts";
import { all, each } from "./test-support.ts";
import { writeArchive } from "./write.ts";

// What the product can store, the writer writes or repairs, and never refuses. Each test makes a workspace through the
// product's own procedures, drives it into a state people reach, and reads its archive back.

type Context = Awaited<ReturnType<typeof ownerContext>>;

/**
 * The workspace as an export gives it to the writer: every row where `TABLES` puts it, each id as the archive's. What a
 * record names that is gone is null, or left out of its list; cells are given as they are stored.
 */
async function modelOf(context: Context) {
  const { db: at, secrets } = context;
  const numbered = {} as Record<Kind, Map<string, string>>;
  for (const kind of KINDS) numbered[kind] = new Map();
  /** Gives each its id in the archive, by its id in the database. */
  const number = <R extends { id: string }>(kind: Kind, rows: R[]) => {
    const prefix = /^\^([a-z]+)/.exec(ID[kind].source)![1]!;
    for (const { id } of rows) numbered[kind].set(id, `${prefix}${numbered[kind].size + 1}`);
    return rows;
  };
  const its = (kind: Kind, id: string) => numbered[kind].get(id)!;
  const to = (kind: Kind, id: string | null | undefined) => (id ? (numbered[kind].get(id) ?? null) : null);
  const those = (kind: Kind, ids: Iterable<string>) => [...ids].flatMap((id) => numbered[kind].get(id) ?? []);
  const iso = (time: Date | null) => time && time.toISOString();

  const people = number("people", await at.select().from(db.user));
  const members = await at.select().from(db.workspaceMembers);
  const tables = number("tables", await at.select().from(db.tables).orderBy(asc(db.tables.createdAt), asc(db.tables.id)));
  const fields = number("fields", await at.select().from(db.fields).orderBy(asc(db.fields.tableId), asc(db.fields.position)));
  const rows = number("rows", await at.select().from(db.rows).orderBy(asc(db.rows.createdAt), asc(db.rows.id)));
  const attachments = number("files", await at.select().from(db.attachments));
  const runners = number("runners", await at.select().from(db.runners));
  const harnesses = number("harnesses", await at.select().from(db.harnesses));
  const marketplaces = number("marketplaces", await at.select().from(db.marketplaces));
  const plugins = number("plugins", await at.select().from(db.plugins));
  const tools = number("tools", await at.select().from(db.tools));
  const packages = number("skills", await at.select().from(db.skillPackages));
  const agents = number("agents", await agentsWithTables(at));
  const triggers = number("triggers", await at.select().from(db.triggers));
  const items = number("items", await at.select().from(db.pollItems));
  const fires = await at.select().from(db.eventFires).where(eq(db.eventFires.status, "deferred"));
  const waiting = (event: typeof db.events.$inferSelect) =>
    event.tableId !== JOB && (!event.processedAt || fires.some((f) => f.eventId === event.id)) && numbered.tables.has(event.tableId);
  const changes = number("changes", (await at.select().from(db.events).orderBy(asc(db.events.createdAt))).filter(waiting));
  const workflows = number("workflows", await at.select().from(db.workflows).where(isNull(db.workflows.archivedAt)).orderBy(asc(db.workflows.createdAt)));
  const versions = await at.select().from(db.workflowVersions);
  const schedules = await at.select().from(db.schedules);
  const pages = number("pages", await at.select().from(db.pages).where(isNull(db.pages.ownerId)));
  const approvals = await at.select().from(db.pageVersions).orderBy(asc(db.pageVersions.version));
  const budgets = number("budgets", await at.select().from(db.spendingLimits).where(isNull(db.spendingLimits.endsAt)));
  const runs = await at.select({ id: db.runs.id, agentId: db.runs.agentId }).from(db.runs);

  const made: ArchiveModel["files"] = [];
  const file = (name: string, content: Uint8Array) => {
    const id = `a${numbered.files.size + made.length + 1}`;
    made.push({ id, ownerId: null, name, mediaType: "application/octet-stream", size: content.length, bytes: each([content]) });
    return id;
  };
  const packaged = (files: { path: string; content: Uint8Array }[]) =>
    files.map(({ path, content }) => ({ path, fileId: file(path.split("/").at(-1)!, content) }));
  const cells = (values: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(values).map(([id, cell]) => {
        const field = fields.find((f) => f.id === id);
        const named = (kind: Kind, value: unknown) => numbered[kind].get(String(value)) ?? value;
        const value =
          field?.type === "reference" ? named("rows", cell) : field?.type === "attachment" && Array.isArray(cell) ? cell.map((f) => named("files", f)) : cell;
        return [to("fields", id) ?? id, value];
      }),
    ) as ArchiveModel["rows"] extends AsyncIterable<{ cells: infer C }> ? C : never;
  const configOf = (config: TriggerConfig): SetupRecord<"triggers">["config"] => {
    if (config.kind === "poll") return { ...config, toolId: to("tools", config.toolId), continuation: config.continuation ?? null };
    if (config.kind !== "primitive") return config;
    if (config.tableId === JOB) return { kind: "job", operations: config.operations as never };
    const watched = config.fields?.map((id) => to("fields", id) ?? `f${numbered.fields.size + 1}`) ?? null;
    return { kind: "primitive", tableId: to("tables", config.tableId), operations: config.operations as never, fieldIds: watched };
  };
  /** What an element of a plugin keeps of it, its values as `read` gives them. */
  const kept = (
    row: { pluginId: string | null; pluginComponent: string | null; upstream: Record<string, unknown> | null; overridden: string[] },
    read: Record<string, (value: never) => unknown> = {},
  ) =>
    row.pluginId === null
      ? null
      : ({
          pluginId: its("plugins", row.pluginId),
          component: row.pluginComponent,
          upstream: row.upstream && Object.fromEntries(Object.entries(row.upstream).map(([key, value]) => [key, read[key]?.(value as never) ?? value])),
          overridden: row.overridden,
        } as never);
  const scope = (tables: "all" | string[]) => (tables === "all" ? tables : those("tables", tables));

  /** Where the approved native files are read again; the files themselves once a Job's update moved the plugin from there. */
  const nativeOf = async (p: (typeof plugins)[number], sha: string) =>
    sha === p.sha ? { url: p.url, root: p.nativeRoot, files: [] } : { url: null, root: null, files: packaged(await pinnedFiles(at, p.id)) };

  const setup: Omit<SetupModel, "items" | "changes" | "secrets"> = {
    people: people.map((p) => ({
      ...{ id: its("people", p.id), name: p.name, email: p.email, description: p.description },
      role: members.find((m) => m.userId === p.id)?.role ?? "manager",
    })),
    invitations: [],
    runners: runners.map((r) => ({ id: its("runners", r.id), name: r.name })),
    harnesses: harnesses.map(
      (h) =>
        ({
          ...{ ...h, id: its("harnesses", h.id), ownerId: to("people", h.ownerId), runnerId: to("runners", h.runnerId) },
          ...{ baseUrl: h.baseUrl && withoutCredentials(h.baseUrl), systemPrompt: h.systemPrompt ?? "", addressChangedAt: iso(h.addressChangedAt) },
        }) as never,
    ),
    marketplaces: marketplaces.map((m) => ({ ...m, id: its("marketplaces", m.id), ownerId: to("people", m.ownerId) })),
    plugins: await Promise.all(
      plugins.map(async (p) => {
        const list = (kind: "table" | "field" | "agent" | "trigger" | "tool") =>
          those(`${kind}s`, p.created[kind] ?? []).map((id) => ({ [`${kind}Id`]: id, from: null }) as never);
        const common = {
          ...{ id: its("plugins", p.id), ownerId: to("people", p.ownerId), name: p.name, description: p.description },
          created: { tables: list("table"), fields: list("field"), agents: list("agent"), triggers: list("trigger"), tools: list("tool") },
          tables: tables
            .filter((t) => t.pluginId === p.id)
            .map((t) => ({
              ...{ tableId: its("tables", t.id), component: t.pluginComponent, definition: t.definition },
              fields: fields.filter((f) => f.tableId === t.id && f.pluginField).map((f) => ({ fieldId: its("fields", f.id), name: f.pluginField! })),
            })),
        };
        if (p.source === "generated") return { ...common, source: "generated" as const, drafts: p.definitions.agents };
        const entry = marketplaces.find((m) => m.id === p.marketplaceId)!.entries.find((e) => e.name === p.entryName);
        const { skills, manifest } = entry ?? {};
        return {
          ...{ ...common, source: "git" as const, marketplaceId: its("marketplaces", p.marketplaceId!), entryName: p.entryName!, url: p.url!, sha: p.sha! },
          ...{ community: p.community, root: p.nativeRoot },
          entry: skills || manifest ? { ...(skills ? { skills } : {}), ...(manifest ? { manifest: JSON.stringify(manifest) } : {}) } : null,
          native: p.nativeSha && p.nativeDigest ? { sha: p.nativeSha, digest: p.nativeDigest, ...(await nativeOf(p, p.nativeSha)) } : null,
        };
      }),
    ),
    tools: tools.map(
      (t) =>
        ({
          ...{ ...t, id: its("tools", t.id), ownerId: to("people", t.ownerId), runnerId: to("runners", t.runnerId), catalog: t.catalogId },
          ...{ refreshedAt: iso(t.refreshedAt), signedInAt: iso(t.signedInAt), plugin: kept(t) },
        }) as never,
    ),
    skills: await Promise.all(
      packages.map(async (s) => ({
        ...{ ...s, id: its("skills", s.id), ownerId: to("people", s.ownerId), pluginId: to("plugins", s.pluginId) },
        requiredToolIds: those(
          "tools",
          (await at.select().from(db.skillPackageTools).where(eq(db.skillPackageTools.packageId, s.id))).map((r) => r.toolId),
        ),
        files: s.builtIn ? [] : packaged(await at.select().from(db.skillFiles).where(eq(db.skillFiles.packageId, s.id))),
        upstream: packaged(await at.select().from(db.skillFileUpstream).where(eq(db.skillFileUpstream.packageId, s.id))),
      })),
    ),
    agents: await Promise.all(
      agents.map(async (a) => {
        const of = eq(db.agentSkills.agentId, a.id);
        return {
          ...{ ...a, id: its("agents", a.id), ownerId: to("people", a.ownerId), harnessId: its("harnesses", a.harnessId), dataTables: scope(a.dataTables) },
          skillPackageIds: those(
            "skills",
            (await at.select().from(db.agentSkills).where(of)).map((r) => r.packageId),
          ),
          toolIds: those(
            "tools",
            (await at.select().from(db.agentTools).where(eq(db.agentTools.agentId, a.id))).map((r) => r.toolId),
          ),
          consults: those(
            "agents",
            (await at.select().from(db.agentConsults).where(eq(db.agentConsults.agentId, a.id))).map((r) => r.consultedId),
          ),
          escalations: [],
          nativePluginIds: those(
            "plugins",
            (await at.select().from(db.agentNativePlugins).where(eq(db.agentNativePlugins.agentId, a.id))).map((r) => r.pluginId),
          ),
          modelRule: null,
          plugin: kept(a, {
            dataTables: scope,
            skillPackageIds: (ids: string[]) => those("skills", ids),
            toolIds: (ids: string[]) => those("tools", ids),
            consults: (list: { agentId: string }[]) =>
              those(
                "agents",
                list.map((c) => c.agentId),
              ),
          }),
        };
      }),
    ),
    triggers: triggers.map((t) => ({
      ...{ ...t, id: its("triggers", t.id), ownerId: to("people", t.ownerId), agentId: its("agents", t.agentId), changedById: to("people", t.changedBy) },
      ...{ config: configOf(t.config), plugin: kept(t, { config: configOf }) },
      ...{ nextFireAt: iso(t.nextFireAt), lastCheckedAt: iso(t.lastCheckedAt), webhookUrlAt: iso(t.webhookUrlAt), pollCursor: null },
      ...{ createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() },
    })),
    workflows: workflows.map((w) => {
      const { def, ownerId } = versions.find((v) => v.workflowId === w.id && v.version === w.currentVersion)!;
      const schedule = schedules.find((s) => s.workflowId === w.id);
      const gone = `f${numbered.fields.size + 1}`;
      // The ids of its steps, each where a step of its type has one.
      const step = (s: (typeof def)["steps"][number]) => ({
        ...s,
        ...("agentId" in s ? { agentId: to("agents", s.agentId) } : {}),
        ...("toolId" in s ? { toolId: to("tools", s.toolId) } : {}),
        ...("tableId" in s ? { tableId: to("tables", s.tableId) } : {}),
        ...(s.type === "data" && "inputs" in s ? { inputs: s.inputs.map((i) => ({ ...i, fieldId: to("fields", i.fieldId) ?? gone })) } : {}),
        ...("filters" in s ? { filters: s.filters.map((f) => ({ ...f, fieldId: to("fields", f.fieldId) ?? gone })) } : {}),
      });
      return {
        ...{ id: its("workflows", w.id), ownerId: to("people", w.ownerId), name: w.name, version: w.currentVersion, savedById: to("people", ownerId) },
        def: { ...def, steps: def.steps.map(step) } as never,
        schedule: schedule
          ? {
              ...{ ownerId: to("people", schedule.ownerId), enabled: schedule.enabled, workspaceKey: schedule.workspaceKey },
              ...{ nextFireAt: schedule.nextFireAt.toISOString(), lastCheckedAt: schedule.lastCheckedAt.toISOString() },
            }
          : null,
      };
    }),
    pages: pages.map((p) => ({
      ...{ id: its("pages", p.id), title: p.title, createdAt: p.createdAt.toISOString() },
      approvals: approvals
        .filter((v) => v.pageId === p.id)
        .map((v) => ({
          version: v.version,
          code: v.code.replaceAll(/\b(?:tbl|fld|row)_\w+/g, (id) => {
            const named = to("tables", id) ?? to("fields", id) ?? to("rows", id);
            return named ? inCode(named) : id;
          }),
          powers: Object.fromEntries(Object.entries(v.powers).map(([power, on]) => [power, Array.isArray(on) ? those("tables", on) : on])),
          ...{ agentId: to("agents", v.agentId), approvedById: to("people", v.approvedBy), approvedAt: v.createdAt.toISOString() },
        })),
    })),
    memories: [],
    settings: [],
    budgets: budgets.map((b) => ({
      ...{ id: its("budgets", b.id), kind: b.kind, period: b.period, cents: b.amountCents, setById: to("people", b.setBy) },
      ...{ agentId: to("agents", b.agentId), triggerId: to("triggers", b.triggerId) },
    })),
    prices: [],
    decisions: [],
  };
  let secret = 0;
  const secretsOf: SetupModel["secrets"] = [
    ...harnesses.flatMap((h) =>
      h.baseUrl && h.baseUrl !== withoutCredentials(h.baseUrl)
        ? [{ id: `s${++secret}`, harnessId: its("harnesses", h.id), field: "baseUrl" as const, value: h.baseUrl }]
        : [],
    ),
    ...tools.flatMap((t) => {
      const url = t.urlSealed
        ? (JSON.parse(secrets.open(t.urlSealed, urlAad(t.id))) as { url: string; secrets: string[] })
        : t.url && splitSecretUrl(t.url).secretUrl;
      return [
        ...(url ? [{ id: `s${++secret}`, toolId: its("tools", t.id), field: "url" as const, value: url }] : []),
        ...Object.entries(t.headersSealed).map(([name, sealed]) => ({
          ...{ id: `s${++secret}`, toolId: its("tools", t.id), field: "header" as const, name, origin: originOf(t.url!) },
          value: secrets.open(sealed, headerAad(t.id, name, t.url!)),
        })),
      ];
    }),
  ];
  const files = await Promise.all(
    attachments.map(async (a) => {
      const bytes = (await context.files.read(a.ownerId, a.id))!;
      const mediaType = detectImage(bytes) ?? ("application/octet-stream" as const);
      return { id: its("files", a.id), ownerId: to("people", a.ownerId), name: a.name, mediaType, size: a.size, bytes: each([bytes]) };
    }),
  );
  const model: ArchiveModel & SetupModel = {
    ...{ ...setup, secrets: secretsOf, workspace: "Acme" },
    tables: tables.map((t) => ({ ...t, id: its("tables", t.id), ownerId: to("people", t.ownerId), parentFieldId: to("fields", t.parentFieldId) })),
    fields: fields.map((f) => ({
      ...{ ...f, id: its("fields", f.id), ownerId: to("people", f.ownerId) },
      ...{ tableId: its("tables", f.tableId), referencesTableId: to("tables", f.referencesTableId) },
    })),
    rows: each(
      rows.map((r) => ({
        ...{ id: its("rows", r.id), tableId: its("tables", r.tableId), ownerId: to("people", r.ownerId), cells: cells(r.values) },
        ...{ createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() },
      })),
    ),
    files: [...files, ...made],
    items: each(
      items.map((i) => ({
        ...{ ...i, id: its("items", i.id), triggerId: its("triggers", i.triggerId), key: i.itemId },
        ...{ firstSeen: i.firstSeen.toISOString(), startedAt: iso(i.startedAt), contentRemovedAt: iso(i.contentRemovedAt) },
      })),
    ),
    changes: each(
      changes.map((c) => ({
        ...{ id: its("changes", c.id), ownerId: to("people", c.ownerId), tableId: its("tables", c.tableId), rowId: to("rows", c.rowId) },
        operation: c.operation as never,
        changedFieldIds: c.changedFieldIds.map((id) => to("fields", id) ?? `f${numbered.fields.size + 1}`),
        ...{ before: cells(c.before), after: cells(c.after) },
        personId: c.actor.type === "user" ? to("people", c.actor.userId) : null,
        agentId: c.actor.type === "user" ? null : to("agents", runs.find((r) => r.id === (c.actor as { runId: string }).runId)?.agentId),
        createdAt: c.createdAt.toISOString(),
        matched: c.processedAt !== null,
        waitingTriggerIds: those(
          "triggers",
          fires.filter((f) => f.eventId === c.id).map((f) => f.triggerId),
        ),
      })),
    ),
  };
  return { model, its };
}

/** The workspace once exported and read back, and the archive's id of a thing of it. */
async function exported(context: Context) {
  const { model, its } = await modelOf(context);
  const archive = memoryArchive();
  await writeArchive(archive, model, "dispand 0.1.0");
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const bytes = async (fileId: string) => Buffer.concat(await all(read.model.files.find((f) => f.id === fileId)!.bytes));
  const setup = Object.fromEntries(await Promise.all(SETUP_KINDS.map(async (kind) => [kind, await all(read.model[kind] as AsyncIterable<unknown>)] as const)));
  return { ...read.model, ...(setup as { [K in SetupKind]: SetupRecord<K>[] }), bytes, rows: await all(read.model.rows), its };
}

/** A workspace with an agent on a CLI, whose $0 a day budget holds what its triggers would start. */
async function workspace() {
  const context = { ...(await ownerContext()), gitFileUrls: true };
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 0 } }, { context });
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  return { context, agent, scheduler };
}

test("a field edited, a row deleted and a file swept while changes of rows still wait for a trigger", async () => {
  const { context, agent, scheduler } = await workspace();
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const field = (name: string, type: "text" | "single-select" | "attachment" | "reference" | "number", more: object = {}) =>
    call(router.fields.create, { tableId: table.id, name, type, ...more } as never, { context });
  const stage = await field("Stage", "single-select", {
    choices: [
      { id: "won", label: "Won" },
      { id: "lost", label: "Lost" },
    ],
  });
  const [amount, note, size, logo, gone, parent] = [
    await field("Amount", "text"),
    await field("Note", "text"),
    await field("Size", "number"),
    await field("Logo", "attachment"),
    await field("Gone", "text"),
    await field("Parent", "reference", { referencesTableId: table.id }),
  ];
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const watch = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "On change",
      instructions: "Look at the change.",
      config: { kind: "primitive", tableId: table.id, operations: ["created", "updated"], fields: [stage.id, gone.id] },
    },
    { context },
  );
  const def = {
    trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Start" } },
    steps: [
      {
        ...{ id: "add", key: "add", name: "Add", type: "data" as const, action: "create-row" as const, tableId: table.id },
        inputs: [{ fieldId: gone.id, source: { type: "value" as const, value: "x" } }],
      },
      {
        ...{ id: "find", key: "find", name: "Find", type: "data" as const, action: "find-rows" as const, tableId: table.id, limit: 5 },
        filters: [{ fieldId: gone.id, op: "is" as const, value: { type: "value" as const, value: "x" } }],
      },
    ],
    edges: [
      { from: "start", to: "add" },
      { from: "add", to: "find" },
    ],
  };
  const { id: workflowId } = await call(router.workflows.create, { name: "Add a deal" }, { context });
  await call(router.workflows.update, { id: workflowId, name: "Add a deal", def }, { context });
  // As an approved proposal makes it (`pages_build`), its code naming a field, and holding what looks like the archive's own mark.
  await context.db.transaction((tx) =>
    buildPage(tx, {
      ...{ workspaceId: context.workspaceId, title: "Deals", agentId: agent.id, approvedBy: context.ownerId, powers: { read: [table.id] } },
      code: `<script>show("${table.id}", "${stage.id}", "${gone.id}", "{{dispand:f999}} {{dispand:r999}}")</script>`,
    }),
  );
  const file = await call(router.files.upload, { tableId: table.id, file: new File(["logo"], "logo.txt") }, { context });
  const values = { [stage.id]: "won", [amount.id]: "12,5", [note.id]: "plain words", [size.id]: 3, [logo.id]: [file.id], [gone.id]: "x" };
  const top = await call(router.rows.create, { tableId: table.id, values: { [note.id]: "top" } }, { context });
  const deal = await call(router.rows.create, { tableId: table.id, values: { ...values, [parent.id]: top.id } }, { context });
  await scheduler.claim();
  // Another, no trigger was matched with yet.
  const late = await call(router.rows.create, { tableId: table.id, values: { ...values, [parent.id]: top.id } }, { context });

  // Each an ordinary edit, which converts the rows and leaves the changes.
  await call(router.fields.update, { id: stage.id, choices: [{ id: "lost", label: "Lost" }] }, { context });
  await call(router.fields.retype, { id: amount.id, type: "number", dryRun: false }, { context });
  await call(router.fields.retype, { id: note.id, type: "number", dryRun: false }, { context });
  await call(router.fields.retype, { id: size.id, type: "text", dryRun: false }, { context });
  await call(router.fields.delete, { id: gone.id }, { context });
  for (const row of [deal, late]) await call(router.rows.update, { id: row.id, values: { [logo.id]: null } }, { context });
  await call(router.rows.delete, { ids: [top.id] }, { context });
  await sweepAttachments(context.db, context.files, new Date(Date.now() + 48 * 3600_000));
  expect(await context.db.select().from(db.attachments)).toEqual([]);

  const { its, changes, rows, triggers, workflows, pages } = await exported(context);
  const of = (id: string) => its("fields", id);
  const converted = { [of(stage.id)]: null, [of(amount.id)]: 12.5, [of(note.id)]: null, [of(size.id)]: "3", [of(logo.id)]: null, [of(parent.id)]: null };
  // As the rows were converted.
  for (const row of [deal, late]) expect(rows.find((r) => r.id === its("rows", row.id))!.cells).toEqual(converted);
  const createdOf = (row: { id: string }) => changes.find((c) => c.rowId === its("rows", row.id) && c.operation === "created")!;
  for (const row of [deal, late]) {
    expect(createdOf(row).after).toEqual(converted);
    expect(createdOf(row).changedFieldIds.toSorted()).toEqual(Object.keys(converted).toSorted());
  }
  expect([createdOf(deal), createdOf(late)].map((c) => [c.matched, c.waitingTriggerIds])).toEqual([
    [true, [its("triggers", watch.id)]],
    [false, []],
  ]);
  expect(triggers.find((t) => t.id === its("triggers", watch.id))!.config).toMatchObject({ fieldIds: [of(stage.id)] });
  expect(workflows[0]!.def.steps).toMatchObject([{ inputs: [{ fieldId: null }] }, { filters: [{ fieldId: null }] }]);
  expect(pages[0]!.approvals[0]!.code).toBe(
    `<script>show("${inCode(its("tables", table.id))}", "${inCode(of(stage.id))}", "${gone.id}", "dispand:f999 dispand:r999")</script>`,
  );
});

/** A marketplace of one plugin in a repository of its own, whose entry says what `entry` does. */
async function market(context: Context, files: Record<string, string>, entry: object = {}) {
  const plugin = fixtureRepo(files);
  const listing = (more: object) => ({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "firms", plugins: [{ name: "crm", source: { source: "url", url: plugin.url }, ...more }] }),
  });
  const repo = fixtureRepo(listing(entry));
  onTestFinished(() => (plugin.remove(), repo.remove()));
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: repo.url }, { context });
  /** Changes the entry, and has the marketplace read again. */
  const relist = async (more: object) => (repo.commit(listing(more)), call(router.marketplaces.sync, { id: marketplaceId }, { context }));
  return { plugin, repo, relist, ref: { marketplaceId, entryName: "crm" } };
}
/** Nothing answers there: a tool's actions are then not listed, and it is kept. */
const NOWHERE = "http://127.0.0.1:9/mcp";

test("a plugin's addresses with a setting or a query, its entry's large manifest, and an address of many secrets", async () => {
  const { context } = await workspace();
  const TOKEN = "t0ken-value";
  const servers = (search: string) => ({
    ".mcp.json": JSON.stringify({ mcpServers: { crm: { type: "http", url: `${NOWHERE}?auth=Bearer%20\${TOKEN}` }, search: { type: "http", url: search } } }),
  });
  // Under what the product reads of a marketplace, and past a line of the archive.
  const manifest = { commands: { note: `é${"x".repeat(3 * 1024 * 1024)}` } };
  const { plugin, ref } = await market(context, { ...servers(NOWHERE), "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n" }, manifest);
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"], mcpServers: ["crm", "search"], settings: { crm: { TOKEN } } });
  plugin.commit(servers(`${NOWHERE}?design=compact`));
  await updatePlugin(context, pluginId);
  // Each secret of the address, as it is sent and decoded: one decodes to what no text may hold.
  const many = `${NOWHERE}?${Array.from({ length: 105 }, (_, i) => `key${i}=v${i}`).join("&")}&token=a%00b&k}key=v`;
  await call(router.tools.create, { name: "Many", url: many, transport: "streamable-http", headers: {} }, { context });

  const { tools, plugins, secrets } = await exported(context);
  const http = (name: string) => tools.find((t) => t.name === name) as Extract<SetupRecord<"tools">, { kind: "http" }>;
  const secretOf = (name: string) => secrets.find((s) => s.field === "url" && s.toolId === http(name).id)?.value as { url: string; secrets: string[] };
  expect(http("crm")).toMatchObject({ url: `${NOWHERE}?auth=\${auth}`, plugin: { upstream: { url: `${NOWHERE}?auth=\${auth}` } } });
  expect(secretOf("crm")).toEqual({ url: `${NOWHERE}?auth=Bearer%20${TOKEN}`, secrets: [TOKEN] });
  expect(http("search")).toMatchObject({ url: `${NOWHERE}?design=\${design}`, plugin: { upstream: { url: `${NOWHERE}?design=\${design}` } } });
  expect(secretOf("search").url).toBe(`${NOWHERE}?design=compact`);
  expect(secretOf("Many")).toMatchObject({ url: many });
  expect(secretOf("Many").secrets).toEqual(expect.arrayContaining(["v0", "v104", "a%00b"]));
  const git = plugins.find((p) => p.source === "git")!;
  expect(JSON.parse(git.entry!.manifest!)).toEqual(manifest);
});

/** Puts a tool's addresses back as an import does (`docs/architecture/workspace-archive.md`), and nothing else of it. */
async function restoreAddresses(context: Context, toolId: string, { tools, secrets, its }: Awaited<ReturnType<typeof exported>>) {
  const tool = tools.find((t) => t.id === its("tools", toolId)) as Extract<SetupRecord<"tools">, { kind: "http" }>;
  const secret = <F extends "url" | "pluginUrl">(field: F) =>
    secrets.find((s) => s.field === field && s.toolId === tool.id) as Extract<SetupRecord<"secrets">, { field: F }> | undefined;
  const [whole, own] = [secret("url")?.value, secret("pluginUrl")?.value];
  const upstream = { ...tool.plugin!.upstream, ...(own === undefined ? {} : { url: own }) };
  const same = own !== undefined && hasPlaceholder(own) && splitSecretUrl(own).url === tool.url;
  await context.db
    .update(db.tools)
    .set({ url: same ? own : tool.url, urlSealed: whole ? context.secrets.seal(JSON.stringify(whole), urlAad(toolId)) : null, upstream })
    .where(eq(db.tools.id, toolId));
}

test("a plugin's own address, once a manager points its tool elsewhere: a reset and the next update find it after an export as before", async () => {
  const { context } = await workspace();
  const TOKEN = "t0ken-value";
  const servers = (search: string) => ({
    ".mcp.json": JSON.stringify({ mcpServers: { crm: { type: "http", url: `${NOWHERE}?auth=Bearer%20\${TOKEN}` }, search: { type: "http", url: search } } }),
  });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId } = await installReviewed(context, { ...ref, mcpServers: ["crm", "search"], settings: { crm: { TOKEN } } });
  // Its query's name says it holds a secret, which it doesn't.
  plugin.commit(servers(`${NOWHERE}?design=compact`));
  await updatePlugin(context, pluginId);
  const toolOf = async (name: string) => (await context.db.select().from(db.tools)).find((t) => t.pluginComponent === name)!;
  const [crm, search] = [await toolOf("crm"), await toolOf("search")];
  const reset = () => call(router.plugins.resetOverride, { kind: "tool", id: search.id, field: "url" }, { context });
  /** The address the tool is at, and what its owner changed. */
  const addressOf = async (name: string) => {
    const { id, url, urlSealed, overridden } = await toolOf(name);
    return { url, whole: urlSealed && (JSON.parse(context.secrets.open(urlSealed, urlAad(id))) as object), overridden };
  };
  const own = () => call(router.tools.update, { id: search.id, url: `${NOWHERE}?own=1` }, { context });
  await own();
  await reset();
  const atPlugins = await addressOf("search");
  expect(atPlugins).toMatchObject({ url: `${NOWHERE}?design=\${design}`, whole: { url: `${NOWHERE}?design=compact` } });
  await own();
  const preview = async () => {
    const { conflicts, changes } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
    return { conflicts, changes };
  };
  const before = await preview();
  expect(before).toEqual({ conflicts: [], changes: [] });

  const archive = await exported(context);
  expect(archive.secrets.filter((s) => s.field === "pluginUrl").map((s) => s.value)).toEqual(
    expect.arrayContaining([`${NOWHERE}?auth=Bearer%20\${TOKEN}`, `${NOWHERE}?design=compact`]),
  );
  // With its template alone, the plugin's address was lost: the reset was refused, and the preview gave a conflict the plugin never made.
  const template = { ...search.upstream, url: `${NOWHERE}?design=\${design}` };
  await context.db.update(db.tools).set({ upstream: template }).where(eq(db.tools.id, search.id));
  await expect(reset()).rejects.toThrow();
  expect((await preview()).conflicts).toHaveLength(1);

  for (const { id } of [crm, search]) await restoreAddresses(context, id, archive);
  expect(await preview()).toEqual(before);
  // Its plugin's address still: another name is all its owner changed.
  await call(router.tools.update, { id: crm.id, name: "Clients" }, { context });
  expect((await toolOf("crm")).overridden).toEqual(["name"]);
  await reset();
  expect(await addressOf("search")).toEqual(atPlugins);
});

test("an address a plugin gives that no tool can have, kept by an update under its owner's own", async () => {
  const { context } = await workspace();
  const servers = (url: string) => ({ ".mcp.json": JSON.stringify({ mcpServers: { search: { type: "http", url } } }) });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId, toolIds } = await installReviewed(context, { ...ref, mcpServers: ["search"] });
  await call(router.tools.update, { id: toolIds[0]!, url: `${NOWHERE}?own=1` }, { context });
  const long = `${NOWHERE}?q=${"x".repeat(3000)}`;
  plugin.commit(servers(long));
  await updatePlugin(context, pluginId);
  expect((await context.db.select().from(db.tools))[0]!.upstream).toMatchObject({ url: long });
  const { tools } = await exported(context);
  expect(tools[0]!.plugin!.upstream).toEqual({ name: "search", transport: "streamable-http" });
});

test("an agent whose plugin's file is named with a space alone, and what was stored under a blank name before", async () => {
  const { context, agent } = await workspace();
  const { ref } = await market(context, { "agents/ .md": "Answer the phone.\n" });
  const { pluginId, agentIds } = await installReviewed(context, { ...ref, agents: [" "], harnessId: agent.harnessId });
  const [made] = await context.db.select().from(db.agents).where(eq(db.agents.id, agentIds[0]!));
  // Its component is still the file's, so that an update finds it.
  expect(made).toMatchObject({ name: "Agent", pluginComponent: " ", upstream: { name: "Agent" }, overridden: [] });
  expect((await call(router.plugins.updatePreview, { id: pluginId }, { context })).removals).toEqual([]);

  // As they were made before.
  await context.db
    .update(db.agents)
    .set({ name: " ", upstream: { ...made!.upstream, name: " " } })
    .where(eq(db.agents.id, made!.id));
  await context.db.update(db.plugins).set({ name: " ", entryName: " " });
  await context.db.update(db.marketplaces).set({ name: "\t" }).where(eq(db.marketplaces.id, ref.marketplaceId));
  const { agents, plugins, marketplaces, its } = await exported(context);
  expect(agents.find((a) => a.id === its("agents", made!.id))).toMatchObject({ name: "Agent", plugin: { component: " ", upstream: { name: "Agent" } } });
  expect(plugins).toMatchObject([{ name: "Plugin pl1", entryName: "Plugin pl1" }]);
  const market2 = its("marketplaces", ref.marketplaceId);
  expect(marketplaces.find((m) => m.id === market2)!.name).toBe(`Marketplace ${market2}`);
});

test("a marketplace that names itself or a plugin with spaces alone: none of it is listed", async () => {
  const { context } = await workspace();
  const listing = (name: string, plugins: string[]) => ({
    ".claude-plugin/marketplace.json": JSON.stringify({ name, plugins: plugins.map((plugin) => ({ name: plugin, source: "./" })) }),
  });
  const [blank, listed] = [fixtureRepo(listing(" ", ["crm"])), fixtureRepo(listing("firms", [" ", "crm"]))];
  onTestFinished(() => (blank.remove(), listed.remove()));
  await expect(call(router.marketplaces.add, { url: blank.url }, { context })).rejects.toThrow();
  expect((await call(router.marketplaces.add, { url: listed.url }, { context })).plugins).toBe(1);
});

test("a plugin's table and one of the workspace's own under the same name, and names told apart by the database alone", async () => {
  const { context } = await workspace();
  await call(router.tables.create, { name: "NOTES" }, { context });
  // As the plugin's setup makes one.
  const { ref } = await market(context, { "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n" });
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"] });
  const pluginElement = { pluginId, component: "Notes", definition: { name: "Notes", primitive: false, fields: [] } };
  await call(router.tables.create, { name: "Notes" }, { context: { ...context, pluginElement } as never });
  // PGlite lets both in, PostgreSQL only the first.
  await call(router.tables.create, { name: "\u24B6" }, { context });
  const second = await call(router.tables.create, { name: "\u24D0" }, { context }).then(
    () => ["\u24D0 (2)"],
    () => [],
  );
  expect(second).toHaveLength(onPostgres ? 0 : 1);
  const { tables, plugins } = await exported(context);
  expect(tables.map((t) => t.name)).toEqual(["NOTES", "Notes", "\u24B6", ...second]);
  expect(plugins[0]!.tables.map((t) => t.tableId)).toEqual([tables[1]!.id]);
});

test("a native plugin a manager approved, once a Job's update moved the plugin to another repository and folder", async () => {
  const { context, agent } = await workspace();
  const { plugin, relist, ref } = await market(context, {
    "skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n",
    "run.sh": "echo approved\n",
  });
  const { pluginId } = await installReviewed(context, { ...ref, skills: ["greet"] });
  await call(router.agents.setNativePlugins, { agentId: agent.id, pluginIds: [pluginId] }, { context });
  const gitOf = async () => {
    const { plugins, agents, its, bytes } = await exported(context);
    expect(agents.find((a) => a.id === its("agents", agent.id))!.nativePluginIds).toEqual([its("plugins", pluginId)]);
    const git = plugins[0] as Extract<SetupRecord<"plugins">, { source: "git" }>;
    const files = await Promise.all(git.native!.files.map(async ({ path, fileId }) => ({ path, content: await bytes(fileId) })));
    return { git, files };
  };
  const approved = (await gitOf()).git;
  // Read again where the plugin is.
  expect(approved.native).toMatchObject({ sha: approved.sha, url: approved.url, root: ".", files: [] });

  const moved = fixtureRepo({ "plugins/crm/skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets\n---\n", "plugins/crm/run.sh": "echo later\n" });
  onTestFinished(moved.remove);
  await relist({ source: { source: "git-subdir", url: moved.url, path: "plugins/crm" } });
  await updatePlugin({ ...context, job: await jobIdentity(context) }, pluginId);
  const { git, files } = await gitOf();
  expect(git).toMatchObject({ url: moved.url, root: "plugins/crm", sha: moved.sha });
  // The commit approved isn't there: its files, as the product keeps them, travel.
  expect(git.native).toMatchObject({ sha: plugin.sha, digest: approved.native!.digest, url: null, root: null });
  expect(contentDigest(files)).toBe(approved.native!.digest);
  expect(files.find((f) => f.path === "run.sh")!.content.toString()).toBe("echo approved\n");
});

test("deleted workflows, by hand and on a schedule, and a deleted trigger's budget, which stay in the database, are not in the setup", async () => {
  const { context, agent } = await workspace();
  const workflow = async (name: string, scheduled: boolean) => {
    const { id, def } = await call(router.workflows.create, { name }, { context });
    const field = { id: "at", key: "at", type: "schedule" as const, label: "Mondays", cron: "0 9 * * 1", timezone: "UTC" };
    if (scheduled) await call(router.workflows.update, { id, name, def: { ...def, trigger: { type: "schedule", field }, edges: [] } }, { context });
    return id;
  };
  const kept = [await workflow("By hand", false), await workflow("Weekly", true)];
  const gone = [await workflow("Old by hand", false), await workflow("Old weekly", true)];
  const trigger = (name: string) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Go.", config: { kind: "manual", placement: "button" } }, { context });
  const [live, old] = [await trigger("Live"), await trigger("Old")];
  for (const { id } of [live, old])
    await call(router.spending.setBudget, { scope: "trigger", triggerId: id, budget: { period: "month", cents: 500 } }, { context });
  for (const id of gone) await call(router.workflows.delete, { id }, { context });
  await call(router.triggers.delete, { id: old.id }, { context });
  // Both stay: the runs of the ones are history, and the other holds the trigger's Jobs until its month ends.
  expect(await context.db.select().from(db.workflows)).toHaveLength(4);
  expect(await context.db.select().from(db.spendingLimits)).toHaveLength(3);

  const { workflows, budgets, its } = await exported(context);
  expect(workflows.map((w) => [w.id, w.name, w.schedule !== null])).toEqual([
    [its("workflows", kept[0]!), "By hand", false],
    [its("workflows", kept[1]!), "Weekly", true],
  ]);
  expect(budgets.map((b) => b.triggerId ?? b.agentId).toSorted()).toEqual([its("agents", agent.id), its("triggers", live.id)].toSorted());
});

test("a schedule's times as the database gives them, and a page of as many characters as it may have, none of them Latin", async () => {
  const { context, agent } = await workspace();
  const config = { kind: "schedule" as const, cron: "0 9 * * 1", timezone: "Europe/Paris" };
  await call(router.triggers.create, { agentId: agent.id, name: "Mondays", instructions: "Go.", config }, { context });
  const code = "\u6F22".repeat(200_000);
  await context.db.transaction((tx) =>
    buildPage(tx, { workspaceId: context.workspaceId, title: "Full", agentId: agent.id, approvedBy: context.ownerId, powers: {}, code }),
  );
  const [stored] = await context.db.select().from(db.triggers);
  const { triggers, pages } = await exported(context);
  expect(triggers[0]).toMatchObject({ nextFireAt: stored!.nextFireAt!.toISOString(), createdAt: stored!.createdAt.toISOString() });
  expect(pages[0]!.approvals[0]!.code === code).toBe(true);
});

test("a model's address saved with a password in it", async () => {
  const { context } = await workspace();
  const { id } = await call(
    router.harnesses.create,
    { type: "cloud", name: "Gateway", kind: "openai-compatible", baseUrl: "https://models.example.com", model: "some-model", systemPrompt: "" },
    { context },
  );
  // As one was saved before an address carried none: it is still used, and shown without them.
  const saved = "https://ada:pass%20word@models.example.com";
  await context.db.update(db.harnesses).set({ baseUrl: saved }).where(eq(db.harnesses.id, id));
  const { harnesses, secrets, its } = await exported(context);
  const shown = (await call(router.harnesses.list, undefined, { context })).find((h) => h.id === id) as { baseUrl?: string };
  expect(harnesses.find((h) => h.id === its("harnesses", id))).toMatchObject({ baseUrl: shown.baseUrl });
  expect(secrets).toMatchObject([{ field: "baseUrl", harnessId: its("harnesses", id), value: saved }]);
});
