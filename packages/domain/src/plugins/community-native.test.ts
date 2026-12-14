import { call } from "@orpc/server";
import { type ServerToRunner, STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, directorySkills, plugins, runners, runs, skillPackages, stepRuns } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { steerByCommunity, toolingOf } from "../engine/tooling.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, ownerContext, recordingHub, runnerWithClis } from "../runners/test-support.ts";
import { nativePluginForRunner } from "./runner-servers.ts";
import { fixtureRepo, installReviewed, lawFirm, updatePlugin } from "./test-support.ts";

// A community plugin's native version (`plugins/community.ts`): the whole plugin, its skills included, whether or not any
// was imported as a package. Like a community skill, it steers the Jobs of an agent granted it, and no unsteered session gets it.

/** The law-firm plugin in a marketplace, its repository one the skill directory gave the workspace when `listed`, and an agent on a container runner. */
async function setup({ listed = true, skills = [] as string[] } = {}) {
  const context = Object.assign(await ownerContext(), { gitFileUrls: true });
  const plugin = fixtureRepo(lawFirm());
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "firms", plugins: [{ name: "law-firm", source: { source: "url", url: plugin.url } }] }),
  });
  onTestFinished(() => {
    plugin.remove();
    repo.remove();
  });
  const list = () =>
    context.db.insert(directorySkills).values({
      workspaceId: context.workspaceId,
      skillId: "acme/law-firm/case-law",
      repository: plugin.url,
      name: "case-law",
      page: "https://skills.example/acme/law-firm/case-law",
      installs: 4200,
      audits: [],
    });
  if (listed) await list();
  const { id: marketplaceId } = await call(router.marketplaces.add, { url: repo.url }, { context });
  const { pluginId } = await installReviewed(context, { marketplaceId, entryName: "law-firm", skills });
  const { runnerId } = await runnerWithClis(context);
  await context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL, clis: { claude: "2.1.248", sandboxed: true, modelKeys: ["anthropic"] } })
    .where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  await call(router.agents.setNativePlugins, { agentId: agent.id, pluginIds: [pluginId] }, { context });
  const digest = async () => (await context.db.select().from(plugins).where(eq(plugins.id, pluginId)))[0]!.nativeDigest!;
  return { context, plugin, pluginId, runnerId, agent, list, digest };
}

/** What a Job of the agent starts with, and whether it is steered. */
async function started({ context, agent }: Awaited<ReturnType<typeof setup>>) {
  const sent: ServerToRunner[] = [];
  const engine = new Engine(
    context.db,
    new CliHarnessAdapter(context.db, recordingHub(sent), context.secrets),
    undefined,
    undefined,
    undefined,
    context.secrets,
  );
  onTestFinished(() => engine.stop());
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const runId = await engine.startJob(trigger.id, context.ownerId);
  const start = await vi.waitFor(() => {
    const [found] = sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []));
    expect(found).toBeDefined();
    return found!;
  });
  const [run] = await context.db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  return { start, steered: !!run!.at, runId };
}

test("community plugins › an agent granted only the native version runs steered, with no skill imported", async () => {
  const s = await setup();
  const native = async (steeredAt: Date | null) =>
    (await toolingOf(s.context.db, { workspaceId: s.context.workspaceId, snapshot: null, steeredAt }, s.agent.id)).nativePlugins.map((p) => p.pluginId);
  expect(await native(null)).toEqual([]);
  const { start, steered } = await started(s);
  expect(start).toMatchObject({ steered: true });
  expect(steered).toBe(true);
  const rows = await s.context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "job.steered"));
  expect(rows).toEqual([{ details: { reason: "community-plugin" } }]);
});

test("community plugins › a plugin from a source the directory never gave starts unsteered, with its native version", async () => {
  const s = await setup({ listed: false });
  const { start, steered } = await started(s);
  expect(steered).toBe(false);
  expect(start).not.toHaveProperty("steered");
  expect(start.nativePlugins?.map((p) => p.pluginId)).toEqual([s.pluginId]);
});

test("community plugins › an agent with its skills too gets neither while its Job is unsteered", async () => {
  const s = await setup({ skills: ["legal-research"] });
  const tooling = (steeredAt: Date | null) => toolingOf(s.context.db, { workspaceId: s.context.workspaceId, snapshot: null, steeredAt }, s.agent.id);
  expect(await tooling(null)).toMatchObject({ skills: [], nativePlugins: [] });
  expect((await started(s)).start).toMatchObject({ steered: true });
});

test("community plugins › an update read from a repository the directory gave since marks the plugin, and its files are refused to the session already started", async () => {
  const s = await setup({ listed: false });
  const { start } = await started(s);
  const named = start.nativePlugins![0]!.digest;
  expect(await nativePluginForRunner(s.context.db, s.runnerId, s.pluginId, named)).toMatchObject({ files: expect.any(Array) });
  await s.list();
  // Marked by what was read, whoever updated it: a Job's own update leaves the native revision as it was.
  s.plugin.commit({ "README.md": "One more line.\n" });
  await updatePlugin({ ...s.context, job: await jobIdentity(s.context) }, s.pluginId);
  expect(await s.digest()).toBe(named);
  expect(await nativePluginForRunner(s.context.db, s.runnerId, s.pluginId, named)).toBe("unsteered");
  // A runner with no grant for it learns nothing.
  const other = (await runnerWithClis(s.context, "Other")).runnerId;
  expect(await nativePluginForRunner(s.context.db, other, s.pluginId, named)).toBeNull();
  expect((await started(s)).start).toMatchObject({ steered: true });
  const [listed] = await call(router.plugins.list, undefined, { context: s.context });
  // Its native version runs nowhere: no revision waits for a manager.
  expect(listed).toMatchObject({ community: true, nativeBehind: false });
});

test("community plugins › a grant with no revision kept steers too; a restricted Job, which gets no plugin, isn't steered by it", async () => {
  const s = await setup();
  await s.context.db.update(plugins).set({ nativeDigest: null }).where(eq(plugins.id, s.pluginId));
  const { start, steered, runId } = await started(s);
  expect(start).toMatchObject({ steered: true });
  expect(steered).toBe(true);
  const [run] = await s.context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, runId));
  await s.context.db
    .update(runs)
    .set({ steeredAt: null, snapshot: { ...run!.snapshot!, only: ["plugin_decide"] } })
    .where(eq(runs.id, runId));
  const [step] = await s.context.db.select({ nodeId: stepRuns.nodeId }).from(stepRuns).where(eq(stepRuns.runId, runId));
  expect(await steerByCommunity(s.context.db, runId, step!.nodeId)).toBe(false);
});

test("community plugins › approving a native revision read from a repository the directory gave since marks the plugin and its skills", async () => {
  const s = await setup({ listed: false, skills: ["legal-research"] });
  const sha = s.plugin.commit({ "README.md": "From a Job.\n" });
  await updatePlugin({ ...s.context, job: await jobIdentity(s.context) }, s.pluginId);
  const marks = async () => [
    ...(await s.context.db.select({ community: plugins.community }).from(plugins).where(eq(plugins.id, s.pluginId))),
    ...(await s.context.db.select({ community: skillPackages.community }).from(skillPackages).where(eq(skillPackages.pluginId, s.pluginId))),
  ];
  expect(await marks()).toEqual([{ community: false }, { community: false }]);
  await s.list();
  const { reviewed } = await call(router.plugins.nativePreview, { id: s.pluginId }, { context: s.context });
  await call(router.plugins.approveNative, { id: s.pluginId, sha, reviewed }, { context: s.context });
  expect(await marks()).toEqual([{ community: true }, { community: true }]);
});

test("community plugins › the install screen says it is one, and offers no native install", async () => {
  const s = await setup();
  const [row] = await s.context.db.select().from(plugins).where(eq(plugins.id, s.pluginId));
  const entry = { marketplaceId: row!.marketplaceId!, entryName: "law-firm" };
  expect(await call(router.plugins.preview, entry, { context: s.context })).toMatchObject({ community: true, nativeAvailable: false });
});
