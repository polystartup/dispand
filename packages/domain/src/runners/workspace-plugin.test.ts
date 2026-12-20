import { createHash } from "node:crypto";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import {
  audit,
  harnesses,
  marketplaces,
  plugins,
  runners,
  runs,
  skillFiles,
  skillFileUpstream,
  skillPackages,
  skills,
  user,
  organizations,
  workspaces,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { packageForRunner } from "../skills/runner-access.ts";
import { jobIdentity, liveSession, ownerContext } from "./test-support.ts";

async function setup() {
  const context = await ownerContext();
  await context.db.insert(runners).values({ id: "runner_1", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "Workstation" });
  await context.db.insert(harnesses).values({
    id: "harness_1",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Review",
    runnerId: "runner_1",
    kind: "codex",
    permissionMode: "default",
  });
  const request = vi.spyOn(context.hub, "plugins").mockImplementation(async (_id, request) => ({
    type: "plugin.replied",
    requestId: request.requestId,
    report: { revision: "preview123", blocked: false, changes: [] },
  }));
  return { context, request };
}

async function pluginFixture(context: Awaited<ReturnType<typeof ownerContext>>) {
  await context.db
    .insert(marketplaces)
    .values({ id: "market_1", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "Team", url: "https://example.com/team.git" });
  await context.db.insert(plugins).values({
    id: "plugin_1",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "A friendly display name",
    description: "Reviews",
    marketplaceId: "market_1",
    entryName: "review-tools",
    nativeRoot: ".",
    url: "https://example.com/review.git",
    sha: "a".repeat(40),
    components: { skills: [], mcpServers: [], agents: [] },
  });
  await context.db.insert(skillPackages).values({
    id: "skillpkg_plugin",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "review-tools",
    description: "Reviews",
    pluginId: "plugin_1",
  });
}

/** The fixture plugin's native source, as `workspaceSkills` lists it: what an install carries. */
const listed = createHash("sha256")
  .update(JSON.stringify(["https://example.com/review", "a".repeat(40), "review-tools"]))
  .digest("hex");
const base = { harnessIds: ["harness_1"], resource: { kind: "plugin" as const, id: "plugin_1" }, action: "add" as const, dryRun: true, sourceKey: listed };

test("workspace native installation derives pinned source and stable identity from owned records", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await call(router.runners.workspacePlugin, base, { context });
  expect(request.mock.calls[0]![0]).toBe("runner_1");
  expect(request.mock.calls[1]![1].operation).toEqual({
    action: "add",
    name: "dispand-plugin_1",
    targets: ["codex"],
    source: "https://example.com/review.git",
    sourceRef: "a".repeat(40),
    plugin: "review-tools",
    dryRun: true,
  });
  await context.db.update(plugins).set({ name: "Renamed display name" }).where(eq(plugins.id, "plugin_1"));
  await call(router.runners.workspacePlugin, { ...base, dryRun: false, revision: "preview123" }, { context });
  expect(request.mock.calls[3]![1].operation).toMatchObject({
    name: "dispand-plugin_1",
    plugin: "review-tools",
    sourceRef: "a".repeat(40),
    revision: "preview123",
  });
  const inventory = await call(router.runners.workspaceSkills, undefined, { context });
  expect(inventory).toHaveLength(1);
  expect(inventory[0]).toMatchObject({
    name: "Renamed display name",
    resource: { kind: "plugin", id: "plugin_1" },
    nativeName: "dispand-plugin_1",
    sourceKey: createHash("sha256")
      .update(JSON.stringify(["https://example.com/review", "a".repeat(40), "review-tools"]))
      .digest("hex"),
  });
  await expect(call(router.runners.workspacePlugin, { ...base, resource: { kind: "skill", id: "skillpkg_plugin" } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: expect.stringContaining("whole native plugin"),
  });
  expect(request).toHaveBeenCalledTimes(4);
});

test("standalone skills can install before an agent uses them; session fallback tracks exact content", async () => {
  const { context, request } = await setup();
  const fields = { name: "writing", description: "Write clearly", instructions: "Use plain words", requiredToolIds: [] };
  const { packageId } = await call(
    router.skills.create,
    { ...fields, files: [{ path: "notes.txt", base64: Buffer.from("Notes").toString("base64") }] },
    { context },
  );
  const resource = { kind: "skill" as const, id: packageId };
  const [before] = await call(router.runners.workspaceSkills, undefined, { context });
  await call(router.runners.workspacePlugin, { ...base, resource, sourceKey: before!.sourceKey }, { context });
  expect(request.mock.calls[1]![1].operation).toMatchObject({
    action: "add-workspace",
    name: `dispand-${packageId}`,
    targets: ["codex"],
    files: expect.arrayContaining([{ path: "writing/notes.txt", base64: Buffer.from("Notes").toString("base64") }]),
  });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: "harness_1", systemPrompt: "", skillPackageIds: [packageId] }, { context });
  const session = await liveSession(context.db, context, "runner_1", agent.id);
  expect(await packageForRunner(context.db, "runner_1", packageId, session)).toMatchObject({ nativePlugin: before!.nativeName, nativeKey: before!.sourceKey });
  await call(router.skills.update, { ...fields, packageId, instructions: "Updated instructions" }, { context });
  const [after] = await call(router.runners.workspaceSkills, undefined, { context });
  expect(after!.nativeName).toBe(before!.nativeName);
  expect(after!.sourceKey).not.toBe(before!.sourceKey);
  // Edited since it was listed: installing what was listed is refused, and reaches no runner.
  const sent = request.mock.calls.length;
  await expect(
    call(router.runners.workspacePlugin, { ...base, resource, sourceKey: before!.sourceKey, dryRun: false, revision: "preview123" }, { context }),
  ).rejects.toMatchObject({ code: "CONFLICT", data: { key: "plugins.install.changed" } });
  expect(request).toHaveBeenCalledTimes(sent);
  await call(router.runners.workspacePlugin, { ...base, resource, action: "remove" }, { context });
  expect(request.mock.calls.at(-1)![1].operation).toEqual({ action: "remove", name: `dispand-${packageId}`, targets: ["codex"], dryRun: true });
  expect((await call(router.skills.get, { packageId }, { context })).instructions).toBe("Updated instructions\n");
});

test("native workspace APIs reject foreign records, unreviewed apply, jobs and unsupported sources", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  // Started while the install has one workspace: making it goes through procedures that still need that.
  const job = await jobIdentity(context);
  // These are no Job's tools (NOT_TOOLS); a Job a schedule fired has no person's manager right to reach them.
  await context.db
    .update(runs)
    .set({ cause: { kind: "schedule", scheduledFor: new Date().toISOString(), depth: 0 } })
    .where(eq(runs.id, job.runId));
  const jobContext = { ...context, job };
  await context.db.insert(user).values({ id: "other", name: "Other", email: "other@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(skillPackages).values({ id: "foreign", ownerId: "other", workspaceId: "ws_other", name: "writing", description: "Private" });
  await expect(call(router.runners.workspacePlugin, { ...base, resource: { kind: "skill", id: "foreign" } }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(call(router.runners.workspacePlugin, { ...base, harnessIds: ["unknown"] }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.workspacePlugin, { ...base, dryRun: false }, { context })).rejects.toThrow();
  await expect(call(router.runners.workspacePlugin, base, { context: jobContext })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workspace.managerOnly" },
  });
  await expect(call(router.runners.workspaceSkills, undefined, { context: jobContext })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workspace.managerOnly" },
  });
  await expect(call(router.runners.plugins, { runnerId: "runner_1", operation: { action: "list" } }, { context: jobContext })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workspace.managerOnly" },
  });
  await context.db.update(plugins).set({ url: "file:///private/source" }).where(eq(plugins.id, "plugin_1"));
  await expect(call(router.runners.workspacePlugin, base, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(request).not.toHaveBeenCalled();
});

test("an install whose plugin moved since its review is refused as changed, and the runner gets no add", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  const [item] = await call(router.runners.workspaceSkills, undefined, { context });
  const preview = await call(router.runners.workspacePlugin, { ...base, sourceKey: item!.sourceKey }, { context });
  // Another manager updates the plugin between the preview and the confirmation.
  await context.db
    .update(plugins)
    .set({ sha: "b".repeat(40) })
    .where(eq(plugins.id, "plugin_1"));
  request.mockClear();
  const confirm = { ...base, sourceKey: item!.sourceKey, dryRun: false, revision: preview.revision! };
  await expect(call(router.runners.workspacePlugin, confirm, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "plugins.install.changed" },
  });
  await expect(call(router.runners.workspacePlugin, { ...base, sourceKey: item!.sourceKey }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(request).not.toHaveBeenCalled();
  // Unchanged, the same confirmation installs the commit reviewed.
  await context.db
    .update(plugins)
    .set({ sha: "a".repeat(40) })
    .where(eq(plugins.id, "plugin_1"));
  await call(router.runners.workspacePlugin, confirm, { context });
  expect(request.mock.calls.at(-1)![1].operation).toMatchObject({ action: "add", sourceRef: "a".repeat(40), revision: "preview123", dryRun: false });
  // An install that doesn't say what was reviewed applies nothing.
  request.mockClear();
  await expect(call(router.runners.workspacePlugin, { ...confirm, sourceKey: undefined }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(request).not.toHaveBeenCalled();
});

test("uninstall reuses a differently named Skillshare binding only by the verified workspace source", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  const [item] = await call(router.runners.workspaceSkills, undefined, { context });
  let enabled = true;
  request.mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report:
      req.operation.action === "list"
        ? {
            packages: [
              { name: "display-name-collision", sourceKey: "different-source", harness: "codex", installed: true, enabled: true, pending: false },
              { name: "already-managed", sourceKey: item!.sourceKey, harness: "codex", installed: true, enabled, pending: false },
            ],
          }
        : { revision: "preview123", blocked: false, changes: [] },
  }));
  const existing = await call(router.runners.workspacePlugin, base, { context });
  expect(existing.results).toEqual([{ name: "already-managed", harness: "codex", status: "already_installed" }]);
  expect(request).toHaveBeenCalledTimes(1);
  enabled = false;
  const blocked = await call(router.runners.workspacePlugin, base, { context });
  expect(blocked).toMatchObject({ blocked: true });
  expect(blocked).not.toHaveProperty("error");
  expect(request).toHaveBeenCalledTimes(2);
  enabled = true;
  await call(router.runners.workspacePlugin, { ...base, action: "remove" }, { context });
  expect(request.mock.calls.at(-1)![1].operation).toEqual({ action: "remove", name: "already-managed", targets: ["codex"], dryRun: true });
});

test("unverified imports cannot select a native plugin", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  for (const nativeRoot of [null, "", "../review", "/private"]) {
    await context.db.update(plugins).set({ nativeRoot }).where(eq(plugins.id, "plugin_1"));
    await expect(call(router.runners.workspacePlugin, base, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const inventory = await call(router.runners.workspaceSkills, undefined, { context });
    expect(inventory[0]!.sourceKey).toBeUndefined();
  }
  expect(request).not.toHaveBeenCalled();
});

async function secondHarness(context: Awaited<ReturnType<typeof ownerContext>>, runnerId = "runner_1") {
  await context.db.insert(harnesses).values({
    id: "harness_2",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Claude",
    runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
}

test("selected harnesses on one runner share one native operation and preserve per-target outcomes", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await secondHarness(context);
  request.mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report:
      req.operation.action === "list"
        ? {}
        : {
            error: "One target failed",
            results: [
              { name: "dispand-plugin_1", harness: "codex", status: "installed" },
              { name: "dispand-plugin_1", harness: "claude-code", status: "failed" },
            ],
          },
  }));
  const report = await call(
    router.runners.workspacePlugin,
    { ...base, harnessIds: ["harness_2", "harness_1"], dryRun: false, revision: "preview123" },
    { context },
  );
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]![1].operation).toMatchObject({
    action: "add",
    targets: ["codex", "claude-code"],
    revision: "preview123",
    sourceRef: "a".repeat(40),
  });
  expect(report).toEqual({
    error: "One target failed",
    results: [
      { name: "dispand-plugin_1", harness: "codex", status: "installed" },
      { name: "dispand-plugin_1", harness: "claude-code", status: "failed" },
    ],
  });
});

test("a grouped install skips verified native bindings while installing the remaining target", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await secondHarness(context);
  const [item] = await call(router.runners.workspaceSkills, undefined, { context });
  const installed = { name: "existing", sourceKey: item!.sourceKey, harness: "codex" as const, installed: true, enabled: true, pending: false };
  request.mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report:
      req.operation.action === "list" ? { packages: [installed] } : { results: [{ name: "dispand-plugin_1", harness: "claude-code", status: "installed" }] },
  }));
  const report = await call(
    router.runners.workspacePlugin,
    { ...base, harnessIds: ["harness_1", "harness_2"], dryRun: false, revision: "preview123" },
    { context },
  );
  expect(request.mock.calls[1]![1].operation).toMatchObject({ targets: ["claude-code"] });
  expect(report.results).toEqual([
    { name: "existing", harness: "codex", status: "already_installed" },
    { name: "dispand-plugin_1", harness: "claude-code", status: "installed" },
  ]);
  request.mockClear().mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report: { packages: [installed, { ...installed, harness: "claude-code" }] },
  }));
  const existing = await call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "harness_2"] }, { context });
  expect(request).toHaveBeenCalledTimes(1);
  expect(existing.results?.map((r) => r.status)).toEqual(["already_installed", "already_installed"]);
});

test("a conflicting target blocks mutation without hiding an already installed target", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await secondHarness(context);
  const [item] = await call(router.runners.workspaceSkills, undefined, { context });
  request.mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report: {
      packages: [
        { name: "dispand-plugin_1", sourceKey: item!.sourceKey, harness: "codex", installed: true, enabled: false, pending: false },
        { name: "existing", sourceKey: item!.sourceKey, harness: "claude-code", installed: true, enabled: true, pending: false },
      ],
    },
  }));
  const report = await call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "harness_2"] }, { context });
  expect(report).toMatchObject({ blocked: true, results: [{ name: "existing", harness: "claude-code", status: "already_installed" }] });
  expect(request).toHaveBeenCalledTimes(1);
});

test("every grouped target must be the workspace's, valid and on the same runner", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await context.db.insert(user).values({ id: "other", name: "Other", email: "other@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values({ id: "foreign_runner", workspaceId: "ws_other", ownerId: "other", name: "Other" });
  await context.db.insert(harnesses).values({
    id: "foreign_harness",
    ownerId: "other",
    workspaceId: "ws_other",
    name: "Other",
    runnerId: "foreign_runner",
    kind: "claude-code",
    permissionMode: "default",
  });
  await expect(call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "foreign_harness"] }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await context.db.insert(runners).values({ id: "runner_2", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "Second" });
  await secondHarness(context, "runner_2");
  await expect(call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "harness_2"] }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "harness_1"] }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(call(router.runners.workspacePlugin, { ...base, harnessIds: ["harness_1", "harness_2"], action: "remove" }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(request).not.toHaveBeenCalled();
});

test("subfolder workspace plugins send their imported folder and retain distinct source identity", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await context.db.update(plugins).set({ nativeRoot: "plugin" }).where(eq(plugins.id, "plugin_1"));
  const inventory = await call(router.runners.workspaceSkills, undefined, { context });
  await call(router.runners.workspacePlugin, { ...base, sourceKey: inventory[0]!.sourceKey }, { context });
  expect(request.mock.calls[1]![1].operation).toMatchObject({ action: "add", sourcePath: "plugin", sourceRef: "a".repeat(40), plugin: "review-tools" });
  expect(inventory[0]).toMatchObject({
    unavailable: null,
    sourceKey: createHash("sha256")
      .update(JSON.stringify(["https://example.com/review", "a".repeat(40), "review-tools", "plugin"]))
      .digest("hex"),
  });
});

test("a plugin's skill its owner changed is sent to a session as it is in the workspace, not taken from the native install", async () => {
  const { context } = await setup();
  await pluginFixture(context);
  const md = Buffer.from("---\nname: review\ndescription: Reviews.\n---\n\nReview.\n");
  await context.db.insert(skills).values({ id: "skill_1", packageId: "skillpkg_plugin", name: "review", description: "Reviews." });
  await context.db.insert(skillFiles).values({ packageId: "skillpkg_plugin", path: "review/SKILL.md", content: md });
  await context.db.insert(skillFileUpstream).values({ packageId: "skillpkg_plugin", path: "review/SKILL.md", content: md });
  const agent = await call(
    router.agents.create,
    { name: "Reviewer", harnessId: "harness_1", systemPrompt: "", skillPackageIds: ["skillpkg_plugin"] },
    { context },
  );
  const session = await liveSession(context.db, context, "runner_1", agent.id);
  // Untouched, it is the native install's content: the runner may use that one.
  expect(await packageForRunner(context.db, "runner_1", "skillpkg_plugin", session)).toMatchObject({
    nativePlugin: "dispand-plugin_1",
    nativeKey: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  await call(router.skills.setFile, { packageId: "skillpkg_plugin", path: "review/notes.md", base64: Buffer.from("Mine.").toString("base64") }, { context });
  const changed = await packageForRunner(context.db, "runner_1", "skillpkg_plugin", session);
  expect(changed).not.toHaveProperty("nativeKey");
  if (!changed || changed === "unsteered") throw new Error("the package was refused");
  expect(changed.files.map((f) => f.path).sort()).toEqual(["review/SKILL.md", "review/notes.md"]);
  // Malformed base64 is refused, never stored as an empty file.
  await expect(call(router.skills.setFile, { packageId: "skillpkg_plugin", path: "review/notes.md", base64: "!!!!" }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("a native removal records the runner and CLI as declined, and a native install there clears it", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await context.db.update(plugins).set({ nativeWanted: true }).where(eq(plugins.id, "plugin_1"));
  let bound = true;
  request.mockImplementation(async (_id, req) => ({
    type: "plugin.replied",
    requestId: req.requestId,
    report:
      req.operation.action === "list"
        ? { packages: bound ? [{ name: "dispand-plugin_1", sourceKey: listed, harness: "codex", installed: true, enabled: true, pending: false }] : [] }
        : {
            revision: "preview123",
            results: [{ name: "dispand-plugin_1", harness: "codex", status: req.operation.action === "remove" ? "removed" : "installed" }],
          },
  }));
  const declined = async () => (await call(router.runners.workspaceSkills, undefined, { context }))[0]!.nativeDeclined;
  // The preference's Audit rows: the runner and the harness, by id.
  const rows = async () =>
    (await context.db.select({ action: audit.action, resourceId: audit.resourceId, details: audit.details }).from(audit).orderBy(audit.id)).filter((r) =>
      r.action.startsWith("plugin.nativeDecline"),
    );
  const row = (action: string) => ({ action, resourceId: "plugin_1", details: { runnerId: "runner_1", harnessId: "harness_1" } });
  const remove = { ...base, action: "remove" as const };
  // A preview changes nothing.
  await call(router.runners.workspacePlugin, remove, { context });
  expect(await declined()).toEqual([]);
  // An update's removal, before it installs again, is no choice.
  await call(router.runners.workspacePlugin, { ...remove, dryRun: false, revision: "preview123", remember: false }, { context });
  expect(await declined()).toEqual([]);
  expect(await rows()).toEqual([]);
  await call(router.runners.workspacePlugin, { ...remove, dryRun: false, revision: "preview123" }, { context });
  expect(await declined()).toEqual([{ runnerId: "runner_1", kind: "codex" }]);
  expect(await rows()).toEqual([row("plugin.nativeDeclined")]);
  bound = false;
  await call(router.runners.workspacePlugin, { ...base, dryRun: false, revision: "preview123" }, { context });
  expect(await declined()).toEqual([]);
  expect(await rows()).toEqual([row("plugin.nativeDeclined"), row("plugin.nativeDeclineCleared")]);
  // Installed again where nothing was declined: no change, no row.
  await call(router.runners.workspacePlugin, { ...base, dryRun: false, revision: "preview123" }, { context });
  expect(await rows()).toHaveLength(2);
});

test("a community plugin or skill is never installed natively, where every unsteered session of that CLI would load it; one installed before can be removed", async () => {
  const { context, request } = await setup();
  await pluginFixture(context);
  await context.db.update(plugins).set({ community: true });
  // Its plugin uninstalled, the package stays its owner's, and marked.
  await context.db
    .insert(skillPackages)
    .values({ id: "skillpkg_1", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "review-code", description: "", community: true });
  const items = await call(router.runners.workspaceSkills, undefined, { context });
  expect(items.map((i) => [i.resource.id, i.community])).toEqual([
    ["plugin_1", true],
    ["skillpkg_1", true],
  ]);
  for (const { resource, sourceKey } of items) {
    for (const apply of [{ dryRun: true }, { dryRun: false, revision: "preview123" }])
      await expect(call(router.runners.workspacePlugin, { ...base, resource, sourceKey: sourceKey!, ...apply }, { context })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        data: { key: "runners.communityNative" },
      });
  }
  expect(request).not.toHaveBeenCalled();
  await call(router.runners.workspacePlugin, { ...base, action: "remove" }, { context });
  expect(request.mock.calls.at(-1)![1].operation).toMatchObject({ action: "remove" });
});
