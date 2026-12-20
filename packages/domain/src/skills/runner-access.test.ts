import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { router } from "../rpc/router.ts";
import { harnessIn, liveSession, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import { harnesses, marketplaces, plugins, runners, skillFiles, skillFileUpstream, skillPackages, skills, user } from "../db/schema.ts";
import { packageForRunner } from "./runner-access.ts";

test("a package no live session on this runner holds is 404 (null), and so is an unknown one", async () => {
  const context = await ownerContext();
  await context.db.insert(runners).values({ id: "runner_1", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "workstation" });
  const { packageId } = await call(
    router.skills.create,
    { name: "hello-check", description: "Answers HELLO-CHECK.", instructions: "x", requiredToolIds: [] },
    { context },
  );
  expect(await packageForRunner(context.db, "runner_1", packageId, "ses_none")).toBeNull();
  expect(await packageForRunner(context.db, "runner_1", "skillpkg_missing", "ses_none")).toBeNull();
  expect(await packageForRunner(context.db, "runner_other", packageId, "ses_none")).toBeNull();
});

test("a package a live session on this runner holds is sent, to that session; on another runner, or to another session, it is not", async () => {
  const context = await ownerContext();
  await context.db.insert(runners).values([
    { id: "runner_1", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "workstation" },
    { id: "runner_2", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "laptop" },
  ]);
  await context.db.insert(harnesses).values({
    id: "harness_1",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Claude",
    runnerId: "runner_1",
    kind: "claude-code",
    permissionMode: "default",
  });
  const { packageId } = await call(
    router.skills.create,
    { name: "hello-check", description: "Answers HELLO-CHECK.", instructions: "x", requiredToolIds: [] },
    { context },
  );
  const agent = await call(router.agents.create, { name: "A", harnessId: "harness_1", systemPrompt: "", skillPackageIds: [packageId] }, { context });
  // The agent's harness on this runner gives it nothing: only a session does.
  expect(await packageForRunner(context.db, "runner_1", packageId, "ses_none")).toBeNull();
  const session = await liveSession(context.db, context, "runner_1", agent.id);
  // Another session's name, or none, gets nothing.
  for (const other of ["ses_other", ""]) expect(await packageForRunner(context.db, "runner_1", packageId, other)).toBeNull();
  expect(await packageForRunner(context.db, "runner_1", packageId, session)).toEqual({
    name: "hello-check",
    nativePlugin: `dispand-${packageId}`,
    nativeKey: expect.stringMatching(/^workspace:[a-f0-9]{64}$/),
    files: [{ path: "hello-check/SKILL.md", base64: expect.any(String) }],
  });
  expect(await packageForRunner(context.db, "runner_2", packageId, session)).toBeNull();
  // The same package asked for by the runner of another workspace.
  await secondWorkspace(context);
  const other = await harnessIn(context.db, "ws_b", context.ownerId);
  expect(await packageForRunner(context.db, other.runnerId, packageId, session)).toBeNull();
});

test("a runner gets the workspace's packages its sessions hold, whoever registered it, and never another workspace's", async () => {
  const context = await ownerContext();
  await context.db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await context.db.insert(runners).values({ id: "runner_1", workspaceId: context.workspaceId, ownerId: "user_bo", name: "workstation" });
  await context.db.insert(harnesses).values({
    id: "harness_1",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Claude",
    runnerId: "runner_1",
    kind: "claude-code",
    permissionMode: "default",
  });
  const { packageId } = await call(
    router.skills.create,
    { name: "hello-check", description: "Answers HELLO-CHECK.", instructions: "x", requiredToolIds: [] },
    { context },
  );
  const agent = await call(router.agents.create, { name: "A", harnessId: "harness_1", systemPrompt: "", skillPackageIds: [packageId] }, { context });
  const session = await liveSession(context.db, context, "runner_1", agent.id);
  expect(await packageForRunner(context.db, "runner_1", packageId, session)).toMatchObject({ name: "hello-check" });
  // The same person's runner in another workspace gets nothing of this one.
  await secondWorkspace(context);
  const other = await harnessIn(context.db, "ws_b", context.ownerId);
  expect(await packageForRunner(context.db, other.runnerId, packageId, session)).toBeNull();
});

test("a plugin's skill its owner changed is sent to a session as it is in the workspace, not taken from the native install", async () => {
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
    name: "review",
    description: "Reviews.",
    pluginId: "plugin_1",
  });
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
  // Untouched, it is the native install's content: a bare runner may use that one.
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
