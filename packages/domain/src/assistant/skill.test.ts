import { call } from "@orpc/server";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { organizationMembers, runs, skillFiles, skillPackages, user, workspaces } from "../db/schema.ts";
import { ASK_USER, READ_SKILL, REQUEST_APPROVAL, SUBMIT_OUTPUTS } from "../cloud/builtins.ts";
import { fakeModel, say, use } from "../cloud/test-model.ts";
import { CliHarnessAdapter, createEngine } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { toolingOf } from "../engine/tooling.ts";
import { START_CALLS } from "../pages/use.ts";
import { PAGE_ACTS } from "../pages/acts.ts";
import { PAGE_READS } from "../pages/reads.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext, recordingHub, stemOf } from "../runners/test-support.ts";
import { packageForRunner } from "../skills/runner-access.ts";
import { PLATFORM_SKILL } from "../skills/package.ts";
import { GUIDE_SKILL } from "./guide.ts";
import { PLATFORM_SKILL_FILES, STEM_NAME, syncPlatformSkill, syncPlatformSkills } from "./skill.ts";

const text = (content: Uint8Array) => new TextDecoder().decode(content);

async function filesOf(context: Awaited<ReturnType<typeof ownerContext>>, packageId: string) {
  const rows = await context.db.select().from(skillFiles).where(eq(skillFiles.packageId, packageId));
  return Object.fromEntries(rows.map((r) => [r.path, text(r.content)]));
}

const build = Object.fromEntries(PLATFORM_SKILL_FILES.map((f) => [f.path, text(f.content)]));

async function withAssistant() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const ids = await stemOf(context, harness.id);
  const agent = await call(router.agents.get, { id: ids.agentId }, { context });
  const fields = {
    id: agent.id,
    name: agent.name,
    harnessId: agent.harnessId,
    systemPrompt: agent.systemPrompt,
    skillPackageIds: agent.skills.map((s) => s.packageId),
    toolIds: [],
  };
  return { context, runnerId, harness, ...ids, agent, fields };
}

test("the build's files are the platform skill and the user guide, and the platform skill names only tools Dispand has", () => {
  expect(Object.keys(build)).toContain(`${PLATFORM_SKILL}/SKILL.md`);
  expect(Object.keys(build)).toContain(`${GUIDE_SKILL}/SKILL.md`);
  expect(Object.keys(build).every((path) => path.startsWith(`${PLATFORM_SKILL}/`) || path.startsWith(`${GUIDE_SKILL}/`))).toBe(true);
  // A tool the skill names in code (`rows_list`) is one an agent can be given; a page's own calls are named only where its code is taught.
  const names = new Set(ALL_TOOLS.map((t) => t.name).concat([ASK_USER, REQUEST_APPROVAL, READ_SKILL, SUBMIT_OUTPUTS]));
  const pageCalls = [...START_CALLS, ...PAGE_ACTS, ...PAGE_READS].map((c) => c.name);
  const named = Object.entries(build)
    .filter(([path]) => path.startsWith(`${PLATFORM_SKILL}/`))
    .flatMap(([path, md]) => [...md.matchAll(/`([a-z]+(?:_[a-z]+)+|propose)`/g)].map((m) => ({ path, name: m[1]! })));
  expect(named.length).toBeGreaterThan(10);
  expect(named.filter(({ path, name }) => !names.has(name) && !(path.endsWith("/references/pages.md") && pageCalls.includes(name)))).toEqual([]);
});

test("the skill names the built-in agent by its shown name, never as the Assistant", () => {
  const text = Object.values(build).join("\n");
  expect(build[`${PLATFORM_SKILL}/references/concepts.md`]).toContain(`## ${STEM_NAME}\n\n${STEM_NAME} is the workspace's built-in agent`);
  expect(text).not.toMatch(/\{\{assistant\}\}|the Assistant/);
});

test("the skill says a setup is done only once it can run, and keeps credentials out of the chat", () => {
  const setup = build[`${PLATFORM_SKILL}/references/setup.md`]!;
  expect(setup).toContain("## Done means it can run");
  expect(setup).toMatch(/when `ready` is true, that it is ready[\s\S]*Never say the setup is\s+done, ready, set up or all set while a step is left/);
  expect(setup).toMatch(/Never ask for a key, a token or a password in the chat/);
  expect(setup).toContain("call `setup_readiness` first");
  // A step done on the card wakes the chat with Dispand's message (`WAKE_TEXT`), never the owner's: it stays open for it.
  expect(setup).toContain("[Dispand, not the person]");
  expect(setup).toMatch(/A step\s+never asks for a key, a token or a password/);
  expect(setup).toMatch(/the tick is their word/);
  expect(setup).toMatch(/While a step is left, keep the chat open/);
});

test("the skill has an agent that can't run yet drafted on the card, never dropped in prose", () => {
  const setup = build[`${PLATFORM_SKILL}/references/setup.md`]!;
  expect(setup).toMatch(/propose such an agent with `agents_draft`/);
  expect(setup).toMatch(/Never say in prose that you left an agent out because it needs a runner/);
  expect(setup).toMatch(/"The Clerk runs\s+now; Developer waits for a runner\."/);
});

test("the skill has Stem plan a setup's pages and build them once it is applied", () => {
  const setup = build[`${PLATFORM_SKILL}/references/setup.md`]!;
  const proposing = setup.slice(setup.indexOf("## Proposing a setup"), setup.indexOf("## Done means it can run"));
  expect(proposing).toMatch(/\*\*Pages\*\* for the people who work with the setup/);
  expect(proposing).toMatch(/name the\s+pages you plan in the setup's approval message/);
  // A page is a proposal of its own (`propose` refuses it next to other items), so it waits for the setup's tables.
  expect(proposing).toMatch(/A page is a\s+proposal of its own, made once the tables it reads exist/);
  expect(setup).toMatch(/Then build the pages you planned, each shown, proposed and approved on its own/);
  expect(build[`${PLATFORM_SKILL}/SKILL.md`]).toMatch(
    /applied, write your closing message and keep going in the same turn: show the first page[\s\S]*then the next, each approved on its own/,
  );
});

test("every setup's approval message leads with its outcome, a runner CLI's sign-in is a step, and only the card approves", () => {
  const skill = build[`${PLATFORM_SKILL}/SKILL.md`]!;
  const every = skill.slice(skill.indexOf("## Every setup"), skill.indexOf("## Working rules"));
  expect(every).toMatch(/approval message starts with what the setup does for them[\s\S]*ends with the pages you'll build next/);
  expect(every).toMatch(/Never open with a rule/);
  expect(every).toMatch(/A CLI they run there[\s\S]*give each its sign-in as a required step with `setup_steps`/);
  expect(every).toMatch(/catalog's GitHub tool[\s\S]*Ask for `gh` only when the\s+agent must clone, build or test code/);
  expect(every).toMatch(/A "yes" typed in the chat approves nothing[\s\S]*use the card's button, then propose it again/);
});

test("the skill tells Stem to give times in the owner's time zone, never in UTC", () => {
  expect(build[`${PLATFORM_SKILL}/SKILL.md`]).toMatch(/times in their own time zone[\s\S]*never in UTC/);
});

test("start writes every owner's platform skill from the build's files, and puts back what changed", async () => {
  const context = await ownerContext();
  await syncPlatformSkills(context.db);
  const [pkg] = await context.db.select().from(skillPackages).where(eq(skillPackages.ownerId, context.ownerId));
  expect(pkg).toMatchObject({ name: PLATFORM_SKILL, builtIn: true, pluginId: null });
  expect(await filesOf(context, pkg!.id)).toEqual(build);

  // A file changed, one gone, one added: the next start writes the build's files again.
  const [first, second] = PLATFORM_SKILL_FILES;
  await context.db
    .update(skillFiles)
    .set({ content: new TextEncoder().encode("old") })
    .where(eq(skillFiles.path, first!.path));
  await context.db.delete(skillFiles).where(eq(skillFiles.path, second!.path));
  await context.db.insert(skillFiles).values({ packageId: pkg!.id, path: `${PLATFORM_SKILL}/old.md`, content: new TextEncoder().encode("old") });
  expect(await syncPlatformSkill(context.db, context.workspaceId, context.ownerId)).toBe(pkg!.id);
  expect(await filesOf(context, pkg!.id)).toEqual(build);
  // Twice, and twice at once: still one package.
  await Promise.all([syncPlatformSkill(context.db, context.workspaceId, context.ownerId), syncPlatformSkill(context.db, context.workspaceId, context.ownerId)]);
  expect(await context.db.select().from(skillPackages).where(eq(skillPackages.ownerId, context.ownerId))).toHaveLength(1);
});

test("the platform skill is read-only to the owner, and its name is kept for it", async () => {
  const { context } = await withAssistant();
  const { packageId } = (await call(router.skills.list, undefined, { context })).find((p) => p.name === PLATFORM_SKILL)!;
  expect((await call(router.skills.list, undefined, { context })).find((p) => p.packageId === packageId)).toMatchObject({ builtIn: true, plugin: null });
  const fields = { name: PLATFORM_SKILL, description: "Mine.", instructions: "x", requiredToolIds: [] };
  await expect(call(router.skills.update, { packageId, ...fields }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "The platform skill is built in: it is read-only.",
  });
  await expect(call(router.skills.update, { packageId, ...fields, name: "renamed" }, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.skills.delete, { packageId }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "The platform skill is built in: it is read-only.",
  });
  await expect(call(router.skills.create, fields, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  const mine = await call(router.skills.create, { ...fields, name: "mine" }, { context });
  await expect(call(router.skills.update, { packageId: mine.packageId, ...fields }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await filesOf(context, packageId)).toEqual(build);
});

test("Stem is made with the platform skill", async () => {
  const { context, agent } = await withAssistant();
  const [pkg] = await context.db.select().from(skillPackages).where(eq(skillPackages.builtIn, true));
  expect(agent.skills).toEqual([{ packageId: pkg!.id, name: PLATFORM_SKILL }]);
});

test("Stem's Job gets the platform skill, on a runner and on a cloud harness", async () => {
  const { context, runnerId, agentId, triggerId, fields } = await withAssistant();
  const packageId = fields.skillPackageIds[0]!;

  // A runner session: its start names the package, and the runner may fetch its files.
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const engine = new Engine(context.db, new CliHarnessAdapter(context.db, hub, context.secrets), undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  await engine.startJob(triggerId, context.ownerId);
  await vi.waitFor(() => expect(sent.some((m) => m.type === "session.start")).toBe(true));
  const start = sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  expect(start.skills).toEqual([{ packageId, name: PLATFORM_SKILL }]);
  const fetched = await packageForRunner(context.db, runnerId, packageId, start.sessionId);
  if (!fetched || fetched === "unsteered") throw new Error("the package was refused");
  expect(Object.fromEntries(fetched.files.map((f) => [f.path, Buffer.from(f.base64, "base64").toString()]))).toEqual(build);

  // A cloud session: its tooling lists it.
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context },
  );
  await call(router.agents.update, { ...fields, harnessId: cloud.id }, { context });
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  expect((await toolingOf(context.db, run!, agentId)).skills).toEqual([{ packageId, name: PLATFORM_SKILL }]);
});

test("Stem on a cloud harness reads the platform skill", async () => {
  const { context, triggerId, fields } = await withAssistant();
  const path = "SKILL.md";
  const model = fakeModel(use("read_skill", { skill: PLATFORM_SKILL, path }), say("I know Dispand."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context },
  );
  await call(router.agents.update, { ...fields, harnessId: cloud.id }, { context });
  const { runId } = await call(router.jobs.start, { triggerId }, { context: { ...context, engine } });
  // Its chat has no instructions: the owner's first message is its first turn.
  await engine.sendChat(runId, "What is Dispand?");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(model.inputs[0]!.items).toEqual([{ role: "user", text: "What is Dispand?" }]);
  expect(model.inputs[0]!.system).toContain(`- ${PLATFORM_SKILL}: `);
  const read = model.inputs[1]!.items.findLast((i) => i.role === "tool");
  expect(read).toMatchObject({ result: build[`${PLATFORM_SKILL}/${path}`], isError: false });
});

test("another agent can be given the platform skill: it describes, and grants nothing", async () => {
  const { context, harness } = await withAssistant();
  const [pkg] = await context.db.select().from(skillPackages).where(eq(skillPackages.builtIn, true));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", skillPackageIds: [pkg!.id] }, { context });
  expect(clerk).toMatchObject({ bundles: [], dataTables: "all" });
  expect((await call(router.agents.get, { id: clerk.id }, { context })).skills).toEqual([{ packageId: pkg!.id, name: PLATFORM_SKILL }]);
  // And taken back.
  await call(router.agents.update, { id: clerk.id, name: "Clerk", harnessId: harness.id, systemPrompt: "", skillPackageIds: [] }, { context });
  expect((await call(router.agents.get, { id: clerk.id }, { context })).skills).toEqual([]);
});

test("the platform skill sync writes one package per workspace, none per member", async () => {
  const context = await ownerContext();
  await context.db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  await context.db.insert(user).values({ id: "member", name: "Member", email: "member@example.com" });
  await context.db.insert(organizationMembers).values({ organizationId: context.organizationId, userId: "member", role: "member" });
  await syncPlatformSkills(context.db);
  await syncPlatformSkills(context.db);
  const rows = await context.db.select({ workspaceId: skillPackages.workspaceId, ownerId: skillPackages.ownerId }).from(skillPackages);
  expect(rows.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))).toEqual(
    [
      { workspaceId: context.workspaceId, ownerId: context.ownerId },
      { workspaceId: "sibling", ownerId: context.ownerId },
    ].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)),
  );
});
