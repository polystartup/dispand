// @module-tag long-running
import { createHash, generateKeyPairSync } from "node:crypto";
import { call } from "@orpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { fakeModel, type Script } from "../cloud/test-model.ts";
import { createAuth } from "../auth.ts";
import { beginConnect, pressConnect } from "../connector/connect.ts";
import { storedToken } from "../connector/grants.ts";
import { connectorAuthHandler } from "../connector/oauth.ts";
import { REFRESH_PREFIX } from "../connector/provider.ts";
import { MAX_CHOICES, MAX_FIELDS } from "../data/fields.ts";
import { sweepAttachments } from "../data/files.ts";
import * as db from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { writeMemory } from "../memory/store.ts";
import { vapidKeys } from "../push/keys.ts";
import { PushSender } from "../push/sender.ts";
import { shapeProblem } from "../plugins/definition-shape.ts";
import { buildPage } from "../pages/build.ts";
import { hasPlaceholder } from "../plugins/components.ts";
import { followPlugins } from "../plugins/follow.ts";
import { fakeSite, fixtureRepo, installReviewed, lawFirm, lawFirmMarket, skillMd, updatePlugin } from "../plugins/test-support.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { removeRunContent } from "../retention/runs.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { router } from "../rpc/router.ts";
import {
  approveAs,
  harnessIn,
  jobIdentity,
  ownerContext,
  pendingQuestion,
  personContext,
  runEnded,
  runnerWithClis,
  whenRun,
  setHeld,
} from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { confirmEnrollment } from "../runners/subscriptions.ts";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { splitSecretUrl, urlAad } from "../tools/store.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { receiveDelivery } from "../triggers/webhooks.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { withWorkspace } from "../exports/workspace.ts";
import { memoryRateLimits } from "../connector/limits.ts";
import { memoryArchive } from "./entries.ts";
import { HISTORY_KINDS, type HistoryKind, INSTALL_KINDS, type InstallKind, type Kind, recordsEntry, SETUP_KINDS, type SetupKind } from "./format.ts";
import type { HistoryRecord } from "./history.ts";
import { inCode } from "./ids.ts";
import type { InstallRecord } from "./install.ts";
import { COUNTS, engineWritten, PRODUCT } from "./product.ts";
import { readArchive } from "./read.ts";
import type { SetupRecord } from "./setup.ts";
import { all } from "./test-support.ts";
import { writeArchive } from "./write.ts";

// What the product can store, the writer writes or repairs, and never refuses. Each test makes a workspace through the
// product's own procedures, drives it into a state people reach, and reads its archive back.

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** The workspace once exported and read back, and the archive's id of a thing of it. */
async function exported(context: Context) {
  const archive = memoryArchive();
  // In the owner's scope, as the product exports.
  const { ownerId: userId, organizationId, workspaceId } = context;
  const { repairs, its } = await inScope({ userId, organizationId, workspaceId }, () =>
    withWorkspace({ ...context, address: context.auth.options.baseURL }, async (model, names) => ({
      ...(await writeArchive(archive, model, "dispand 0.1.0")),
      its: (kind: Kind, id: string) => names.find(kind, id)!,
    })),
  );
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const files = await all(read.model.files);
  const bytes = async (fileId: string) => Buffer.concat(await all(files.find((f) => f.id === fileId)!.bytes));
  const lists = async (kinds: readonly (SetupKind | HistoryKind | InstallKind)[]) =>
    Object.fromEntries(await Promise.all(kinds.map(async (kind) => [kind, await all(read.model[kind] as AsyncIterable<unknown>)] as const)));
  const setup = (await lists(SETUP_KINDS)) as { [K in SetupKind]: SetupRecord<K>[] };
  const history = (await lists(HISTORY_KINDS)) as { [K in HistoryKind]: HistoryRecord<K>[] };
  const install = (await lists(INSTALL_KINDS)) as { [K in InstallKind]: InstallRecord<K>[] };
  const [tables, rows] = [await all(read.model.tables), await all(read.model.rows)];
  return { ...read.model, ...setup, files, bytes, tables, rows, history, install, archive, its, repairs };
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

test("a webhook's delivery that came while the workspace was held goes with it as one its trigger still waits for, and its fields agents may filter on", async () => {
  const { context, agent } = await workspace();
  const config = { kind: "webhook" as const, filterFields: ["order"] };
  const hook = await call(router.triggers.create, { agentId: agent.id, name: "Hook", instructions: "Look.", config }, { context });
  const { path } = await call(router.triggers.replaceUrl, { id: hook.id }, { context });
  await setHeld(context, true);
  const [body, now] = ['{"order":7}', new Date("2026-05-04T03:02:01.000Z")];
  const signatures = { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null };
  const sent = {
    secret: path.slice("/hooks/".length),
    body,
    raw: Buffer.from(body),
    signatures,
    bytes: body.length,
    contentType: "application/json",
    key: "d1",
  };
  expect((await receiveDelivery(context.db, context.secrets, sent, now)).result).toBe("stored");
  const { history: _history, ...out } = await exported(context);
  expect(out.items).toMatchObject([
    {
      ...{ triggerId: out.its("triggers", hook.id), key: "key:d1", status: "deferred", jobId: null, firstSeen: now.toISOString() },
      content: JSON.stringify({ contentType: "application/json", event: null, body }),
    },
  ]);
  expect(out.triggers.find((t) => t.id === out.its("triggers", hook.id))!.config).toEqual({ kind: "webhook", filterFields: ["order"] });
});

test("a skill site's plugin goes with the files the site gave, whichever its owner changed, and one installed for none of its skills with none", async () => {
  onTestFinished(() => void vi.unstubAllGlobals());
  const { context } = await workspace();
  const site = "https://skills.example";
  const given = { "greet/SKILL.md": skillMd("greet"), "greet/references/tone.md": "Warm.", "part/SKILL.md": skillMd("part") };
  fakeSite({
    [`${site}/.well-known/skills/index.json`]: JSON.stringify({
      skills: [
        { name: "greet", files: ["SKILL.md", "references/tone.md"] },
        { name: "part", files: ["SKILL.md"] },
      ],
    }),
    ...Object.fromEntries(Object.entries(given).map(([path, text]) => [`${site}/.well-known/skills/${path}`, text])),
  });
  const market = await call(router.marketplaces.add, { url: site, kind: "well-known" }, { context });
  const entry = { marketplaceId: market.id, entryName: "skills.example" };
  await installReviewed(context, { ...entry, skills: ["greet", "part"] });
  await context.db
    .update(db.skillFiles)
    .set({ content: Buffer.from("Cold.") })
    .where(eq(db.skillFiles.path, "greet/references/tone.md"));
  const { plugins, skills, bytes } = await exported(context);
  const textsOf = async (files: { path: string; fileId: string }[]) =>
    Object.fromEntries(await Promise.all(files.map(async (f) => [f.path, (await bytes(f.fileId)).toString()] as const)));
  const [plugin] = plugins;
  if (plugin?.source !== "site") throw new Error("No plugin of a site");
  expect(await textsOf(plugin.files)).toEqual(given);
  expect(await textsOf(skills.find((s) => s.pluginId === plugin.id)!.files)).toEqual({ ...given, "greet/references/tone.md": "Cold." });

  await context.db.delete(db.skillPackages);
  await context.db.delete(db.plugins);
  await installReviewed(context, { ...entry, skills: [], nativeInstall: true });
  expect((await exported(context)).plugins).toMatchObject([{ source: "site", files: [] }]);
});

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
      config: {
        ...{ kind: "primitive", tableId: table.id, operations: ["created", "updated"], fields: [stage.id, gone.id] },
        conditions: [
          { fieldId: stage.id, op: "is", value: "won" },
          { fieldId: gone.id, op: "not-empty" },
        ],
      },
      doneWhen: { wroteIn: table.id, rowMeets: [{ fieldId: gone.id, op: "is", value: "x" }] },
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
  // As one was deleted before the product refused it while a trigger that is on watches it.
  const on = (enabled: boolean) => context.db.update(db.triggers).set({ enabled }).where(eq(db.triggers.id, watch.id));
  await on(false);
  await call(router.fields.delete, { id: gone.id }, { context });
  await on(true);
  for (const row of [deal, late]) await call(router.rows.update, { id: row.id, values: { [logo.id]: null } }, { context });
  await call(router.rows.delete, { ids: [top.id] }, { context });
  await sweepAttachments(context.db, context.files, new Date(Date.now() + 48 * 3600_000));
  expect(await context.db.select().from(db.attachments)).toEqual([]);

  const { its, changes, rows, triggers, workflows, pages, repairs } = await exported(context);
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
  expect(triggers.find((t) => t.id === its("triggers", watch.id))!.config).toMatchObject({
    fieldIds: [of(stage.id)],
    conditions: [
      { fieldId: of(stage.id), op: "is", value: "won" },
      { fieldId: null, op: "not-empty", value: null },
    ],
  });
  expect(triggers.find((t) => t.id === its("triggers", watch.id))!.doneWhen).toEqual({
    wroteIn: { tableId: its("tables", table.id) },
    rowMeets: [{ fieldId: null, op: "is", value: "x" }],
    passes: null,
  });
  expect(workflows[0]!.def.steps).toMatchObject([{ inputs: [{ fieldId: null }] }, { filters: [{ fieldId: null }] }]);
  expect(pages[0]!.approvals[0]!.code).toBe(
    `<script>show("${inCode(its("tables", table.id))}", "${inCode(of(stage.id))}", "${gone.id}", "dispand:f999 dispand:r999")</script>`,
  );
  // Each is said: of what, and where in it.
  const said = new Set(repairs.map((r) => `${r.kind} ${r.name}: ${r.at} ${r.change}`));
  for (const repair of [
    "changes Deals: changedFieldIds removed",
    `changes Deals: after.${of(stage.id)} removed`,
    `changes Deals: after.${of(amount.id)} changed`,
    `changes Deals: after.${of(logo.id)} removed`,
    "triggers On change: config.fieldIds removed",
    "workflows Add a deal: def.steps.0.inputs.0.fieldId removed",
    "pages Deals: approvals.0.code changed",
  ])
    expect([...said], repair).toContain(repair);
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
/** The owner's requests about their organization, which name it. */
const inOrganization = (context: Context) => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId }),
});
const CALLBACK = "https://app.example.com/callback";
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

  const { tools, plugins, secrets, texts, repairs } = await exported(context);
  // One secret decodes to what no text may hold, and says nothing of it.
  expect(repairs.map(({ kind, at, now }) => [kind, at, now])).toEqual([["secrets", "value.secrets", null]]);
  const http = (name: string) => tools.find((t) => t.name === name) as Extract<SetupRecord<"tools">, { kind: "http" }>;
  const secretOf = (name: string) => secrets.find((s) => s.field === "url" && s.toolId === http(name).id)?.value as { url: string; secrets: string[] };
  expect(http("crm")).toMatchObject({ url: `${NOWHERE}?auth=\${auth}`, plugin: { upstream: { url: `${NOWHERE}?auth=\${auth}` } } });
  expect(secretOf("crm")).toEqual({ url: `${NOWHERE}?auth=Bearer%20${TOKEN}`, secrets: [TOKEN] });
  expect(http("search")).toMatchObject({ url: `${NOWHERE}?design=\${design}`, plugin: { upstream: { url: `${NOWHERE}?design=\${design}` } } });
  expect(secretOf("search").url).toBe(`${NOWHERE}?design=compact`);
  expect(secretOf("Many")).toMatchObject({ url: many });
  expect(secretOf("Many").secrets).toEqual(expect.arrayContaining(["v0", "v104", "a%00b"]));
  const git = plugins.find((p) => p.source === "git")!;
  // It is too long for its plugin's record.
  expect(git.entry!.manifest).toEqual({ textId: "tx1" });
  for await (const { bytes } of texts) expect(JSON.parse(Buffer.concat(await all(bytes)).toString())).toEqual(manifest);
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
  const { tools, repairs } = await exported(context);
  // As the update keeps it: the tool can be set back to it no more than before.
  expect(tools[0]!.plugin!.upstream).toEqual({ name: "search", url: long, transport: "streamable-http" });
  expect(repairs).toEqual([]);
});

test("an address a plugin's update gives that isn't of the web, whose long template keeps its space", async () => {
  const { context } = await workspace();
  const servers = (url: string) => ({ ".mcp.json": JSON.stringify({ mcpServers: { search: { type: "http", url } } }) });
  const { plugin, ref } = await market(context, servers(NOWHERE));
  const { pluginId, toolIds } = await installReviewed(context, { ...ref, mcpServers: ["search"] });
  await call(router.tools.update, { id: toolIds[0]!, url: `${NOWHERE}?own=1` }, { context });
  // Each character is nine once encoded, but the space, which such an address keeps.
  const whole = `x:${"\u6F22".repeat(130_000)} y?key=1`;
  plugin.commit(servers(whole));
  await updatePlugin(context, pluginId);
  expect((await context.db.select().from(db.tools))[0]!.upstream).toMatchObject({ url: whole });
  const { tools, secrets, repairs } = await exported(context);
  expect(tools[0]!.plugin!.upstream!.url === `null${"%E6%BC%A2".repeat(130_000)} y?key=\${key}`).toBe(true);
  expect(secrets.find((s) => s.field === "pluginUrl")!.value === whole).toBe(true);
  expect(repairs).toEqual([]);
});

test("an agent whose plugin's file is named with a space alone, and what was stored under a blank name before", async () => {
  const { context, agent } = await workspace();
  const { ref } = await market(context, { "agents/ .md": "Answer the phone.\n" });
  const { pluginId, agentIds } = await installReviewed(context, { ...ref, agents: [" "], harnessId: agent.harnessId });
  const [made] = await context.db.select().from(db.agents).where(eq(db.agents.id, agentIds[0]!));
  // Its component is still the file's, so that an update finds it.
  expect(made).toMatchObject({ name: "Agent", pluginComponent: " " });
  expect((await call(router.plugins.updatePreview, { id: pluginId }, { context })).removals).toEqual([]);

  // As they were made before.
  await context.db.update(db.agents).set({ name: " " }).where(eq(db.agents.id, made!.id));
  await context.db.update(db.plugins).set({ name: " ", entryName: " " });
  await context.db.update(db.marketplaces).set({ name: "\t" }).where(eq(db.marketplaces.id, ref.marketplaceId));
  const { agents, plugins, marketplaces, its, repairs } = await exported(context);
  // They work so, and an export changes none.
  expect(agents.find((a) => a.id === its("agents", made!.id))).toMatchObject({ name: " ", plugin: { component: " " } });
  expect(plugins).toMatchObject([{ name: " ", entryName: " " }]);
  expect(marketplaces.find((m) => m.id === its("marketplaces", ref.marketplaceId))!.name).toBe("\t");
  expect(repairs).toEqual([]);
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
  const { tables, pluginTables, repairs } = await exported(context);
  expect(tables.map((t) => t.name)).toEqual(["NOTES", "Notes", "\u24B6", ...second]);
  expect(pluginTables.map((t) => t.tableId)).toEqual([tables[1]!.id]);
  expect(repairs.map((r) => [r.kind, r.name, r.at, r.now])).toEqual(second.map((now) => ["tables", "\u24D0", "name", now]));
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
  // To the microsecond, which the product's own dates haven't.
  const read = triggers.map((t) => ({ nextFireAt: new Date(t.nextFireAt!), createdAt: new Date(t.createdAt) }));
  expect(read).toEqual([{ nextFireAt: stored!.nextFireAt, createdAt: stored!.createdAt }]);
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
  expect(secrets.filter((s) => s.field === "baseUrl")).toMatchObject([{ field: "baseUrl", harnessId: its("harnesses", id), value: saved }]);
});

/** A workspace whose agent runs on a model of the test's own, which answers as `script` says, with a tool that asks before it sends. */
async function working(...script: Script[]) {
  const server = await startFakeMcp([{ name: "send", call: () => ({ content: [{ type: "text", text: "sent" }] }) }]);
  onTestFinished(() => server.close());
  const model = fakeModel(...script);
  const base = await ownerContext();
  const own = platformToolCaller(() => context);
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { client: model.client, tools: own, connector: base.tools, files: base.files });
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const cloud = {
    type: "cloud" as const,
    name: "API",
    kind: "openai-compatible" as const,
    baseUrl: "https://llm.example.com/v1",
    model: "m",
    systemPrompt: "",
  };
  const harness = await call(router.harnesses.create, cloud, { context });
  // Unpriced, a model counts at the dearest rates, and its Jobs would be held.
  await context.db
    .insert(db.modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", toolIds: [tool.id], bundles: ["data"] },
    { context },
  );
  const trigger = (name: string, config: TriggerConfig) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Work.", config }, { context });
  const chat = await trigger("Chat", { kind: "manual", placement: "chat" });
  /** The run's record, once `ok` holds for its row. */
  const once = (runId: string, ok: (run: typeof db.runs.$inferSelect) => boolean) =>
    whenRun(engine, runId, async () => {
      const [run] = await context.db.select().from(db.runs).where(eq(db.runs.id, runId));
      return run && ok(run) ? run : undefined;
    });
  /**
   * A chat, once its opening turn is over: a message sent before that joins it or takes a turn of its own, as it comes, and the script
   * then has a turn too many or too few.
   */
  const chatOf = async (person: Context, more: object = {}) => {
    const { runId } = await call(router.jobs.start, { triggerId: chat.id, ...more }, { context: person });
    await answered(runId, 1);
    return runId;
  };
  /** Waits until a chat's agent answered so many times. */
  const answered = (runId: string, times: number) =>
    whenRun(engine, runId, async () => {
      const said = await context.db.select().from(db.messages).where(eq(db.messages.runId, runId));
      return said.filter((m) => m.role === "assistant" && m.endedAt).length >= times || undefined;
    });
  return { context, engine, model, tool, harness, agent, trigger, chat, chatOf, answered, once };
}
const usage = { input: 1000, output: 100 };

/** A proposal of the Job's that made a table, deleted since. */
async function proposed(context: Context, job: JobIdentity) {
  const act = async (name: string, input: object) => {
    const result = await callPlatformTool(context as never, job, name, input);
    if (!result.ok) throw new Error(result.error);
    return result.output;
  };
  const items = [{ tool: "tables_create", input: { name: "Leads" } }];
  const { proposalId } = (await act("propose", { outcome: "Leads are kept", difference: "Nobody kept them", items })) as { proposalId: string };
  await approveAs(context.db, proposalId, job.ownerId);
  await act("proposal_apply", { proposalId });
  const [made] = await context.db.select().from(db.tables).where(eq(db.tables.name, "Leads"));
  await call(router.tables.delete, { id: made!.id }, { context });
}
/** A workflow's run that added a row, deleted since, then failed on a row of another table than its step's. */
async function failedStep(context: Context, engine: Engine, tableId: string) {
  const other = await call(router.tables.create, { name: "Other" }, { context });
  const foreign = await call(router.rows.create, { tableId: other.id }, { context });
  const data = (id: string, more: object) => ({ id, key: id, name: id, type: "data", tableId, inputs: [], ...more });
  const def = {
    trigger: { type: "manual", field: { id: "start", key: "start", type: "button", label: "Start" } },
    steps: [data("add", { action: "create-row" }), data("change", { action: "update-row", rowId: { type: "value", value: foreign.id } })],
    edges: [
      { from: "start", to: "add" },
      { from: "add", to: "change" },
    ],
  };
  const { id } = await call(router.workflows.create, { name: "Change" }, { context });
  await call(router.workflows.update, { id, name: "Change", def } as never, { context });
  const { runId } = await call(router.runs.start, { workflowId: id }, { context });
  await runEnded(engine, runId);
  const [added] = await context.db
    .select()
    .from(db.stepRuns)
    .where(and(eq(db.stepRuns.runId, runId), eq(db.stepRuns.nodeId, "add")));
  await call(router.rows.delete, { ids: [added!.outputs!.row_id!] }, { context });
}

test("a private conversation with a file, whose session waits for an approval: all it needs to carry on, and whose it is", async () => {
  const send = { toolCalls: [{ id: "call-1", name: "Mail_send", args: { to: "eve@example.com" } }], usage };
  let shown = "";
  const { context, engine, tool, harness, agent, chatOf } = await working(
    () => ({ text: "Hello.", usage }),
    () => ({ toolCalls: [{ id: "call-0", name: "rows_get", args: { id: shown } }], usage }),
    () => send,
  );
  const may = { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief.", toolIds: [tool.id], bundles: ["data" as const, "configure" as const] };
  await call(router.agents.update, { id: agent.id, ...may }, { context });
  const bob = { ...(await personContext(context, "bob", "member")), engine };
  const runId = await chatOf(bob);
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const photo = await call(router.files.hold, { file: new File([png], "photo.png") }, { context: bob });
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  shown = (await call(router.rows.create, { tableId: table.id }, { context })).id;
  await call(router.runs.sendChat, { runId, text: `Send ${table.id} to Eve`, attachmentIds: [photo.id] }, { context: bob });
  const asked = await pendingQuestion(engine, runId);
  await call(router.runs.sendChat, { runId, text: "And then?" }, { context: bob });
  // What Bob keeps with this agent, written twice.
  const scope = { scope: "person" as const, personId: "bob", agentId: agent.id };
  const entry = { path: "tone.md", name: "Tone", description: "How he likes it", type: "practice", body: "Short." };
  for (const body of ["Long.", "Short."])
    await writeMemory(context.db, {
      ...{ ownerId: "bob", workspaceId: context.workspaceId, where: scope, entry: { ...entry, body } },
      ...{ author: { type: "user" }, mode: "upsert" },
    });
  const [session] = await context.db.select().from(db.cloudSessions);
  expect(session).toMatchObject({ status: "waiting", pending: { callId: "call-1" } });
  await proposed(context, { runId, ownerId: "bob", workspaceId: context.workspaceId, agentId: agent.id });
  await failedStep(context, engine, table.id);

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  const { history, its, bytes, files, archive } = await exported(context);
  const of = its("jobs", runId);
  const job = history.jobs.find((j) => j.id === of)!;
  expect(job).toMatchObject({ ownerId: its("people", "bob"), conversationId: of, sharedAt: null, status: "waiting", agent: { current: true } });
  const steps = history.steps.filter((s) => s.jobId === of);
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ sessionId: history.sessions[0]!.id, runsOn: "cloud", harness: { kind: "openai-compatible" } });
  // The call it waits on, for the tool as it is; its transcript, whole and in order; its question.
  expect(history.sessions[0]).toMatchObject({
    status: "waiting",
    pending: { callId: "call-1", tool: { toolId: its("tools", tool.id), action: "send", current: true } },
  });
  expect(history.transcript.map((i) => i.role)).toEqual(session!.items.map((i) => i.role));
  const question = history.questions.find((q) => q.id === its("questions", asked.id))!;
  expect(question).toMatchObject({ jobId: of, status: "pending", sessionId: history.sessions[0]!.id, addresseeId: its("people", "bob") });
  expect(question.sessionQuestion).toBe(history.sessions[0]!.pending!.sessionQuestion);
  expect(question.remember).toMatchObject({ marked: true, subject: { toolId: its("tools", tool.id), current: true } });
  // His message, its file with it, and the table he named by the archive's id.
  const said = history.messages.find((m) => m.files.length > 0)!;
  expect(said).toMatchObject({ jobId: of, authorId: its("people", "bob"), text: `Send ${inCode(its("tables", table.id))} to Eve` });
  const sent = files.find((f) => f.id === said.files[0]!.fileId)!;
  expect(sent).toMatchObject({ name: "photo.png", mediaType: "image/png", jobId: of, ownerId: its("people", "bob") });
  expect(Uint8Array.from(await bytes(sent.id))).toEqual(png);
  expect(history.privateMemories).toMatchObject([{ personId: its("people", "bob"), agentId: its("agents", agent.id), body: "Short." }]);
  expect(history.revisions.map((r) => [r.memoryId, r.revision, r.body])).toEqual([
    [history.privateMemories[0]!.id, 1, "Long."],
    [history.privateMemories[0]!.id, 2, "Short."],
  ]);
  // The database's own ids and the Job's token are nowhere in it, but in the name of a folder.
  const [row] = await context.db.select().from(db.runs).where(eq(db.runs.id, runId));
  for (const [name, held] of archive.bytes) {
    const text = Buffer.from(held).toString();
    for (const secret of [row!.tokenSealed, row!.tokenHash].filter((s) => s !== null)) expect(text, name).not.toContain(secret);
    expect(text.replaceAll(/"runKey":"[^"]*"/g, ""), name).not.toContain(runId);
  }
  // Those that do travel are where `docs/architecture/workspace-archive.md` lists them, under "What it never holds".
  const places = new Set<string>();
  const look = (value: unknown, at: string): void => {
    if (typeof value === "string" && /\b[a-z]+_[0-9A-Z]{26}\b/.test(value)) places.add(at);
    if (typeof value === "object" && value !== null)
      for (const [key, held] of Object.entries(value)) look(held, Array.isArray(value) ? `${at}[]` : `${at}.${key}`);
  };
  for (const kind of [...SETUP_KINDS, ...HISTORY_KINDS])
    for (const line of Buffer.from(archive.bytes.get(recordsEntry(kind))!)
      .toString()
      .split("\n"))
      if (line) look(JSON.parse(line), kind);
  expect([...places].toSorted()).toEqual([
    ...["jobs.def.trigger.field.id", "jobs.error"],
    ...["messages.shown.callId", "messages.shown.turnId", "messages.toolCall.callId", "messages.toolCall.turnId"],
    ...["proposals.items[].created", "proposals.items[].nameField", "questions.sessionQuestion"],
    ...["sessions.lastEvent", "sessions.pending.sessionQuestion", "sessions.start.runKey", "sessions.turnId"],
    ...["steps.error", "steps.nodeId", "steps.outputs[].value", "steps.start.runKey", "steps.turnId"],
    ...["versions.def.trigger.field.id", "workflows.def.steps[].rowId.value"],
  ]);
});

test("marks a member types in a chat and a page's code holds, of a long text's id and one within another", async () => {
  const { context, engine, agent, chatOf, answered } = await working(...Array.from({ length: 2 }, () => () => ({ text: "Hello.", usage })));
  const typed = "{{dispand:tx1}} {{{{dispand:t999}}}} {{{{{dispand:t99}}9}}";
  const runId = await chatOf(context);
  await call(router.runs.sendChat, { runId, text: typed }, { context });
  await answered(runId, 2);
  await context.db.transaction((tx) =>
    buildPage(tx, { workspaceId: context.workspaceId, title: "Marks", agentId: agent.id, approvedBy: context.ownerId, powers: {}, code: typed }),
  );
  await engine.stop();
  const { history, pages, repairs } = await exported(context);
  const left = "dispand:tx1 dispand:t999 {dispand:t999";
  expect(history.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([left]);
  expect(pages[0]!.approvals[0]!.code).toBe(left);
  expect(repairs.map((r) => `${r.kind} ${r.at}`)).toEqual(expect.arrayContaining(["pages approvals.0.code", "messages text"]));
});

test("calls a model names with ids and tools of any length, answered and waiting for an approval", async () => {
  const [name, id, waits] = ["n".repeat(5_000), "i".repeat(1_100_000), "w".repeat(5_000)];
  const { context, engine, chat } = await working(
    () => ({ toolCalls: [{ id, name, args: {} }], usage }),
    () => ({ toolCalls: [{ id: waits, name: "Mail_send", args: {} }], usage }),
  );
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await call(router.runs.sendChat, { runId, text: "Send it" }, { context });
  await pendingQuestion(engine, runId);
  await engine.stop();
  const { history, archive, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  const [first, second] = history.transcript.filter((i) => i.role === "assistant");
  const answered = history.transcript.find((i) => i.role === "tool")!;
  expect([first!.toolCalls[0]!.name === name, answered.name === name, second!.toolCalls[0]!.callId === waits]).toEqual([true, true, true]);
  expect(history.sessions[0]!.pending!.callId === waits).toBe(true);
  // Past what a record keeps, it is a text of its own.
  for (const { callId } of [first!.toolCalls[0]!, answered])
    expect(Buffer.from(archive.bytes.get(`texts/${(callId as unknown as { textId: string }).textId}`)!).toString() === id).toBe(true);
});

test("a Job made when its agent had a bundle that is gone since", async () => {
  const { context, engine, chat } = await working(() => ({ text: "Hello.", usage }));
  const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
  await engine.stop();
  // As one made before migration 0099 is: it took the bundle from the agents, not from their Jobs.
  await context.db.update(db.runs).set({ snapshot: sql`jsonb_set(${db.runs.snapshot}, '{bundles}', '["inbox", "data"]')` });
  const { history, its, repairs } = await exported(context);
  expect(history.jobs.find((j) => j.id === its("jobs", runId))!.agent!.bundles).toEqual(["data"]);
  expect(repairs).toMatchObject([{ kind: "jobs", id: its("jobs", runId), at: "agent.bundles", change: "removed" }]);
});

test("a plugin's newer version Stem read, with the fix it drafted, and a person's limit on their plan their Job goes past", async () => {
  let edit: Record<string, string> = {};
  const { context, engine, agent, once } = await working(
    () => ({ toolCalls: [{ id: "n1", name: "notes_propose", args: { outcome: "Plain words", difference: "It writes plainly now.", edits: [edit] } }], usage }),
    () => ({ text: "Drafted.", usage }),
  );
  const { harnessId } = agent;
  const app = { ...context, gitFileUrls: true };
  const fx = lawFirmMarket();
  onTestFinished(() => fx.remove());
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: app });
  await call(router.agents.ensureAssistant, { harnessId }, { context: app });
  const entry = { marketplaceId: market.id, entryName: "law-firm" };
  const { reviewed } = await call(router.plugins.preview, entry, { context: app });
  const setup = { primitives: ["Clients", "Matters", "Research"], agents: [{ name: "Drafting", harnessId }] };
  const { pluginId } = await call(router.plugins.install, { ...entry, reviewed, setup }, { context: app });
  const [drafting] = await context.db.select().from(db.agents).where(eq(db.agents.pluginComponent, "Drafting"));
  await context.db.insert(db.agentConsults).values({ agentId: agent.id, consultedId: drafting!.id });
  await call(router.plugins.setReleaseNotes, { on: true }, { context: app });
  edit = { use: `agent:${agent.id}`, field: "instructions", value: "Be brief and plain.", answers: `agent:${drafting!.id}` };
  const file = "com.dispand/agents/drafting.md";
  const sha = fx.plugin.commit({ [file]: lawFirm()[file]!.replace(/\n---\n[\s\S]*$/, "\n---\nPlain words.\n"), "CHANGELOG.md": "# Changelog\n\nPlain words." });
  await inScope(SYSTEM, () => followPlugins(app, new Date()));
  const [run] = await context.db.select().from(db.runs);
  await once(run!.id, (r) => r.status === "succeeded");
  await engine.stop();
  const until = new Date("2099-01-01T00:00:00Z");
  await context.db.update(db.runs).set({ planOverrideUntil: until });
  const { history, its, plugins, settings, repairs } = await exported(app);
  const [plugin, reading] = [its("plugins", pluginId), its("releaseNotes", (await context.db.select().from(db.pluginReadings))[0]!.id)];
  expect(plugins[0]).toMatchObject({ version: "1.0.0" });
  expect(settings).toMatchObject([{ releaseNotesById: its("people", context.ownerId) }]);
  expect(history.jobs).toMatchObject([
    { cause: { kind: "notes", pluginId: plugin }, trigger: { type: "notes", readingId: reading }, planOverrideUntil: until.toISOString() },
  ]);
  const [used, answered_] = [inCode(its("agents", agent.id)), `agent:${inCode(its("agents", drafting!.id))}`];
  expect(history.releaseNotes).toMatchObject([
    {
      ...{ id: reading, pluginId: plugin, sha, status: "drafted", uses: [{ element: answered_, user: used, via: "consults" }], changed: [answered_] },
      shown: [{ text: `agent:${used}|instructions` }],
    },
  ]);
  expect(history.proposals).toMatchObject([
    {
      status: "draft",
      notes: { readingId: reading, sha, edits: [{ kind: "agent", useId: its("agents", agent.id), before: "Be brief.", answers: answered_ }] },
    },
  ]);
  expect(repairs).toEqual([]);
});

test("a Job that left nothing where its trigger asks, run again, one tried by a person, and the note one left", async () => {
  const { context, engine, agent, once } = await working(
    () => ({ text: "Done.", usage }),
    () => ({ text: "Done.", usage }),
    () => ({ toolCalls: [{ id: "call-1", name: "notes_leave", args: { text: "Nothing to add today." } }], usage }),
    () => ({ text: "Done.", usage }),
  );
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  const made = (name: string, config: TriggerConfig) =>
    call(router.triggers.create, { agentId: agent.id, name, instructions: "Work.", config, doneWhen: { wroteIn: table.id } }, { context });
  const button = await made("Button", { kind: "manual", placement: "button" });
  const daily = await made("Daily", { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" });
  const failed = (runId: string) => once(runId, (run) => run.status === "failed");
  const { runId: first } = await call(router.jobs.start, { triggerId: button.id }, { context });
  await failed(first);
  const { runId: again } = await call(router.jobs.rerun, { runId: first }, { context });
  await failed(again);
  const { runId: tried } = await call(router.jobs.try, { triggerId: daily.id }, { context });
  await failed(tried);
  await engine.stop();
  const { history, its, repairs } = await exported(context);
  const jobOf = (id: string) => history.jobs.find((j) => j.id === its("jobs", id))!;
  const doneWhen = { wroteInId: its("tables", table.id), rowMeets: null };
  expect(jobOf(first)).toMatchObject({ status: "failed", rerunOfId: null, trial: false, doneWhen });
  expect(jobOf(again)).toMatchObject({ rerunOfId: its("jobs", first), byOther: false, doneWhen });
  expect(jobOf(tried)).toMatchObject({ trial: true, steeredAt: expect.any(String), doneWhen });
  expect(history.notes).toMatchObject([
    { jobId: its("jobs", tried), addresseeId: its("people", context.ownerId), text: "Nothing to add today.", readAt: null },
  ]);
  expect(history.audit.find((a) => a.action === "job.rerun")!.details).toMatchObject({ rerunOfJobId: its("jobs", first) });
  expect(repairs).toEqual([]);
});

test("a widget added below one that is as low on its page as a person may drag it", async () => {
  const { context, engine, trigger, chat } = await working();
  const { id: pageId } = await call(router.pages.create, { title: "Long" }, { context });
  const widget = (triggerId: string) => call(router.widgets.create, { pageId, type: "trigger-form", triggerId } as never, { context });
  const { id: i } = await widget(chat.id);
  await call(router.widgets.saveLayout, { pageId, layouts: { lg: [{ i, x: 0, y: 10_000, w: 12, h: 11 }] } }, { context });
  await widget((await trigger("Button", { kind: "manual", placement: "button" })).id);
  await engine.stop();
  const { history } = await exported(context);
  expect(history.widgets.map((w) => w.layout.lg.y)).toEqual([10_000, 10_011]);
});

test("a finished Job with a question answered, a shared conversation, and what they spent under budgets, one of a trigger deleted since", async () => {
  const ask = { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] };
  const { context, engine, agent, trigger, chatOf, answered, once } = await working(
    () => ({ toolCalls: [{ id: "call-1", name: "ask_user", args: ask }], usage }),
    () => ({ text: "A it is.", usage }),
    () => ({ text: "Hello.", usage }),
    () => ({ text: "Hello all.", usage }),
  );
  const button = await trigger("Button", { kind: "manual", placement: "button" });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 500 } }, { context });
  await call(router.spending.setBudget, { scope: "trigger", triggerId: button.id, budget: { period: "month", cents: 300 } }, { context });
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
  const question = await pendingQuestion(engine, runId);
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context });
  await once(runId, (run) => run.status === "succeeded");
  const shared = await chatOf(context);
  await call(router.runs.sendChat, { runId: shared, text: "Hi" }, { context });
  await answered(shared, 2);
  await engine.idle();
  await call(router.runs.share, { runId: shared, version: 0 }, { context });
  await call(router.triggers.delete, { id: button.id }, { context });

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  // The line of a chat whose idle session was ended to move its workspace.
  const sessionEnded = { kind: "event", event: "session-ended" } as const;
  await context.db.insert(db.messages).values({ id: "msg_ended", runId: shared, ownerId: context.ownerId, role: "tool", text: "", result: sessionEnded });
  const { history, its, budgets } = await exported(context);
  expect(history.messages.filter((m) => m.shown).map((m) => m.shown)).toContainEqual({ kind: "session-ended" });
  const of = its("jobs", runId);
  expect(history.jobs.find((j) => j.id === of)).toMatchObject({ conversationId: null, status: "succeeded", triggerId: null, madeBy: { name: "Button" } });
  expect(history.jobs.find((j) => j.id === its("jobs", shared))!.sharedAt).not.toBeNull();
  expect(history.questions.find((q) => q.jobId === of)).toMatchObject({
    status: "answered",
    answer: { kind: "choice", answers: [{ question: "Which?", picked: "A" }] },
    answeredBy: { type: "user", personId: its("people", context.ownerId) },
  });
  // The deleted trigger is one thing everywhere it is still named: its budget, what it spent, its calls and its Job.
  const [ended] = history.endedBudgets;
  expect(ended).toMatchObject({ name: "Button", kind: "budget", cents: 300 });
  expect(history.jobs.find((j) => j.id === of)!.madeBy!.triggerId).toBe(ended!.triggerId);
  const calls = history.calls.filter((c) => c.jobId === of);
  expect(calls.map((c) => [c.triggerId, c.inputTokens, c.outputTokens])).toEqual([
    [ended!.triggerId, 1000, 100],
    [ended!.triggerId, 1000, 100],
  ]);
  const sum = (held: { costMicros: number }[]) => held.reduce((n, c) => n + c.costMicros, 0);
  expect(history.spending.find((s) => s.triggerId === ended!.triggerId && s.period === "month")!.settledMicros).toBe(sum(calls));
  const month = history.spending.find((s) => s.agentId === its("agents", agent.id) && s.period === "month")!;
  expect(month.settledMicros).toBe(sum(history.calls));
  expect(budgets.map((b) => b.agentId)).toEqual([its("agents", agent.id)]);
  // Each row of the Audit, in its order, by the names it has.
  const rows = await context.db.select().from(db.audit).orderBy(asc(db.audit.at), asc(db.audit.id));
  expect(history.audit.map((a) => a.action)).toEqual(rows.map((r) => r.action));
  expect(history.audit.find((a) => a.action === "job.created" && a.jobId === of)).toMatchObject({ resource: "job", resourceId: of });

  // Once retention took what they held, their records still travel.
  await context.db
    .update(db.runs)
    .set({ finishedAt: new Date("2025-01-01T00:00:00Z"), createdAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.runs.id, runId));
  await context.db
    .update(db.stepRuns)
    .set({ lastActivityAt: new Date("2025-01-01T00:00:00Z"), finishedAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.stepRuns.runId, runId));
  await context.db
    .update(db.messages)
    .set({ createdAt: new Date("2025-01-01T00:00:00Z") })
    .where(eq(db.messages.runId, runId));
  expect(await removeRunContent(context.db, runId, new Date())).toBe(true);
  const emptied = await exported(context);
  expect(emptied.history.jobs.find((j) => j.id === emptied.its("jobs", runId))!.contentRemovedAt).not.toBeNull();
  expect(emptied.history.messages.filter((m) => m.jobId === emptied.its("jobs", runId)).every((m) => m.text === "")).toBe(true);
});

test("models of the longest names the product takes: a harness's, chosen by a rule, and the one a person or an agent picks", async () => {
  const { context, engine, harness, agent, trigger, chatOf, answered, once } = await working(
    ...Array.from({ length: 4 }, () => () => ({ text: "Done.", usage })),
  );
  const [long, picked] = ["m".repeat(200), "p".repeat(100)];
  const fields = { type: "cloud" as const, name: "n".repeat(100), kind: "openai-compatible" as const, baseUrl: "https://llm.example.com/v1", systemPrompt: "" };
  await expect(call(router.harnesses.update, { ...fields, id: harness.id, model: `${long}m` }, { context })).rejects.toThrow();
  await call(router.harnesses.update, { ...fields, id: harness.id, model: long }, { context });
  const price = { inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 };
  for (const model of [long, picked]) await context.db.insert(db.modelPrices).values({ harnessId: harness.id, model, ...price });
  const button = await trigger("Button", { kind: "manual", placement: "button" });
  const named = { id: agent.id, name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const ended = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
    await once(runId, (run) => run.status === "succeeded");
    return runId;
  };
  // Matched by tags, then the agent's own.
  const modelRule = { v: 1 as const, class: [], provider: [], billing: [], harness: [harness.id], effort: null };
  await call(router.agents.update, { ...named, modelRule }, { context });
  const byRule = await ended();
  await expect(call(router.agents.update, { ...named, modelRule: null, model: `${picked}p` }, { context })).rejects.toThrow();
  await call(router.agents.update, { ...named, modelRule: null, model: picked }, { context });
  const byAgent = await ended();
  // A person's, for one conversation.
  const chatSelection = { harnessId: harness.id, model: picked, effort: null };
  const byPerson = await chatOf(context, { chatSelection });
  await call(router.runs.sendChat, { runId: byPerson, text: "Hi" }, { context });
  await answered(byPerson, 2);
  await engine.idle();

  await engine.stop();
  const { history, harnesses, agents, its, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  expect(harnesses[0]!.model).toBe(long);
  expect(agents.find((a) => a.id === its("agents", agent.id))!.model).toBe(picked);
  const stepOf = (runId: string) => history.steps.find((s) => s.jobId === its("jobs", runId) && s.sessionId !== null)!;
  expect(stepOf(byRule)).toMatchObject({ matched: { model: long }, harness: { model: long } });
  expect(stepOf(byAgent)).toMatchObject({ matched: null, harness: { model: picked } });
  expect(history.jobs.find((j) => j.id === its("jobs", byAgent))!.agent!.model).toBe(picked);
  expect(stepOf(byPerson)).toMatchObject({ chatSelection: { model: picked }, harness: { model: picked } });
  for (const [runId, ...models] of [
    [byRule, long],
    [byAgent, picked],
    [byPerson, picked, picked],
  ] as const) {
    expect(history.sessions.find((s) => s.stepId === stepOf(runId).id)!.model).toBe(models[0]);
    expect(history.calls.filter((c) => c.jobId === its("jobs", runId)).map((c) => c.model)).toEqual(models);
  }
});

test("a deleted workflow with a past run, fires of a schedule and of a change, and a person's page with a widget of each type", async () => {
  const { context, trigger, chat, agent, engine } = await working(() => ({ text: "Done.", usage }));
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const stage = await call(router.fields.create, { tableId: table.id, name: "Stage", type: "text" }, { context });
  const logo = await call(router.fields.create, { tableId: table.id, name: "Logo", type: "attachment" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const watch = await trigger("On change", { kind: "primitive", tableId: table.id, operations: ["created"] });
  const weekly = await trigger("Mondays", { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" });
  const def = {
    trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Start" } },
    steps: [
      {
        ...{ id: "add", key: "add", name: "Add", type: "data" as const, action: "create-row" as const, tableId: table.id },
        inputs: [{ fieldId: stage.id, source: { type: "value" as const, value: "Won" } }],
      },
    ],
    edges: [{ from: "start", to: "add" }],
  };
  const workflow = async (name: string) => {
    const { id } = await call(router.workflows.create, { name }, { context });
    await call(router.workflows.update, { id, name, def }, { context });
    return id;
  };
  const [old, kept] = [await workflow("Old"), await workflow("Kept")];
  const { runId } = await call(router.runs.start, { workflowId: old }, { context });
  await runEnded(engine, runId);
  await call(router.workflows.delete, { id: old }, { context });
  const { id: pageId } = await call(router.pages.create, { title: "Mine" }, { context });
  const widget = (input: object) => call(router.widgets.create, { pageId, ...input } as never, { context });
  await widget({ type: "workflow-form", workflowId: kept });
  await widget({ type: "trigger-form", triggerId: chat.id });
  await widget({ type: "grid", tableId: table.id, config: { fieldIds: [stage.id], coverFieldId: logo.id } });
  await widget({ type: "table", tableId: table.id, config: { fieldIds: [stage.id, logo.id], sort: { fieldId: stage.id, dir: "asc" } } });
  await call(router.fields.delete, { id: logo.id }, { context });
  await context.db
    .update(db.triggers)
    .set({ nextFireAt: new Date(Date.now() - 1000), lastCheckedAt: new Date(Date.now() - 8 * 24 * 3600_000) })
    .where(eq(db.triggers.id, weekly.id));
  const scheduler = new Scheduler(context.db, engine);
  await scheduler.claim();
  await engine.idle();

  // What the engine still writes is written: an export reads one moment.
  await engine.stop();
  const { history, its, workflows, rows } = await exported(context);
  const [gone] = history.deletedWorkflows;
  expect(gone).toMatchObject({ name: "Old" });
  expect(workflows.map((w) => w.name)).toEqual(["Kept"]);
  const run = history.jobs.find((j) => j.id === its("jobs", runId))!;
  expect(run).toMatchObject({ source: "workflow", workflowId: gone!.id, status: "succeeded", conversationId: null });
  // The version it ran, its step naming the table by the archive's id; and the step's row, by its text.
  const version = history.versions.find((v) => v.workflowId === gone!.id && v.version === run.version)!;
  expect(version.def.steps).toMatchObject([{ tableId: its("tables", table.id), inputs: [{ fieldId: its("fields", stage.id) }] }]);
  const added = history.steps.find((s) => s.jobId === run.id && s.nodeId === "add")!;
  expect(added.outputs!.some((o) => String(o.value).includes(inCode(rows[0]!.id)))).toBe(true);
  const changed = history.events.find((e) => e.about.kind === "row")!;
  expect(changed).toMatchObject({ about: { tableId: its("tables", table.id), rowId: rows[0]!.id }, actor: { type: "step", jobId: run.id, stepId: added.id } });
  const [fired] = history.eventFires;
  expect(fired).toMatchObject({ triggerId: its("triggers", watch.id), eventId: changed.id, status: "started" });
  expect(history.jobs.find((j) => j.id === fired!.jobId)).toMatchObject({ cause: { kind: "event", eventId: changed.id }, agentId: its("agents", agent.id) });
  expect(history.fires).toMatchObject([{ triggerId: its("triggers", weekly.id), workflowId: null, status: "started" }]);
  // Hers alone: her page, its widgets, its pin. The field deleted since left them.
  const owner = its("people", context.ownerId);
  expect(history.ownPages).toMatchObject([{ title: "Mine", ownerId: owner }]);
  expect(history.pins).toMatchObject([{ pageId: history.ownPages[0]!.id, personId: owner }]);
  const fields = [its("fields", stage.id)];
  expect(history.widgets).toMatchObject([
    { type: "workflow-form", workflowId: its("workflows", kept) },
    { type: "trigger-form", triggerId: its("triggers", chat.id) },
    { type: "grid", tableId: its("tables", table.id), fieldIds: fields, coverFieldId: null },
    { type: "table", tableId: its("tables", table.id), fieldIds: fields, sort: { fieldId: fields[0], dir: "asc" } },
  ]);
});

test("a plugin's table whose new parent waits for a table the update adds, updated with its default ticks, then offered again", async () => {
  const { context, agent } = await workspace();
  const definition = (parent: string, required = true) =>
    JSON.stringify({
      ...{ name: "Deals", primitive: true, parent: { field: parent, required } },
      fields: [
        { name: "Name", type: "text" },
        { name: parent, type: "reference", references: parent === "Company" ? "Companies" : "Accounts" },
      ],
    });
  const own = (name: string) => JSON.stringify({ name, primitive: true, fields: [{ name: "Name", type: "text" }] });
  const file = (name: string) => `com.dispand/primitives/${name}.json`;
  const standard = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "crm", version: "1.0.0" });
  const { plugin, ref } = await market(context, {
    "plugin.json": standard,
    [file("companies")]: own("Companies"),
    [file("deals")]: definition("Company", false),
  });
  const { pluginId } = await installReviewed(context, { ...ref });
  const [stored] = await context.db.select().from(db.plugins).where(eq(db.plugins.id, pluginId));
  // As its setup makes them, each through the procedures of the grid.
  const made: Record<string, string> = {};
  for (const table of stored!.definitions.primitives.toSorted((a) => (a.name === "Companies" ? -1 : 1))) {
    const pluginElement = { pluginId, component: table.name, definition: table };
    const { id, fields } = await call(router.tables.create, { name: table.name }, { context: { ...context, pluginElement } as never });
    made[table.name] = id;
    await context.db.update(db.fields).set({ pluginField: "Name" }).where(eq(db.fields.id, fields[0]!.id));
    await call(router.tables.setPrimitive, { id, primitive: true }, { context });
  }
  const element = { ...context, pluginElement: { pluginId, component: "Company" } } as never;
  await call(router.fields.create, { tableId: made.Deals!, name: "Company", type: "reference", referencesTableId: made.Companies! }, { context: element });
  await call(router.tables.setPrimitive, { id: made.Deals!, primitive: true, parent: { tableId: made.Companies!, required: false } }, { context });
  expect(agent.id).toBeTruthy();

  plugin.commit({ [file("deals")]: definition("Account", false), [file("accounts")]: own("Accounts") });
  const { reviewed, tables } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  const changes = tables.find((t) => t.tableId === made.Deals)!.changes;
  expect(changes.map((c) => [c.key, c.ticked, c.waiting])).toEqual([
    ["add:Account", false, "Accounts"],
    ["remove:Company", false, undefined],
    ["parent", false, "Accounts"],
  ]);
  const ticks = changes.filter((c) => c.ticked).map((c) => c.key);
  await call(router.plugins.update, { id: pluginId, reviewed, tables: { [made.Deals!]: ticks } }, { context });
  const kept = async () => (await context.db.select().from(db.tables).where(eq(db.tables.id, made.Deals!)))[0]!.definition!;
  // The parent it keeps still names a field of it, and what waits is offered again once the table is there.
  expect(await kept()).toMatchObject({ parent: { field: "Company" }, fields: [{ name: "Name" }, { name: "Company" }] });
  expect(shapeProblem(await kept())).toBeNull();
  const { pluginTables, repairs, its } = await exported(context);
  expect(pluginTables.find((t) => t.tableId === its("tables", made.Deals!))!.definition).toEqual(await kept());
  expect(repairs).toEqual([]);
  // As its setup makes it: one of a person's own by that name isn't the plugin's.
  const accounts = { ...context, pluginElement: { pluginId, component: "Accounts" } } as never;
  await call(router.tables.create, { name: "Accounts" }, { context: accounts });
  const again = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  expect(again.tables.find((t) => t.tableId === made.Deals)!.changes.map((c) => [c.key, c.waiting, c.stale])).toEqual([
    ["add:Account", undefined, undefined],
    ["remove:Company", undefined, undefined],
    ["parent", undefined, undefined],
  ]);

  // One an update kept before, whose parent names a field it doesn't have: the product runs with it, and so it travels.
  const before = { ...(await kept()), fields: [{ name: "Name", type: "text" as const }] };
  expect(shapeProblem(before)).not.toBeNull();
  await context.db.update(db.tables).set({ definition: before }).where(eq(db.tables.id, made.Deals!));
  expect((await call(router.plugins.updatePreview, { id: pluginId }, { context })).tables).not.toEqual([]);
  const old = await exported(context);
  expect(old.pluginTables.find((t) => t.tableId === old.its("tables", made.Deals!))!.definition).toEqual(before);
  expect(old.repairs).toEqual([]);
});

test("a plugin's table of 200 fields whose update names another parent, of which a manager ticks only the old one's removal", async () => {
  const { context } = await workspace();
  const others = Array.from({ length: MAX_FIELDS - 2 }, (_, i) => ({ name: `F${i}`, type: "text" as const }));
  const definition = (parent: string, references: string) =>
    JSON.stringify({
      ...{ name: "Deals", primitive: true, parent: { field: parent, required: false } },
      fields: [{ name: "Name", type: "text" }, { name: parent, type: "reference", references }, ...others],
    });
  const own = (name: string) => JSON.stringify({ name, primitive: true, fields: [{ name: "Name", type: "text" }] });
  const file = (name: string) => `com.dispand/primitives/${name}.json`;
  const standard = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "crm", version: "1.0.0" });
  const { plugin, ref } = await market(context, {
    ...{ "plugin.json": standard, [file("companies")]: own("Companies"), [file("accounts")]: own("Accounts") },
    [file("deals")]: definition("Company", "Companies"),
  });
  const { pluginId } = await installReviewed(context, { ...ref });
  const [stored] = await context.db.select().from(db.plugins).where(eq(db.plugins.id, pluginId));
  const made: Record<string, string> = {};
  for (const table of stored!.definitions.primitives.toSorted((a, b) => a.fields.length - b.fields.length)) {
    const pluginElement = { pluginId, component: table.name, definition: table };
    const { id, fields } = await call(router.tables.create, { name: table.name }, { context: { ...context, pluginElement } as never });
    made[table.name] = id;
    await context.db.update(db.fields).set({ pluginField: "Name" }).where(eq(db.fields.id, fields[0]!.id));
    await call(router.tables.setPrimitive, { id, primitive: true }, { context });
  }
  const field = (name: string, more: object) =>
    call(router.fields.create, { tableId: made.Deals!, name, ...more } as never, {
      context: { ...context, pluginElement: { pluginId, component: name } } as never,
    });
  await field("Company", { type: "reference", referencesTableId: made.Companies! });
  for (const { name, type } of others) await field(name, { type });
  await call(router.tables.setPrimitive, { id: made.Deals!, primitive: true, parent: { tableId: made.Companies!, required: false } }, { context });

  plugin.commit({ [file("deals")]: definition("Account", "Accounts") });
  const { reviewed } = await call(router.plugins.updatePreview, { id: pluginId }, { context });
  // Refused, as it is still the parent: it is offered again.
  await call(router.plugins.update, { id: pluginId, reviewed, tables: { [made.Deals!]: ["remove:Company"] } }, { context });
  const [deals] = await context.db.select().from(db.tables).where(eq(db.tables.id, made.Deals!));
  expect(deals!.definition!.fields).toHaveLength(MAX_FIELDS + 1);
  const { pluginTables, repairs, its } = await exported(context);
  expect(pluginTables.find((t) => t.tableId === its("tables", made.Deals!))!.definition).toEqual(deals!.definition);
  expect(repairs).toEqual([]);

  // The most one may keep: each field of the old one beside as many new ones, all with as many choices as a field has.
  const choices = Array.from({ length: MAX_CHOICES }, (_, i) => ({ id: `c${i}`, label: `Choice ${i}` }));
  const fields = Array.from({ length: 2 * MAX_FIELDS }, (_, i) => ({ name: `F${i}`, type: "single-select" as const, choices }));
  const most = { name: "Deals", primitive: true, fields };
  await context.db.update(db.tables).set({ definition: most }).where(eq(db.tables.id, made.Deals!));
  const full = await exported(context);
  expect(full.pluginTables.find((t) => t.tableId === full.its("tables", made.Deals!))!.definition).toEqual(most);
});

test("how people sign in, a runner's token, a subscription, a connected app and notifications, as the product made each", async () => {
  const base = await ownerContext();
  const auth = createAuth(base.db, {
    ...{ baseURL: "https://dispand.example.com", secret: "test-secret-test-secret-test-secret", rateLimit: false },
    fetchClientDocument: async (input) =>
      Response.json({
        ...{ client_id: input instanceof Request ? input.url : String(input), client_name: "An app", redirect_uris: [CALLBACK] },
        ...{ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
      }),
  });
  const context = { ...base, auth };
  await personContext(context, "bob", "member");
  await call(router.organization.archiveMember, { userId: "bob" }, { context: inOrganization(context) });
  await call(router.organization.setRetention, { personDays: 30, auditDays: 400, contentDays: 45 }, { context: inOrganization(context) });
  await auth.api.updateUser({ body: { image: "https://example.com/ada.png", language: "fr", lastWorkspaceId: context.workspaceId }, headers: context.headers });

  // Ada's own subscription on the runner's Codex, and a Job of hers that spends it.
  const { runnerId, token } = await runnerWithClis(context);
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context });
  const place = { id: runnerId, organizationId: context.organizationId, workspaceId: context.workspaceId };
  const enrolled = await confirmEnrollment(context.db, place, { harness: "codex", identity: `sha256:${"a".repeat(64)}`, challenge });
  // As the hub keeps a runner's report of them.
  await context.db.insert(db.subscriptionLimits).values({
    ...{ enrollmentId: enrolled!, workspaceId: context.workspaceId, userId: context.ownerId, reportedAt: new Date() },
    limits: { windows: [{ minutes: 300, usedPercent: 40 }], reached: false },
  });
  const harness = await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const button = { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual" as const, placement: "button" as const } };
  const trigger = await call(router.triggers.create, button, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());

  // A browser that gets her questions, told of the one the Job asks, and so is she by e-mail.
  await context.db.update(db.user).set({ emailVerified: true }).where(eq(db.user.id, context.ownerId));
  await context.db.insert(db.notificationSettings).values({ userId: context.ownerId, note: true, email: true, emailOnAt: new Date(0) });
  const endpoint = "https://push.example.com/a-capability";
  await call(router.push.subscribe, { endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "fr" }, { context });
  const by = { ownerId: context.ownerId, agentId: agent.id, triggerId: trigger.id };
  const runId = await context.db.transaction((tx) => engine.createJob(tx, { ...by, cause: { kind: "user", depth: 0 }, firing: { type: "manual" } }));
  await engine.continueRun(runId);
  const asks = { kind: "choice" as const, questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A" }] }] };
  await engine.onHarnessEvent(adapter.starts[0]!.start.sessionId, { type: "question", questionId: "rq", payload: asks }, { runnerId, seq: 1 });
  const [sent, mailed]: [string[], string[]] = [[], []];
  const send = (subscription: { endpoint: string }) => Promise.resolve(sent.push(subscription.endpoint));
  const sender = new PushSender(context.db, engine, context.secrets, {
    ...{ subject: "mailto:push@example.com", send },
    email: { appUrl: "https://dispand.example.com", send: ({ to }) => Promise.resolve(void mailed.push(to)) },
  });
  onTestFinished(() => sender.stop());
  await sender.flush();
  expect([sent, mailed.length]).toEqual([[endpoint], 1]);

  // An app she connects, whose first refresh token is rotated.
  const app = { ...context, authDb: context.db, rateLimits: memoryRateLimits(), appUrl: "https://dispand.example.com" };
  const verifier = "v".repeat(43);
  const [client, resource] = ["https://app.example.com/client.json", `${app.appUrl}/mcp`];
  const request = {
    ...{ response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "offline_access", resource, code_challenge_method: "S256" },
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
  const begun = beginConnect(app, new URL(`${app.appUrl}/connect/authorize?${new URLSearchParams(request).toString()}`), null)!;
  const cookie = `${context.headers.get("cookie")}; ${begun.setCookies[0]!.split(";")[0]}`;
  const pressed = await pressConnect(app, begun.handle, new Headers({ cookie, origin: app.appUrl }), { workspaceId: context.workspaceId });
  const code = new URL((pressed as { url: string }).url).searchParams.get("code")!;
  const http = connectorAuthHandler((r) => auth.handler(r), app);
  const tokens = async (body: Record<string, string>) => {
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    const url = `${app.appUrl}/api/auth/oauth2/token`;
    const answer = await http(new Request(url, { method: "POST", headers, body: new URLSearchParams({ client_id: client, ...body }) }));
    expect(answer.status).toBe(200);
    return (await answer.json()) as { access_token: string; refresh_token: string };
  };
  const first = await tokens({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: verifier, resource });
  const second = await tokens({ grant_type: "refresh_token", refresh_token: first.refresh_token });

  await engine.stop();
  await call(router.spending.setPlanLimit, { enrollmentId: enrolled!, window: "300", percent: 80 }, { context });
  await call(router.runners.setPlanLimit, { runnerId, harness: "codex", window: "10080:Opus", percent: 60 }, { context });
  await call(router.accessTokens.create, { name: "Monthly report", days: 30, groups: ["rows"] }, { context, path: ["accessTokens", "create"] });
  const { address, people, runners, secrets, install, history, archive, its, repairs } = await exported(context);
  expect(repairs).toEqual([]);
  expect(address).toBe("https://dispand.example.com");
  const [ada, bob] = [its("people", context.ownerId), its("people", "bob")];
  expect(people.find((p) => p.id === ada)).toMatchObject({
    ...{ organizationRole: "owner", image: "https://example.com/ada.png", language: "fr", lastHere: true, archived: null },
    tokens: ["Monthly report"],
  });
  expect(people.find((p) => p.id === bob)).toMatchObject({ organizationRole: null, archived: { here: true } });
  expect(install.organizations).toMatchObject([{ personRetentionDays: 30, auditRetentionDays: 400, contentRetentionDays: 45 }]);
  // Her password still opens her account.
  const account = install.accounts.find((a) => a.personId === ada)!;
  expect(account).toMatchObject({ providerId: "credential", accountId: null });
  expect(await (await base.auth.$context).password.verify({ hash: account.password!, password: "correct horse battery" })).toBe(true);
  // The runner's token is the one whose hash it has.
  const machine = its("runners", runnerId);
  expect(runners).toMatchObject([{ id: machine, ownerId: ada, lastSeq: 0, revokedAt: null }]);
  const runnerHash = createHash("sha256").update(token).digest("hex");
  expect(secrets).toContainEqual({ id: expect.any(String), runnerId: machine, field: "runnerTokenHash", value: runnerHash });
  // The subscription, everywhere the history names it, and what lets the Job's step spend it.
  const [enrollment] = install.enrollments;
  expect(install.enrollments).toMatchObject([{ runnerId: machine, personId: ada, harness: "codex", limits: { windows: [{ minutes: 300, resetsAt: null }] } }]);
  expect(install.planCaps).toMatchObject([{ personId: ada, harness: "codex", caps: [{ window: "300", percent: 80 }] }]);
  expect(runners[0]!.planCaps).toEqual({ "claude-code": [], codex: [{ window: "10080:Opus", percent: 60 }] });
  // Her runner keeps it by its id there, and takes no other.
  expect(enrollment!.enrolledAs).toBe(enrolled);
  const step = history.steps.find((s) => s.jobId === its("jobs", runId) && s.placement !== null)!;
  expect(step.placement).toEqual({ kind: "personal", enrollmentId: enrollment!.id, personId: ada });
  expect(install.personalGrants).toMatchObject([{ stepId: step.id, runnerId: machine, enrollmentId: enrollment!.id, personId: ada }]);
  expect(history.audit.find((a) => a.action === "job.grantIssued")!.details).toMatchObject({
    ...{ grantId: install.personalGrants[0]!.id, enrollmentId: enrollment!.id },
  });
  // The app's connection, with the tokens it holds: one rotated, by the grant they are of.
  expect(install.clients).toMatchObject([{ identifier: client, name: "An app", redirectUris: [CALLBACK], secret: null }]);
  const [connection] = install.connections;
  expect(install.connections).toMatchObject([{ personId: ada, clientId: install.clients[0]!.id, label: "app.example.com", endedAt: null }]);
  expect(history.audit.find((a) => a.action === "connector.granted")!.resourceId).toBe(connection!.id);
  const refresh = (t: string) => install.refreshTokens.find((held) => held.hash === storedToken(t, REFRESH_PREFIX))!;
  expect(refresh(first.refresh_token)).toMatchObject({
    connectionId: connection!.id,
    personId: ada,
    revoked: expect.any(String),
    rotatedAt: expect.any(String),
  });
  expect(refresh(second.refresh_token)).toMatchObject({ connectionId: connection!.id, clientId: install.clients[0]!.id, revoked: null });
  const access = install.accessTokens.find((t) => t.hash === storedToken(second.access_token))!;
  expect(access).toMatchObject({ connectionId: connection!.id, resources: [`${address}/mcp`], refreshTokenId: refresh(second.refresh_token).id });
  // The key pair every browser subscribed with, opened, and the question this one was told of.
  const { privateKey, publicKey } = await vapidKeys(context.db, context.secrets);
  expect(install.pushKeys).toMatchObject([{ publicKey, privateKey }]);
  expect(install.pushSubscriptions).toMatchObject([{ personId: ada, endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "fr" }]);
  expect(install.pushDeliveries).toMatchObject([{ aboutId: history.questions[0]!.id, subscriptionId: install.pushSubscriptions[0]!.id }]);
  expect(install.notificationSettings).toMatchObject([{ personId: ada, jobFailed: true, note: true, email: true, emailOnAt: new Date(0).toISOString() }]);
  expect(install.emailSends).toMatchObject([{ personId: ada }]);
  expect(install.emailDeliveries).toMatchObject([{ aboutId: history.questions[0]!.id, personId: ada }]);
  // Every one of those is in the secrets' folder alone, and no token itself is anywhere.
  const held = [account.password!, runnerHash, access.hash!, refresh(second.refresh_token).hash, privateKey, endpoint];
  const never = [token, first.access_token, second.access_token, second.refresh_token, context.ownerId, begun.handle];
  for (const [name, bytes] of archive.bytes) {
    const text = Buffer.from(bytes)
      .toString()
      .replaceAll(/"runKey":"[^"]*"/g, "");
    for (const value of never) expect(text.includes(value), name).toBe(false);
    if (!name.startsWith("secrets/")) for (const value of held) expect(text.includes(value), name).toBe(false);
  }

  // A runner revoked has no token to come back with; a subscription ended is no more.
  const spare = await runnerWithClis(context, "Spare");
  await call(router.runners.revoke, { runnerId: spare.runnerId }, { context: { ...context, engine } });
  await call(router.runners.endSubscription, { enrollmentId: enrolled! }, { context });
  const after = await exported(context);
  expect(after.runners.find((r) => r.name === "Spare")!.revokedAt).toEqual(expect.any(String));
  expect(after.secrets.flatMap((s) => (s.field === "runnerTokenHash" ? [s.runnerId] : []))).toEqual([after.its("runners", runnerId)]);
  expect(after.install.enrollments).toEqual([]);
  // What the history named by it is gone, one thing everywhere.
  const gone = after.history.steps.find((s) => s.placement !== null)!.placement;
  expect(gone).toMatchObject({ enrollmentId: expect.stringMatching(/^x\d+$/) });
});

test("an app a member connects whose keys hold what JSON writes and no JSON of the database can", async () => {
  const base = await ownerContext();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const client = "https://app.example.com/client.json";
  const keys = (note: string) => ({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: note }] });
  const auth = createAuth(base.db, {
    ...{ baseURL: "https://dispand.example.com", secret: "test-secret-test-secret-test-secret", rateLimit: false },
    fetchClientDocument: async () =>
      Response.json({
        ...{ client_id: client, client_name: "An app", redirect_uris: [CALLBACK], jwks: keys("\u0000 \ud800") },
        ...{ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
      }),
  });
  const context = { ...base, auth };
  await harnessIn(context.db, context.workspaceId, context.ownerId);
  const bob = await personContext(context, "bob", "member");
  const app = { ...context, authDb: context.db, appUrl: "https://dispand.example.com" };
  const request = {
    ...{ response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "offline_access", resource: `${app.appUrl}/mcp` },
    ...{ code_challenge_method: "S256", code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url") },
  };
  const begun = beginConnect(app, new URL(`${app.appUrl}/connect/authorize?${new URLSearchParams(request).toString()}`), null)!;
  const cookie = `${bob.headers.get("cookie")}; ${begun.setCookies[0]!.split(";")[0]}`;
  const pressed = await pressConnect(app, begun.handle, new Headers({ cookie, origin: app.appUrl }), { workspaceId: context.workspaceId });
  expect(pressed).toMatchObject({ url: expect.stringContaining("code=") });
  const stored = JSON.stringify(keys("\u0000 \ud800"));
  expect((await context.db.select().from(db.oauthClient))[0]!.jwks).toBe(stored);
  const { install, repairs } = await exported(context);
  expect(install.clients.map((c) => c.jwks)).toEqual([stored]);
  expect(repairs).toEqual([]);
});

const AS_MADE = "Every procedure that makes or changes one parses it with this same schema, and nothing else writes it";
/**
 * Each check of `product.ts`, with what drives the product to the state it refuses, which the product then doesn't store, or
 * why it can't be reached. A state it does store is no check of the reader's: it is a test above.
 */
const REFUSED: Record<string, string | ((context: Context, agentId: string) => Promise<unknown>)> = {
  "people.fields": "An address is held to `Email` by each way to make an account, and a profile to `Description` by the one procedure that writes it",
  "invitations.fields": AS_MADE,
  "teams.fields": AS_MADE,
  "teams.name": (context) => call(router.workspace.createTeam, { name: "Managers", people: [] }, { context }),
  "teams.members":
    "Managers and Members are none the team procedures find (`isNull(teams.builtin)`, `workspace/teams.ts`): nothing puts anyone in one by name, their people are the role's",
  "teams.permissions": (context) => call(router.workspace.setTeamPermission, { team: "admins", permission: "audit", held: true }, { context }),
  "runners.fields": AS_MADE,
  "harnesses.cli": AS_MADE,
  "harnesses.cloud": AS_MADE,
  // A temperature, then a provider whose models take none.
  "harnesses.temperature": async (context) => {
    const model = { type: "cloud" as const, name: "Gateway", model: "m", systemPrompt: "", temperature: 0.5 };
    const { id } = await call(router.harnesses.create, { ...model, kind: "openai-compatible", baseUrl: "https://models.example.com" }, { context });
    return call(router.harnesses.update, { ...model, id, kind: "openai", apiKey: "k" }, { context });
  },
  // An address in clear, then a key to send there.
  "harnesses.address": async (context) => {
    const model = {
      type: "cloud" as const,
      name: "Local",
      kind: "openai-compatible" as const,
      model: "m",
      systemPrompt: "",
      baseUrl: "http://models.example.com",
    };
    const { id } = await call(router.harnesses.create, model, { context });
    return call(router.harnesses.update, { ...model, id, apiKey: "k" }, { context });
  },
  "marketplaces.fields": "The one procedure that adds one parses its address with it, and no other changes it",
  "plugins.address": "It is an address its marketplace's file gave, held to 2,000 characters as it is read (`gitUrl`), or its site's own",
  "plugins.drafts": "A draft is made of an approved item its schema parsed, and `plugins/drafts.ts` keeps at most as many",
  "plugins.site": "`readWellKnownSkills` keeps only the skills `validatePackage` takes, and one installed for none of its skills has no file",
  "plugins.native": "`readRunnerFiles` gives none past the size, and the plugin is installed without them",
  "pluginTables.definition": "A file's definition is held to it as it is read, and `definitionAfter` makes its fields of two that were, each once",
  "tools.actions": "A server that lists more is refused whole, before what is too large is left out",
  "tools.fields": AS_MADE,
  "tools.address": "`tools.create` and `tools.update` parse it, and an update of its plugin goes through the second",
  "tools.upstream": "`readServer` imports no server at a longer address, wherever it is declared",
  "skills.files": "Every write of a package runs `validatePackage` on the whole of it",
  "skills.upstream": "They are a plugin's skill as it was read, which `validatePackage` took",
  "agents.fields": "Each write goes through `agents.create` or `agents.update`, an update of its plugin's too, or adds one table up to the most",
  "agents.consultsItself": (context, id) => call(router.agents.update, { id, consultMode: "whitelist", consults: [{ agentId: id }] } as never, { context }),
  "agents.nativePlugins": async (context, agentId) => {
    const id = "plg_generated";
    await context.db
      .insert(db.plugins)
      .values({ id, workspaceId: context.workspaceId, ownerId: context.ownerId, name: "Generated", source: "generated", layout: "standard" } as never);
    return call(router.agents.setNativePlugins, { agentId, pluginIds: [id] }, { context });
  },
  "agents.remembered": "`writeNative` remembers none past the most, in the transaction that counts them",
  "triggers.fields": AS_MADE,
  "triggers.config": AS_MADE,
  "triggers.doneWhen": AS_MADE,
  "triggers.schedule": async (context, agentId) =>
    call(
      router.triggers.create,
      { agentId, name: "Never", instructions: "Go.", config: { kind: "schedule", cron: "0 9 31 2 *", timezone: "UTC" } },
      { context },
    ),
  "triggers.upstream": "It is made of a plugin's definition, whose config and check are parsed by the same schemas",
  // An item is of a poll or a webhook, whose trigger can't become another kind.
  "items.trigger": async (context, agentId) => {
    const webhook = await call(router.triggers.create, { agentId, name: "Hook", instructions: "Go.", config: { kind: "webhook" } }, { context });
    return call(router.triggers.update, { id: webhook.id, config: { kind: "manual", placement: "button" } }, { context });
  },
  "items.delivery": "`receiveDelivery` alone writes one, as JSON of a body the route read up to the most",
  "items.polled": "An item too long is kept without its content, and said so",
  "changes.operation": "`recordEvent` is given one of the three by each write of a row",
  "workflows.fields": AS_MADE,
  "workflows.definition": async (context) => {
    const { id, def } = await call(router.workflows.create, { name: "Loop" }, { context });
    return call(router.workflows.update, { id, name: "Loop", def: { ...def, edges: [{ from: "nowhere", to: "elsewhere" }] } }, { context });
  },
  "pages.title": AS_MADE,
  "pages.approvals": "`buildPage` alone writes a version, of an approved item its schema parsed; a table deleted since leaves its id there",
  "memories.fields": "Every write goes through `memory/store.ts`, which parses its input, or puts an earlier revision back",
  "settings.checkpoint": AS_MADE,
  "settings.timeZone": AS_MADE,
  "budgets.fields": AS_MADE,
  "prices.harness": "A CLI is never made a provider, nor the other way: `harnesses.update` refuses it, and the price is set on a provider",
  "prices.free": "A price goes when its provider or address changes, in the write that changes it (below), and is refused where one charges",
  "prices.fields": AS_MADE,
  "decisions.action": AS_MADE,
  "decisions.decision": "Its column takes no other",
  "secrets.apiKey": AS_MADE,
  "secrets.modelAddress": "It was parsed as an address when addresses took a password, and no more is stored since",
  "secrets.toolAddress": "The whole address is the one `tools.create` or `tools.update` parsed",
  // Another way to sign in, with the header it had.
  "secrets.headerOf": async (context) => {
    const { id } = await call(router.tools.create, { name: "Mail", url: NOWHERE, transport: "streamable-http", headers: { "x-key": "k" } }, { context });
    return call(router.tools.update, { id, auth: "oauth", headers: { "x-key": "k" } }, { context });
  },
  "secrets.header": AS_MADE,
  "secrets.entered": AS_MADE,
  "secrets.signing": AS_MADE,
  "deletedWorkflows.fields": "It is the workflow as it was, whose name `SaveInput` parsed",
  "versions.fields": "It is a definition a save parsed, which no write changes since",
  "versions.definition": "It is a definition a save checked, which no write changes since",
  "jobs.agent": "The engine copies it from its agent, whose prompt was parsed",
  "jobs.doneWhen": "It is its trigger's check as the Job was made, which its sheet's schema gives",
  "jobs.proof": "`report_proof` alone adds a claim, of the input it parsed, counting those of its Job with it locked",
  "jobs.timeZone": "The route that starts one takes a zone only once `knownTimezone` does",
  "jobs.remembered": "`writeNative` remembers none past the most for one Job, in the transaction that counts them",
  "steps.chatSelection": AS_MADE,
  "steps.pendingAction": "The engine writes it with this type, which the schema gives",
  "artifacts.fields": "`artifacts/show.ts` alone writes one, of the input it parsed; a removal empties the title and the code together",
  "queued.text": AS_MADE,
  "sessions.pending": "The loop writes the question as it asks it, which the engine parses to show it",
  "endedBudgets.fields": "It is the budget as it was set, with when it ends",
  "questions.payload": "A runner's event is parsed by the protocol before the engine keeps it, and a cloud session's by the same",
  "questions.answer": AS_MADE,
  "proposals.fields": "`propose` parses its whole input with it before it writes any",
  "proposals.size": "`propose` refuses what is past it, and so does a setup's draft (`plugins/setup-draft.ts`)",
  "setupSteps.manager": "`propose` holds what it leaves for a manager to the same size",
  "notes.fields": "`notes_leave` alone writes one, of the input it parsed",
  "setupSteps.fields": "`setup_ask` alone writes one, of the input it parsed",
  "privateMemories.fields": "Every write goes through `memory/store.ts`, whose entries it parses whoever's they are",
  "revisions.fields": "It is the entry as a write left it",
  "ownPages.title": AS_MADE,
  "organizations.name": AS_MADE,
  "organizations.retention": (context) =>
    call(router.organization.setRetention, { personDays: 0, auditDays: 1, contentDays: 1 }, { context: inOrganization(context) }),
  "enrollments.limits": "A runner's message is parsed by the protocol before the hub keeps it",
  "clients.identifier": "Only a person's Connect stores a client, whose address `parseAuthorize` took",
  "pushKeys.pair": "`vapidKeys` alone writes one, as `web-push` made it",
  "pushSubscriptions.fields": (context) =>
    call(router.push.subscribe, { endpoint: "http://push.example.com/x", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context }),
  "widgets.layout": async (context) => {
    const page = await call(router.pages.create, { title: "Mine" }, { context });
    const at = { x: 0, y: 0, w: 99, h: 4 };
    const table = await call(router.tables.create, { name: "Shown" }, { context });
    const config = { fieldIds: [table.fields[0]!.id] };
    return call(
      router.widgets.create,
      { pageId: page.id, type: "table", title: "Wide", config: { tableId: table.id, ...config }, layout: { lg: at, md: at, sm: at } } as never,
      {
        context,
      },
    );
  },
  "widgets.title": AS_MADE,
  "widgets.config": "`widgets.create` and `widgets.update` parse it by its type; a field deleted since is left out as it is read",
  "count of pages": "`pages.create` and `buildPage` count them in the transaction that adds one",
  "count of memories": "A write, a restore and a revert each count the live ones in their transaction (`full`)",
  "count of ownPages": "`pages.create` counts its person's in the transaction that adds one",
  "count of privateMemories": "They are counted as the shared ones are, each person's apart",
  "count of cases": "`cases.keep` counts those of its agent with that one locked",
  "count of notes": "`notes_leave` counts those of its Job with that one locked",
  "count of helpers": "`helperEvent` counts those of its Job in the transaction that keeps one more",
  "count of setupSteps": "`setup_ask` counts those its conversation has in the transaction that adds more",
  "count of secrets": "`tools.update` counts a tool's headers, those it keeps included",
  "count of items": "`receiveDelivery` counts those that wait, and turns the rest away",
};

test("the product stores nothing the reader's checks of it refuse: each is driven there, or says why it can't be", async () => {
  const checks = Object.entries(PRODUCT).flatMap(([kind, of]) => (of === engineWritten ? [] : Object.keys(of).map((name) => `${kind}.${name}`)));
  expect(Object.keys(REFUSED).sort()).toEqual([...checks, ...Object.keys(COUNTS).map((kind) => `count of ${kind}`)].sort());
  const { context, agent } = await workspace();
  for (const [name, drive] of Object.entries(REFUSED)) {
    if (typeof drive === "string") expect(drive.length, name).toBeGreaterThan(20);
    else await expect(drive(context, agent.id), name).rejects.toThrow();
    // Whatever it did store on the way is written and read.
    if (typeof drive !== "string") expect((await exported(context)).repairs, name).toEqual([]);
  }
});

test("a price of a model that charges nothing goes with its provider, and a tool's headers with the way it signs in", async () => {
  const { context } = await workspace();
  const model = { type: "cloud" as const, name: "Gateway", model: "m", systemPrompt: "" };
  const { id } = await call(router.harnesses.create, { ...model, kind: "openai-compatible", baseUrl: "https://models.example.com" }, { context });
  await call(router.spending.setPrice, { harnessId: id, model: "m", price: { free: true } }, { context });
  expect(await context.db.select().from(db.modelPrices)).toHaveLength(1);
  await call(router.harnesses.update, { ...model, id, kind: "openai", apiKey: "k" }, { context });
  expect(await context.db.select().from(db.modelPrices)).toEqual([]);
  const tool = await call(router.tools.create, { name: "Mail", url: NOWHERE, transport: "streamable-http", headers: { "x-key": "k" } }, { context });
  await call(router.tools.update, { id: tool.id, auth: "none" }, { context });
  expect((await exported(context)).secrets.filter((s) => s.field === "header")).toEqual([]);
});

test("a page's approval that asks a built-in team is refused at that team's place, and one that asks a team people made is kept", () => {
  const known = { isBuiltin: (id: string) => id === "team_managers" } as unknown as Parameters<NonNullable<typeof PRODUCT.pages.approvals>>[1];
  const page = (teams: string[]) =>
    ({
      approvals: [{ code: "", powers: { askApproval: { to: [], teams } } }],
    }) as unknown as Parameters<NonNullable<typeof PRODUCT.pages.approvals>>[0];
  expect(PRODUCT.pages.approvals!(page(["team_ops", "team_managers"]), known)).toEqual({ at: "approvals.0.powers.askApproval.teams.1" });
  expect(PRODUCT.pages.approvals!(page(["team_ops"]), known)?.at ?? "").not.toMatch(/teams/);
});

test("a team's archive record that gives Admins a permission row, or puts someone in Managers or Members, is refused", () => {
  const team = { builtin: null, memberIds: [], permissions: [] } as unknown as Parameters<NonNullable<typeof PRODUCT.teams.permissions>>[0];
  expect(PRODUCT.teams.permissions!({ ...team, builtin: "admins", permissions: ["audit"] }, undefined as never)).toEqual({ at: "permissions" });
  expect(PRODUCT.teams.permissions!({ ...team, permissions: ["audit"] }, undefined as never)).toBeUndefined();
  for (const builtin of ["managers", "members"] as const)
    expect(PRODUCT.teams.members!({ ...team, builtin, memberIds: ["p2"] }, undefined as never)).toEqual({ at: "memberIds" });
  expect(PRODUCT.teams.members!({ ...team, builtin: "admins", memberIds: ["p2"] }, undefined as never)).toBeUndefined();
  expect(PRODUCT.teams.members!({ ...team, memberIds: ["p2"] }, undefined as never)).toBeUndefined();
});
