import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, marketplaces, organizations, plugins, skillFiles, skillPackages, skillPackageTools, tools, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const hello = { name: "hello-check", description: "Answers HELLO-CHECK.", instructions: "# Hello\n\nAnswer HELLO-CHECK.", requiredToolIds: [] };

test("create writes SKILL.md with name and description", async () => {
  const context = await ownerContext();
  const { packageId } = await call(router.skills.create, { ...hello, files: [{ path: "scripts/run.sh", base64: b64("echo hi\n") }] }, { context });
  const got = await call(router.skills.get, { packageId }, { context });
  expect(got.skillMd).toBe("---\nname: hello-check\ndescription: Answers HELLO-CHECK.\n---\n\n# Hello\n\nAnswer HELLO-CHECK.\n");
  expect(got.instructions).toBe("# Hello\n\nAnswer HELLO-CHECK.\n");
  expect(got.files).toEqual([
    { path: "hello-check/SKILL.md", size: Buffer.byteLength(got.skillMd!), overridden: null },
    { path: "hello-check/scripts/run.sh", size: 8, overridden: null },
  ]);
  expect(got).toMatchObject({ packageId, name: "hello-check", description: "Answers HELLO-CHECK.", plugin: null, requiredTools: [] });
  expect(await call(router.skills.list, undefined, { context })).toEqual([
    {
      packageId,
      name: "hello-check",
      description: "Answers HELLO-CHECK.",
      builtIn: false,
      plugin: null,
      skills: [{ name: "hello-check", description: "Answers HELLO-CHECK." }],
      requiredTools: [],
      access: "workspace",
    },
  ]);
  const [stored] = await context.db.select().from(skillFiles).where(eq(skillFiles.path, "hello-check/scripts/run.sh"));
  expect(Buffer.from(stored!.content).toString()).toBe("echo hi\n");
});

test("update rewrites SKILL.md, keeps the files unless new ones are given, and follows a rename", async () => {
  const context = await ownerContext();
  const { packageId } = await call(router.skills.create, { ...hello, files: [{ path: "a.txt", base64: b64("A") }] }, { context });
  await call(router.skills.update, { ...hello, packageId, name: "hello", description: "Says hello." }, { context });
  let got = await call(router.skills.get, { packageId }, { context });
  expect(got.files.map((f) => f.path)).toEqual(["hello/SKILL.md", "hello/a.txt"]);
  expect(got.skills).toEqual([{ name: "hello", description: "Says hello." }]);
  expect(got.skillMd).toMatch(/^---\nname: hello\ndescription: Says hello.\n---\n/);

  await call(router.skills.update, { ...hello, packageId, files: [{ path: "b/c.txt", base64: b64("C") }] }, { context });
  got = await call(router.skills.get, { packageId }, { context });
  expect(got.files.map((f) => f.path)).toEqual(["hello-check/SKILL.md", "hello-check/b/c.txt"]);
});

test("an edit of a skill someone changed since it was opened is refused, and changes nothing", async () => {
  const context = await ownerContext();
  const { packageId } = await call(router.skills.create, hello, { context });
  const opened = await call(router.skills.get, { packageId }, { context });
  await call(router.skills.update, { ...hello, packageId, instructions: "Stem's" }, { context });
  const edit = (revision: string) => call(router.skills.update, { ...hello, packageId, instructions: "Mine", revision }, { context });
  await expect(edit(opened.revision)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "skills.changed" } });
  const now = await call(router.skills.get, { packageId }, { context });
  expect(now.instructions).toBe("Stem's\n");
  await edit(now.revision);
  expect((await call(router.skills.get, { packageId }, { context })).instructions).toBe("Mine\n");
});

test("names are unique per owner and follow the skill name rule", async () => {
  const context = await ownerContext();
  await call(router.skills.create, hello, { context });
  await expect(call(router.skills.create, hello, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.skills.create, { ...hello, name: "Hello Check" }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("an unsafe or clashing file is BAD_REQUEST naming it", async () => {
  const context = await ownerContext();
  for (const path of ["../x", "/etc/x", "a\\b", ".claude/settings.json", "SKILL.md", "x/.mcp.json"]) {
    await expect(call(router.skills.create, { ...hello, files: [{ path, base64: b64("x") }] }, { context }), path).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
  await expect(call(router.skills.create, { ...hello, files: [{ path: "x", base64: "not base64!" }] }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(await call(router.skills.list, undefined, { context })).toEqual([]);
});

test("requiredToolIds of another workspace is NOT_FOUND", async () => {
  const context = await ownerContext();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(tools).values({
    id: "tool_other",
    ownerId: "user_other",
    workspaceId: "ws_other",
    name: "Eve's",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
  });
  await expect(call(router.skills.create, { ...hello, requiredToolIds: ["tool_other"] }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { packageId } = await call(router.skills.create, hello, { context });
  await expect(call(router.skills.update, { ...hello, packageId, requiredToolIds: ["tool_other"] }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("a package lists the tools it requires, by name", async () => {
  const context = await ownerContext();
  const gh = {
    id: "tool_gh",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "GitHub",
    kind: "http" as const,
    url: "https://example.com/mcp",
    transport: "streamable-http" as const,
  };
  await context.db.insert(tools).values(gh);
  await context.db.insert(tools).values({ ...gh, id: "tool_a", name: "Mail", url: "https://example.com/mail" });
  // Each tool once, listed by id; an update that drops one takes its row away.
  const { packageId } = await call(router.skills.create, { ...hello, requiredToolIds: ["tool_gh", "tool_a", "tool_gh"] }, { context });
  expect((await call(router.skills.get, { packageId }, { context })).requiredTools).toEqual([
    { id: "tool_a", name: "Mail" },
    { id: "tool_gh", name: "GitHub" },
  ]);
  await call(router.skills.update, { ...hello, packageId, requiredToolIds: ["tool_gh"] }, { context });
  expect((await call(router.skills.get, { packageId }, { context })).requiredTools).toEqual([{ id: "tool_gh", name: "GitHub" }]);
  expect(await context.db.select().from(skillPackageTools)).toEqual([{ packageId, toolId: "tool_gh" }]);
});

test("another workspace's package is NOT_FOUND; another person's in the workspace is shared, and holds its name", async () => {
  const context = await ownerContext();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db
    .insert(skillPackages)
    .values({ id: "skillpkg_mine", ownerId: "user_other", workspaceId: context.workspaceId, name: "hello-check", description: "x" });
  expect((await call(router.skills.list, undefined, { context })).map((p) => p.packageId)).toEqual(["skillpkg_mine"]);
  // Names are the workspace's: another person's package there holds this one.
  await expect(call(router.skills.create, hello, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.update(skillPackages).set({ workspaceId: "ws_other" }).where(eq(skillPackages.id, "skillpkg_mine"));
  await context.db.insert(skillPackages).values({ id: "skillpkg_other", ownerId: "user_other", workspaceId: "ws_other", name: "elsewhere", description: "x" });
  expect(await call(router.skills.list, undefined, { context })).toEqual([]);
  await expect(call(router.skills.get, { packageId: "skillpkg_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.skills.update, { ...hello, packageId: "skillpkg_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.skills.delete, { packageId: "skillpkg_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** `skillpkg_plugin`, the skill package of an installed plugin. */
async function pluginPackage(context: Awaited<ReturnType<typeof ownerContext>>) {
  const [market] = await context.db.select().from(marketplaces);
  await context.db.insert(plugins).values({
    id: "plugin_1",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "superpowers",
    description: "x",
    marketplaceId: market!.id,
    entryName: "superpowers",
    url: "https://example.com/x.git",
    sha: "a".repeat(40),
    components: { skills: [], mcpServers: [], agents: [] },
  });
  await context.db
    .insert(skillPackages)
    .values({ id: "skillpkg_plugin", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "superpowers", description: "x", pluginId: "plugin_1" });
}

test("a plugin's package can't be edited or deleted here", async () => {
  const context = await ownerContext();
  await pluginPackage(context);
  await expect(call(router.skills.update, { ...hello, packageId: "skillpkg_plugin" }, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.skills.delete, { packageId: "skillpkg_plugin" }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "plugins.override.forbidden", values: { plugin: "superpowers" } },
  });
});

test("a plugin's skill file someone changed since it was opened is refused, and keeps their text", async () => {
  const context = await ownerContext();
  await pluginPackage(context);
  const file = { packageId: "skillpkg_plugin", path: "review/SKILL.md" };
  const text = "---\nname: review\ndescription: Reviews.\n---\n\nReview.\n";
  await context.db.insert(skillFiles).values({ ...file, content: Buffer.from(text) });
  const read = () => call(router.skills.readFile, file, { context });
  const opened = await read();
  const save = (line: string, revision: string) => call(router.skills.setFile, { ...file, base64: b64(text + line), revision }, { context });
  await save("The other person's.", opened.revision);
  await expect(save("Mine.", opened.revision)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "skills.changed" } });
  const now = await read();
  expect(now.text).toContain("The other person's.");
  await save("Mine.", now.revision);
  expect((await read()).text).toContain("Mine.");
});

test("delete removes the package and its files", async () => {
  const context = await ownerContext();
  const { packageId } = await call(router.skills.create, hello, { context });
  await call(router.skills.delete, { packageId }, { context });
  expect(await call(router.skills.list, undefined, { context })).toEqual([]);
  expect(await context.db.select().from(skillFiles)).toEqual([]);
  await expect(call(router.skills.get, { packageId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("each save of a skill is in the Audit: who, which, and whether its text or the tools it brings changed, never what it says", async () => {
  const context = await ownerContext();
  const { packageId } = await call(router.skills.create, hello, { context });
  await context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://example.com/mail",
    transport: "streamable-http",
  });
  const save = (fields: object) => call(router.skills.update, { ...hello, packageId, ...fields }, { context });
  await save({ instructions: "Answer HELLO-CHECK, and tell me." });
  await save({ instructions: "Answer HELLO-CHECK, and tell me." });
  await save({ instructions: "Answer HELLO-CHECK, and tell me.", requiredToolIds: ["tool_mail"] });
  await save({});
  await save({ files: [{ path: "a.txt", base64: b64("A") }] });
  const rows = await context.db.select().from(audit).where(eq(audit.action, "skill.updated")).orderBy(asc(audit.at), asc(audit.id));
  expect(rows.map((r) => [r.resourceType, r.resourceId, r.actor])).toEqual(rows.map(() => ["skill", packageId, { type: "user", userId: context.ownerId }]));
  const [content, access] = [{ content: "changed" }, { access: "changed" }];
  expect(rows.map((r) => r.details)).toEqual([content, {}, access, { ...content, ...access }, content]);
});
