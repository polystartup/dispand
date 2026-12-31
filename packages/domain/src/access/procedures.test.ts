import { call } from "@orpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  accessGrants,
  agentConsults,
  agents,
  audit,
  harnesses,
  plugins,
  runners,
  teamMembers,
  teamPermissions,
  teams,
  triggers,
  workspaceMembers,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { checked, previewOf } from "./test-support.ts";
import { harnessIn, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { versionOf } from "./items.ts";
import { SETTINGS_OF } from "./procedures.ts";

// "Who has access" on an item: read by whoever may open it, previewed without being kept, changed only by whoever manages
// its access, and refused, with nothing written, when someone it lets in can't open what it uses.

async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const pat = await personContext(owner, "pat", "member");
  const sam = await personContext(owner, "sam", "member");
  const rae = await personContext(owner, "rae", "reader");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  let n = 0;
  const agent = async (ownerId: string, access: "private" | "workspace") => {
    const id = `agent_${++n}`;
    await db.insert(agents).values({ id, workspaceId, ownerId, name: `Agent ${n}`, harnessId, systemPrompt: "", access });
    return id;
  };
  const read = (context: typeof pat, id: string) => call(router.access.get, { kind: "agent", id }, { context });
  return { owner, pat, sam, rae, agent, read };
}

/** Lets `set` give agents Custom, for this test alone. */
async function settable(db: Awaited<ReturnType<typeof ownerContext>>["db"]) {
  // Put back as the schema has it, whatever its values: read before it is lifted.
  const { rows: check } = (await db.execute(
    sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'agents_access_check'`,
  )) as unknown as {
    rows: { def: string }[];
  };
  await db.execute(sql`alter table agents drop constraint if exists agents_access_check`);
  const before = SETTINGS_OF.agent;
  SETTINGS_OF.agent = ["private", "workspace", "custom"];
  onTestFinished(async () => {
    SETTINGS_OF.agent = before;
    // For the tests after this one: its rows first, since the check must hold for every row.
    await db.execute(sql`update agents set access = 'workspace' where access not in ('private', 'workspace')`);
    await db.execute(sql`alter table agents drop constraint if exists agents_access_check`);
    await db.execute(sql.raw(`alter table agents add constraint agents_access_check ${check[0]!.def}`));
  });
}

const missing = { code: "NOT_FOUND", data: { key: "access.notFound" } };

test("access › an item is read by whoever may open it, its list and who manages it; anyone else is told it doesn't exist", async () => {
  const s = await setup();
  const open = await s.agent("pat", "workspace");
  const theirs = await s.agent("pat", "private");
  const seen = await s.read(s.pat, open);
  expect(seen).toMatchObject({
    name: "Agent 1",
    owner: { userId: "pat", name: "pat" },
    access: "workspace",
    gives: "edit",
    settings: ["private", "workspace", "custom"],
    grants: [],
    manage: true,
    you: "pat",
  });
  expect(seen.version).toEqual(expect.any(String));
  expect(await s.read(s.sam, open)).toMatchObject({ manage: false, you: "sam" });
  expect(await s.read(s.pat, theirs)).toMatchObject({ access: "private", manage: true });
  // Someone else's private agent, one of no such id, and one of a kind the dialog doesn't serve read alike.
  await expect(s.read(s.sam, theirs)).rejects.toMatchObject(missing);
  await expect(s.read(s.sam, "agent_none")).rejects.toMatchObject(missing);
  await expect(call(router.access.get, { kind: "table", id: open }, { context: s.pat })).rejects.toMatchObject(missing);
});

test("access › the directory names everyone who can open the workspace and the teams every member sees, never an e-mail", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  await db.insert(teams).values({ id: "team_fin", workspaceId, name: "Finance" });
  await db.insert(teamMembers).values([
    { teamId: "team_fin", userId: "pat" },
    { teamId: "team_fin", userId: "rae" },
  ]);
  const listed = await call(router.access.directory, undefined, { context: s.sam });
  expect(listed.people.map((p) => [p.userId, p.readOnly]).sort()).toEqual(
    [
      [s.owner.ownerId, false],
      ["pat", false],
      ["rae", true],
      ["sam", false],
    ].sort(),
  );
  expect(JSON.stringify(listed)).not.toContain("@example.com");
  const shown = await call(router.workspace.teams, undefined, { context: s.sam });
  expect(listed.teams).toEqual(shown.map((t) => ({ teamId: t.id, name: t.name, people: t.people.map((p) => p.userId) })));
});

test("access › a preview says who would lose the item and what would stop for them, and keeps nothing", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const consulted = await s.agent("pat", "workspace");
  const asker = await s.agent("sam", "workspace");
  await s.owner.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, asker));
  await s.owner.db.insert(agentConsults).values({ agentId: asker, consultedId: consulted });
  const before = await s.read(s.pat, consulted);
  const tried = await previewOf(s.pat, { kind: "agent", id: consulted, access: "private", grants: [] });
  expect(tried.losing).toEqual({ names: expect.arrayContaining(["rae", "sam"]), others: 0 });
  expect(tried.losing.names).toHaveLength(3);
  expect(tried).toMatchObject({ using: { names: ["Agent 2"], restricted: 0 }, stopChanging: 0, selfLosesManage: false });
  expect(await s.read(s.pat, consulted)).toEqual(before);
  // What uses it is counted, never named, for whoever can't open that.
  await s.owner.db.update(agents).set({ access: "private" }).where(eq(agents.id, asker));
  const hidden = await previewOf(s.pat, { kind: "agent", id: consulted, access: "private", grants: [] });
  expect(hidden.using).toEqual({ names: [], restricted: 1 });
  // Only its manager tries a change: Sam may open it, and is refused before anything is written.
  await expect(call(router.access.preview, { kind: "agent", id: consulted, access: "private", grants: [] }, { context: s.sam })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "access.notManager" },
  });
});

test("access › Stem, a plugin's agent and a chat's trigger take no Custom; of a plugin's, the refusal says why", async () => {
  const s = await setup();
  const { db, workspaceId, ownerId } = s.owner;
  const stem = await s.agent(ownerId, "workspace");
  await db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, stem));
  const components = { skills: [], mcpServers: [], agents: [] };
  await db
    .insert(plugins)
    .values({ id: "plugin_1", ownerId, workspaceId, name: "Acme", description: "", sha: "a".repeat(40), components, definitions: {} as never });
  const ofPlugin = await s.agent(ownerId, "workspace");
  await db.update(agents).set({ pluginId: "plugin_1" }).where(eq(agents.id, ofPlugin));
  const custom = (kind: "agent" | "trigger", id: string) => call(router.access.preview, { kind, id, access: "custom", grants: [] }, { context: s.owner });
  expect([(await s.read(s.owner, stem)).settings, (await s.read(s.owner, ofPlugin)).settings]).toEqual([["workspace"], ["workspace"]]);
  await expect(custom("agent", stem)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "access.fixed" } });
  await expect(custom("agent", ofPlugin)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "access.pluginAgent" } });
  expect((await s.read(s.owner, ofPlugin)).fromPlugin).toBe(true);
  const open = await s.agent("pat", "workspace");
  const chat = {
    agentId: open,
    ownerId: "pat",
    name: "Chat",
    instructions: "",
    kind: "manual" as const,
    config: { kind: "manual" as const, placement: "chat" as const },
  };
  const [made] = await db
    .insert(triggers)
    .values({ id: "trigger_chat", ...chat })
    .returning();
  await expect(custom("trigger", made!.id)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "access.fixed" } });
});

test("access › a change takes Manage and the version its check gave; one checked before a change is told it changed", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const id = await s.agent("pat", "private");
  expect((await s.read(s.pat, id)).settings).toEqual(["private", "workspace", "custom"]);
  const custom = { kind: "agent" as const, id, access: "custom" as const, grants: [{ subject: { userId: "sam" }, level: "edit" as const }] };
  const first = await checked(s.pat, { ...custom, grants: [] });
  const saved = await call(router.access.set, await checked(s.pat, custom), { context: s.pat });
  expect(saved).toEqual({ version: expect.any(String) });
  expect(await s.read(s.sam, id)).toMatchObject({ access: "custom", grants: custom.grants, manage: false });
  // Sam may edit it, not change who has access to it.
  await expect(call(router.access.set, { ...custom, version: (saved as { version: string }).version }, { context: s.sam })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "access.notManager" },
  });
  expect(await call(router.access.set, first, { context: s.pat })).toEqual({ changed: true });
  // A save of another change than the one checked is refused alike.
  expect(await call(router.access.set, { ...(await checked(s.pat, custom)), access: "private" }, { context: s.pat })).toEqual({ changed: true });
  expect((await s.read(s.pat, id)).grants).toEqual(custom.grants);
});

test("access › a list names a person, a team and everyone; an owner gone counts as the organization's owner, who may take it over", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const { db, workspaceId } = s.owner;
  await db.insert(teams).values({ id: "team_fin", workspaceId, name: "Finance" });
  const id = await s.agent("pat", "workspace");
  const grants = [
    { subject: { everyone: true as const }, level: "view" as const },
    { subject: { teamId: "team_fin" }, level: "edit" as const },
    { subject: { userId: "sam" }, level: "manage" as const },
  ];
  // Everyone could open it already: the save lets nobody in.
  const saved = await call(router.access.set, await checked(s.pat, { kind: "agent", id, access: "custom", grants }), { context: s.pat });
  expect(saved).toEqual({ version: expect.any(String) });
  const read = (await s.read(s.pat, id)).grants;
  expect(read).toHaveLength(3);
  expect(read).toEqual(expect.arrayContaining(grants));
  // Sam manages it, and is told that made Private it is Pat's, not theirs.
  const narrowed = await previewOf(s.sam, { kind: "agent", id, access: "private", grants: [] });
  expect(narrowed).toMatchObject({ privateTo: "pat", selfLosesManage: true });
  // Whoever loses it, never its owner, who keeps it whatever the setting.
  expect(narrowed.losing.names).not.toContain("pat");
  expect(narrowed.losing.names).toContain("sam");
  // Pat leaves the workspace: the organization's owner owns it now, and takes it over.
  await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, "pat")));
  const now = await s.read(s.owner, id);
  expect(now).toMatchObject({ owner: { userId: s.owner.ownerId }, manage: true });
  const taken = await call(
    router.access.set,
    { ...(await checked(s.owner, { kind: "agent", id, access: "workspace", grants: [] })), takeOver: true },
    { context: s.owner },
  );
  expect(taken).toEqual({ version: expect.any(String) });
  expect((await db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, id)))[0]).toEqual({ ownerId: s.owner.ownerId });
  // A change that closes it to nobody says so.
  const same = await previewOf(s.owner, { kind: "agent", id, access: "workspace", grants: [] });
  expect(same).toEqual({
    kind: "agent",
    id,
    version: expect.any(String),
    losing: { names: [], others: 0 },
    using: { names: [], restricted: 0 },
    stopChanging: 0,
    selfLosesManage: false,
    privateTo: null,
    refused: null,
    notes: { opening: null },
  });
});

test("access › letting in someone who can't open what the item uses is refused, nothing written; with the way out, both save", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const consulted = await s.agent("pat", "private");
  const asker = await s.agent("pat", "private");
  await s.owner.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, asker));
  await s.owner.db.insert(agentConsults).values({ agentId: asker, consultedId: consulted });
  const toSam = [{ subject: { userId: "sam" }, level: "view" as const }];
  const askerNow = await s.read(s.pat, asker);
  const refused = await call(router.access.set, await checked(s.pat, { kind: "agent", id: asker, access: "custom", grants: toSam }), { context: s.pat });
  expect(refused).toEqual({
    refused: {
      people: { names: ["sam"], others: 0 },
      missing: [{ userId: "sam" }],
      items: [{ kind: "agent", id: consulted, name: "Agent 1", manage: true, manager: null }],
      restricted: 0,
      fit: { access: "custom", grants: [{ subject: { userId: "pat" }, level: "view" }] },
    },
  });
  expect(await s.read(s.pat, asker)).toEqual(askerNow);
  expect(await s.owner.db.select().from(accessGrants)).toEqual([]);
  // Given access to what it consults in the same save, both are kept.
  const both = await call(
    router.access.set,
    await checked(s.pat, { kind: "agent", id: asker, access: "custom", grants: toSam }, { kind: "agent", id: consulted, access: "custom", grants: toSam }),
    { context: s.pat },
  );
  expect(both).toEqual({ version: expect.any(String) });
  expect((await s.read(s.sam, asker)).access).toBe("custom");
  expect((await s.read(s.sam, consulted)).access).toBe("custom");
});

test("access › agents that consult each other are each followed once", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const [one, two] = [await s.agent("pat", "private"), await s.agent("pat", "private")];
  await s.owner.db.update(agents).set({ consultMode: "whitelist" });
  await s.owner.db.insert(agentConsults).values([
    { agentId: one, consultedId: two },
    { agentId: two, consultedId: one },
  ]);
  const refused = await call(
    router.access.set,
    await checked(s.pat, { kind: "agent", id: one, access: "custom", grants: [{ subject: { userId: "sam" }, level: "view" }] }),
    { context: s.pat },
  );
  expect(refused).toMatchObject({ refused: { items: [{ kind: "agent", id: two }] } });
});

test("access › a trigger names its agent", async () => {
  const s = await setup();
  const agent = await s.agent("pat", "workspace");
  await s.owner.db.insert(triggers).values({
    id: "trg_1",
    ownerId: "pat",
    agentId: agent,
    kind: "manual",
    name: "Start",
    instructions: "Go.",
    config: { kind: "manual", placement: "button" },
    enabled: true,
  } as never);
  expect(await call(router.access.get, { kind: "trigger", id: "trg_1" }, { context: s.sam })).toMatchObject({ name: "Start", access: "workspace" });
});

test("access › a runner or a harness: its owner shares it with the workspace only with the permission, nobody takes it over, and members never see who added it", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const { runnerId, harnessId } = await harnessIn(db, workspaceId, "pat", "harness_pat");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  for (const item of [
    { kind: "runner", id: runnerId },
    { kind: "harness", id: harnessId },
  ] as const) {
    const get = (context: typeof s.pat) => call(router.access.get, item, { context });
    const save = (context: typeof s.pat, access: "private" | "workspace", takeOver = false) =>
      checked(context, { ...item, access, grants: [] }).then((change) => call(router.access.set, { ...change, takeOver }, { context }));
    // Private: its owner alone, who reads their own name; whoever oversees sees none of it here.
    // Without the permission, nothing else is theirs to give: no choice offered.
    expect(await get(s.pat)).toMatchObject({ access: "private", owner: { userId: "pat" }, ownerHidden: false, settings: [], manage: true });
    await expect(get(s.sam)).rejects.toMatchObject(missing);
    await expect(get(s.owner)).rejects.toMatchObject(missing);
    // Shared with the workspace only by who holds the permission: a member's own stays theirs.
    await expect(save(s.pat, "workspace")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(router.access.preview, { ...item, access: "workspace", grants: [] }, { context: s.pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const table = item.kind === "runner" ? runners : harnesses;
    await db.update(table).set({ access: "workspace" }).where(eq(table.id, item.id));
    // Open to the workspace: members read it, never who added it; whoever oversees reads their name.
    expect(await get(s.sam)).toMatchObject({ access: "workspace", owner: null, ownerHidden: true });
    // Its owner may still take it back to Private.
    expect(await get(s.pat)).toMatchObject({ settings: ["private", "workspace"] });
    expect(await get(s.owner)).toMatchObject({ owner: { userId: "pat", name: "pat" } });
    // Its holder stays its owner: never taken over, even by its owner's own save.
    await expect(save(s.pat, "private", true)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "access.fixed" } });
    // Narrowed by its owner, without the permission, and in the Audit.
    expect(await save(s.pat, "private")).toEqual({ version: expect.any(String) });
    const [row] = await db.select({ access: table.access, ownerId: table.ownerId }).from(table).where(eq(table.id, item.id));
    expect(row).toEqual({ access: "private", ownerId: "pat" });
  }
  const actions = await db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(inArray(audit.action, ["workspace.runnerAccessChanged", "harness.updated"]));
  expect(actions).toEqual(
    expect.arrayContaining([
      { action: "workspace.runnerAccessChanged", details: { access: "private", runnerId } },
      { action: "harness.updated", details: { access: "private" } },
    ]),
  );
});

test("access › a model key made Private loses its key, only by someone who may manage harnesses; made Workspace, it keeps it", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  await db.insert(harnesses).values({
    id: "harness_key",
    workspaceId,
    ownerId: "pat",
    access: "workspace",
    name: "Key",
    type: "cloud",
    kind: "anthropic",
    apiKeySealed: "sealed-company-key",
  });
  const item = { kind: "harness", id: "harness_key" } as const;
  const save = (access: "private" | "workspace") =>
    checked(s.pat, { ...item, access, grants: [] }).then((change) => call(router.access.set, change, { context: s.pat }));
  const key = async () => (await db.select({ sealed: harnesses.apiKeySealed }).from(harnesses).where(eq(harnesses.id, item.id)))[0]!.sealed;
  // Without Manage harnesses its owner can't remove the workspace's key, nor so make it Private: told before saving.
  const keyStays = { code: "FORBIDDEN", data: { key: "access.keyStays" } };
  await expect(call(router.access.preview, { ...item, access: "private", grants: [] }, { context: s.pat })).rejects.toMatchObject(keyStays);
  const unchecked = { ...item, access: "private" as const, grants: [], version: (await call(router.access.get, item, { context: s.pat })).version };
  await expect(call(router.access.set, unchecked, { context: s.pat })).rejects.toMatchObject(keyStays);
  expect(await key()).toBe("sealed-company-key");
  await db.insert(teamPermissions).values({ teamId: await builtin(db, workspaceId, "members"), permission: "harnesses" });
  // Said before it is saved, in the check's version: a key added after the dialog opened is told again.
  expect(await call(router.access.preview, { ...item, access: "private", grants: [] }, { context: s.pat })).toMatchObject({
    items: [{ notes: { keyGoes: true } }],
  });
  await save("private");
  expect(await key()).toBeNull();
  // Shared again with no key, it couldn't run: its own key first.
  await expect(call(router.access.preview, { ...item, access: "workspace", grants: [] }, { context: s.pat })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "access.keyFirst" },
  });
  await db.update(harnesses).set({ apiKeySealed: "sealed-own-key" }).where(eq(harnesses.id, item.id));
  // Shared again by its owner: the key they typed stays.
  await save("workspace");
  expect(await key()).toBe("sealed-own-key");
});

test("access › a runner made Private takes its Workspace harnesses with it in the same save, and a version names nobody", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const { runnerId, harnessId } = await harnessIn(db, workspaceId, "pat", "harness_pat");
  const runner = { kind: "runner", id: runnerId } as const;
  const harness = { kind: "harness", id: harnessId } as const;
  const seen = await call(router.access.get, runner, { context: s.sam });
  // The same version whoever registered it: never a fingerprint of an id from the directory.
  expect(seen.version).toBe(versionOf("workspace", null, []));
  const alone = { ...runner, access: "private" as const, grants: [], version: seen.version };
  await expect(call(router.access.preview, { ...runner, access: "private", grants: [] }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "access.privateRunnerHarness" },
  });
  await expect(call(router.access.set, alone, { context: s.pat })).rejects.toMatchObject({ data: { key: "access.privateRunnerHarness" } });
  expect(await db.select({ access: runners.access }).from(runners).where(eq(runners.id, runnerId))).toEqual([{ access: "workspace" }]);
  const both = await checked(s.pat, { ...runner, access: "private", grants: [] }, { ...harness, access: "private", grants: [] });
  expect(await call(router.access.set, both, { context: s.pat })).toEqual({ version: expect.any(String) });
  expect(await db.select({ access: harnesses.access }).from(harnesses).where(eq(harnesses.id, harnessId))).toEqual([{ access: "private" }]);
  // Another person's Private harness on it serves nobody there: it moves first.
  await db.update(runners).set({ access: "workspace" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ ownerId: "sam" }).where(eq(harnesses.id, harnessId));
  const again = await call(router.access.get, runner, { context: s.pat });
  await expect(call(router.access.set, { ...alone, version: again.version }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "access.privateRunnerHarness" },
  });
});

test("access › Stem's harness stays open to the workspace, and a harness is made Workspace only on a Workspace runner", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const { harnessId } = await harnessIn(db, workspaceId, s.owner.ownerId, "harness_stem");
  await stemOf(s.owner, harnessId);
  const harness = { kind: "harness", id: harnessId } as const;
  const { version } = await call(router.access.get, harness, { context: s.owner });
  await expect(call(router.access.set, { ...harness, access: "private", grants: [], version }, { context: s.owner })).rejects.toMatchObject({
    data: { key: "access.stemHarness" },
  });
  // As one its rule names: any of them would leave it nothing to run on.
  const named = await harnessIn(db, workspaceId, s.owner.ownerId, "harness_named");
  await db
    .update(agents)
    .set({ modelRule: { v: 1, class: [], provider: [], billing: [], harness: [named.harnessId], effort: null } })
    .where(eq(agents.builtIn, "assistant"));
  const rule = { kind: "harness", id: named.harnessId } as const;
  const ruled = await call(router.access.get, rule, { context: s.owner });
  await expect(call(router.access.set, { ...rule, access: "private", grants: [], version: ruled.version }, { context: s.owner })).rejects.toMatchObject({
    data: { key: "access.stemHarness" },
  });
  // Its runner Private, the harness made Workspace again is refused, whoever it would let in.
  const mine = await harnessIn(db, workspaceId, s.owner.ownerId, "harness_mine");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, mine.runnerId));
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, mine.harnessId));
  const item = { kind: "harness", id: mine.harnessId } as const;
  const got = await call(router.access.get, item, { context: s.owner });
  await expect(call(router.access.set, { ...item, access: "workspace", grants: [], version: got.version }, { context: s.owner })).rejects.toMatchObject({
    data: { key: "harness.privateRunner" },
  });
});

/** The id of a built-in team of the workspace. */
async function builtin(db: Awaited<ReturnType<typeof ownerContext>>["db"], workspaceId: string, name: "admins" | "managers" | "members") {
  await ensureBuiltinTeams(db, workspaceId);
  const [row] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, name)));
  return row!.id;
}

test("access › a list names only the workspace's people and teams, each once, and no read-only person on an agent's; refused, nothing is written", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const id = await s.agent("pat", "workspace");
  const { version } = await s.read(s.pat, id);
  // Saved as the dialog saves it: with the version its check gave.
  const set = async (grants: { subject: { userId: string } | { teamId: string } | { everyone: true }; level: "view" | "edit" | "manage" }[]) =>
    call(router.access.set, await checked(s.pat, { kind: "agent", id, access: "custom", grants }), { context: s.pat });
  const refused = (key: string) => ({ code: "BAD_REQUEST", data: { key } });
  await expect(set([{ subject: { teamId: "team_nowhere" }, level: "view" }])).rejects.toMatchObject(refused("access.notOfWorkspace"));
  await expect(set([{ subject: { userId: "ghost" }, level: "view" }])).rejects.toMatchObject(refused("access.notOfWorkspace"));
  await expect(set([{ subject: { userId: "rae" }, level: "edit" }])).rejects.toMatchObject(refused("access.readOnlyNone"));
  await expect(
    set([
      { subject: { userId: "sam" }, level: "view" },
      { subject: { userId: "sam" }, level: "edit" },
    ]),
  ).rejects.toMatchObject(refused("access.namedTwice"));
  expect(await s.read(s.pat, id)).toMatchObject({ access: "workspace", grants: [], version });
  const members = await builtin(s.owner.db, s.owner.workspaceId, "members");
  expect(
    await set([
      { subject: { teamId: members }, level: "edit" },
      { subject: { userId: s.owner.ownerId }, level: "manage" },
    ]),
  ).toEqual({ version: expect.any(String) });
  expect((await s.read(s.pat, id)).grants).toHaveLength(2);
});

test("access › a refusal names only whom the directory gives: who a team of the roles lets in is counted, and the team is the way out", async () => {
  const s = await setup();
  await settable(s.owner.db);
  await personContext(s.owner, "mia", "manager");
  const consulted = await s.agent("pat", "private");
  const asker = await s.agent("pat", "private");
  await s.owner.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, asker));
  await s.owner.db.insert(agentConsults).values({ agentId: asker, consultedId: consulted });
  const managers = await builtin(s.owner.db, s.owner.workspaceId, "managers");
  const grants = [
    { subject: { teamId: managers }, level: "view" as const },
    { subject: { userId: "sam" }, level: "view" as const },
  ];
  const refused = await call(router.access.set, await checked(s.pat, { kind: "agent", id: asker, access: "custom", grants }), { context: s.pat });
  expect(refused).toMatchObject({
    refused: { people: { names: ["sam"], others: 0 }, counted: 2, missing: [{ userId: "sam" }, { teamId: managers }] },
  });
  // Mia, a manager, and the organization's owner, let in by Managers: counted, never named, in the fit neither.
  expect(JSON.stringify(refused)).not.toMatch(new RegExp(`mia|${s.owner.ownerId}`));
  // Without Sam the count is the same: naming someone says nothing of their role.
  const alone = await call(router.access.set, await checked(s.pat, { kind: "agent", id: asker, access: "custom", grants: [grants[0]!] }), { context: s.pat });
  expect(alone).toMatchObject({ refused: { people: { names: [], others: 0 }, counted: 2, missing: [{ teamId: managers }] } });
});

test("access › the directory gives the built-in teams apart, never who is in them", async () => {
  const s = await setup();
  await personContext(s.owner, "mia", "manager");
  const listed = await call(router.access.directory, undefined, { context: s.sam });
  expect(listed.builtins.map((b) => b.builtin)).toEqual(["admins", "managers", "members"]);
  expect(listed.builtins.every((b) => !("people" in b))).toBe(true);
  expect(listed.teams).toEqual([]);
});

test("access › a team a list names isn't deleted: the refusal names what its deleter may open, and whose the rest is", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const { db, workspaceId } = s.owner;
  await db.insert(teams).values({ id: "team_fin", workspaceId, name: "Finance" });
  const set = async (
    context: typeof s.pat,
    id: string,
    access: "custom" | "workspace",
    grants: { subject: { teamId: string } | { everyone: true }; level: "view" }[],
  ) => call(router.access.set, await checked(context, { kind: "agent", id, access, grants }), { context });
  const open = await s.agent("pat", "workspace");
  await set(s.pat, open, "custom", [
    { subject: { everyone: true }, level: "view" },
    { subject: { teamId: "team_fin" }, level: "view" },
  ]);
  const closed = await s.agent("sam", "workspace");
  await set(s.sam, closed, "custom", [{ subject: { teamId: "team_fin" }, level: "view" }]);
  const remove = () => call(router.workspace.deleteTeam, { id: "team_fin" }, { context: s.owner });
  const err = await remove().catch((e: unknown) => e);
  expect(err).toMatchObject({ code: "CONFLICT", data: { key: "workspace.teamInListsAndHidden", values: { items: "Agent 1" } } });
  expect(JSON.stringify(err)).not.toContain("Agent 2");
  expect((err as { data: { values: { owners: string } } }).data.values.owners).not.toBe("");
  // Off both lists, it goes.
  await set(s.pat, open, "workspace", []);
  await set(s.sam, closed, "workspace", []);
  await expect(remove()).resolves.toEqual({ id: "team_fin" });
});

test("access › a team's refusal names a trigger only to who opens its agent too: else it says whose it is", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const { db, workspaceId, ownerId } = s.owner;
  await db.insert(teams).values({ id: "team_fin", workspaceId, name: "Finance" });
  // Pat's agent, on a list without the deleter; Sam's trigger on it, on a list that names them and the team.
  const agent = await s.agent("pat", "custom" as never);
  await db.insert(triggers).values({
    id: "trg_ledger",
    ownerId: "sam",
    agentId: agent,
    kind: "manual",
    name: "Ledger close",
    instructions: "Go.",
    config: { kind: "manual", placement: "button" },
    enabled: true,
    access: "custom",
  } as never);
  await db.insert(accessGrants).values([
    { id: "grant_a", workspaceId, itemType: "agent", itemId: agent, userId: "sam", level: "edit" },
    { id: "grant_t1", workspaceId, itemType: "trigger", itemId: "trg_ledger", teamId: "team_fin", level: "view" },
    { id: "grant_t2", workspaceId, itemType: "trigger", itemId: "trg_ledger", userId: ownerId, level: "view" },
  ]);
  const err = await call(router.workspace.deleteTeam, { id: "team_fin" }, { context: s.owner }).catch((e: unknown) => e);
  expect(err).toMatchObject({ code: "CONFLICT" });
  expect(JSON.stringify(err)).not.toContain("Ledger close");
});

test("access › someone who leaves the workspace is taken off every list, and a deleted page takes its list with it", async () => {
  const s = await setup();
  await settable(s.owner.db);
  const { db, workspaceId, organizationId } = s.owner;
  const id = await s.agent("sam", "workspace");
  await call(
    router.access.set,
    { kind: "agent", id, access: "custom", grants: [{ subject: { userId: "pat" }, level: "view" }], version: (await s.read(s.sam, id)).version },
    { context: s.sam },
  );
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context: s.owner });
  expect(await db.select().from(accessGrants).where(eq(accessGrants.userId, "pat"))).toEqual([]);
  const page = await call(router.pages.create, { title: "Desk" }, { context: s.sam });
  await db.insert(accessGrants).values({ id: "grant_page", workspaceId, itemType: "page", itemId: page.id, userId: s.owner.ownerId, level: "view" });
  await call(router.pages.delete, { id: page.id }, { context: s.sam });
  expect(await db.select().from(accessGrants).where(eq(accessGrants.itemId, page.id))).toEqual([]);
});

test("access › a runner made Workspace with a mode wider than Default on it takes Manage harnesses; its registrant, Read-only, is named to nobody", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  await s.owner.db.insert(teamPermissions).values({ teamId: await builtin(db, workspaceId, "members"), permission: "runners" });
  const { runnerId, harnessId } = await harnessIn(db, workspaceId, "pat", "harness_pat");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ access: "private", permissionMode: "bypassPermissions" }).where(eq(harnesses.id, harnessId));
  const runner = { kind: "runner", id: runnerId } as const;
  const { version } = await call(router.access.get, runner, { context: s.pat });
  await expect(call(router.access.preview, { ...runner, access: "workspace", grants: [] }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "harness.modeManagers" },
  });
  await expect(call(router.access.set, { ...runner, access: "workspace", grants: [], version }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "harness.modeManagers" },
  });
  await db.update(harnesses).set({ permissionMode: "default" }).where(eq(harnesses.id, harnessId));
  const change = await checked(s.pat, { ...runner, access: "workspace", grants: [] });
  expect(await call(router.access.set, change, { context: s.pat })).toEqual({ version: expect.any(String) });
  expect(await call(router.access.get, runner, { context: s.owner })).toMatchObject({ owner: { userId: "pat" } });
  // Never the organization's owner in their place.
  await db
    .update(workspaceMembers)
    .set({ role: "reader" })
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, "pat")));
  expect(await call(router.access.get, runner, { context: s.owner })).toMatchObject({ owner: null });
});
