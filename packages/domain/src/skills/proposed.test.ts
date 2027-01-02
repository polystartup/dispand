import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, agentSkills, audit, messages, proposals, runs, skillFiles, skillPackages } from "../db/schema.ts";
import { markSteered } from "../engine/steering.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { handleJobMcp } from "../platform/mcp.ts";
import { proposalView } from "../platform/proposals.ts";
import { jobTokenOf } from "../platform/token.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";

// `skills_write`: an agent's skill is saved only once a person approved it, exactly as the card showed it, on every path
// a Job calls Dispand through; never over a change made since; never a built-in, plugin or community skill.

const b64 = (text: string) => Buffer.from(text).toString("base64");

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const quoting = await call(
    router.skills.create,
    {
      name: "quoting",
      description: "How to write a quote",
      instructions: "Round up.",
      files: [{ path: "terms.md", base64: b64("Net 30") }],
      requiredToolIds: [],
    },
    { context },
  );
  const other = await call(router.skills.create, { name: "other", description: "Another", instructions: "Other.", requiredToolIds: [] }, { context });
  // An agent that can't configure the workspace, holding `quoting`.
  const agent = await call(
    router.agents.create,
    { name: "Quotes", harnessId: harness.id, systemPrompt: "", skillPackageIds: [quoting.packageId] },
    { context },
  );
  const trigger = await call(
    router.triggers.create,
    { name: "Go", agentId: agent.id, instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const start = async (): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: agent.id,
  });
  const job = await start();
  const tool = (name: string, input: unknown, by = job) => callPlatformTool(context, by, name, input);
  const skill = async (name: string) => {
    const [row] = await context.db
      .select()
      .from(skillPackages)
      .where(and(eq(skillPackages.workspaceId, context.workspaceId), eq(skillPackages.name, name)));
    return row ? call(router.skills.get, { packageId: row.id }, { context }) : null;
  };
  return { context, harness, runnerId, agent, job, start, tool, skill, quoting, other };
}

const NEW = {
  kind: "create",
  name: "layout",
  description: "The quote layout",
  instructions: "Logo top left.",
  files: [{ path: "template.md", text: "# Quote" }],
};
const proposalOf = (error: string) => /proposal: "(prop_[^"]+)"/.exec(error)?.[1];

test("skills write › without configure, the call is stored for its person and saves nothing until approved, then once, as the workspace's own", async () => {
  const s = await setup();
  const asked = await s.tool("skills_write", NEW);
  expect(asked).toMatchObject({ ok: false, error: expect.stringContaining("request_approval") });
  const proposalId = proposalOf((asked as { error: string }).error)!;
  expect(await s.skill("layout")).toBeNull();
  // The card: who follows it, and that the Job read nothing from outside.
  const view = await proposalView(s.context.db, s.context.ownerId, proposalId);
  expect(view!.items[0]).toMatchObject({ tool: "skills_write", input: NEW, shown: { holders: ["Quotes"], steered: false } });

  await approveAs(s.context.db, proposalId, s.context.ownerId);
  expect(await s.tool("skills_write", NEW)).toMatchObject({ ok: true, output: { name: "layout" } });
  const saved = await s.skill("layout");
  expect(saved).toMatchObject({ builtIn: false, plugin: null, instructions: "Logo top left.\n" });
  expect(saved!.files.map((f) => f.path)).toEqual(["layout/SKILL.md", "layout/template.md"]);
  const [row] = await s.context.db.select().from(skillPackages).where(eq(skillPackages.id, saved!.packageId));
  expect(row).toMatchObject({ ownerId: s.context.ownerId, community: false });
  expect(await s.context.db.select().from(agentSkills).where(eq(agentSkills.packageId, saved!.packageId))).toEqual([
    { agentId: s.agent.id, packageId: saved!.packageId },
  ]);
  const [created] = await s.context.db
    .select({ actor: audit.actor, details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "skill.created"), eq(audit.resourceId, saved!.packageId)));
  expect(created).toEqual({ actor: { type: "job", runId: s.job.runId }, details: { skillName: "layout", files: 2 } });
  // Once: the same call asks again.
  expect(await s.tool("skills_write", { ...NEW, name: "layout-2" })).toMatchObject({ ok: false });
  expect(await s.skill("layout-2")).toBeNull();
});

test("skills write › a change shows the skill as it was and who holds it, and never overwrites a change made since", async () => {
  const s = await setup();
  const read = await s.tool("skills_read", { name: "quoting" });
  expect(read).toMatchObject({ ok: true, output: { name: "quoting", files: [{ path: "terms.md", text: "Net 30" }], holders: ["Quotes"] } });
  const change = { kind: "change", name: "quoting", description: "How to write a quote", instructions: "Never more than 10% off." };
  const ask = async () => proposalOf(((await s.tool("skills_write", change)) as { error: string }).error)!;

  const first = await ask();
  const shown = (await proposalView(s.context.db, s.context.ownerId, first))!.items[0]!.shown as { before: { files: { path: string; text: string }[] } };
  expect(shown.before.files).toEqual([
    { path: "quoting/SKILL.md", text: expect.stringContaining("Round up.") },
    { path: "quoting/terms.md", text: "Net 30" },
  ]);
  // A person edits it before the approval: approving saves nothing.
  await call(
    router.skills.update,
    { packageId: s.quoting.packageId, name: "quoting", description: "How to write a quote", instructions: "Round down.", requiredToolIds: [] },
    { context: s.context },
  );
  await approveAs(s.context.db, first, s.context.ownerId);
  expect(await s.tool("skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
  expect((await s.skill("quoting"))!.instructions).toBe("Round down.\n");

  const job = await s.start();
  const asked = await s.tool("skills_write", change, job);
  const second = proposalOf((asked as { error: string }).error)!;
  await approveAs(s.context.db, second, s.context.ownerId);
  expect(await s.tool("skills_write", change, job)).toMatchObject({ ok: true });
  const now = await s.skill("quoting");
  // Its other files stay.
  expect(now).toMatchObject({ instructions: "Never more than 10% off.\n" });
  expect(now!.files.map((f) => f.path)).toEqual(["quoting/SKILL.md", "quoting/terms.md"]);
});

test("skills write › refused before a person is asked: a skill the agent doesn't hold, a taken name, built-in, plugin and community skills", async () => {
  const s = await setup();
  const change = (name: string) => ({ kind: "change", name, description: "D", instructions: "I." });
  expect(await s.tool("skills_write", change("other"))).toMatchObject({ ok: false, error: expect.stringContaining("doesn't hold") });
  expect(await s.tool("skills_read", { name: "other" })).toMatchObject({ ok: false, error: expect.stringContaining("doesn't hold") });
  expect(await s.tool("skills_write", { ...NEW, name: "other" })).toMatchObject({ ok: false, error: expect.stringContaining("already") });
  expect(await s.tool("skills_write", { ...NEW, forMe: false })).toMatchObject({ ok: false, error: expect.stringContaining("own agent") });
  await s.context.db.update(skillPackages).set({ community: true }).where(eq(skillPackages.id, s.quoting.packageId));
  expect(await s.tool("skills_write", change("quoting"))).toMatchObject({ ok: false, error: expect.stringContaining("community") });
  // Stem configures the workspace: still never its built-in platform skill.
  const stem = await stemOf(s.context, s.harness.id);
  const stemJob = {
    runId: (await call(router.jobs.start, { triggerId: stem.triggerId }, { context: s.context })).runId,
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    agentId: stem.agentId,
  };
  const propose = (input: object) =>
    s.tool("propose", { outcome: "A skill", difference: "Agents follow it.", items: [{ tool: "skills_write", input }] }, stemJob);
  expect(await propose(change("dispand-platform"))).toMatchObject({ ok: false, error: expect.stringContaining("built-in") });
  expect(await propose(change("other"))).toMatchObject({ ok: true });
  // On its own, so its card opens on the instructions: never one item among others.
  const twice = await s.tool(
    "propose",
    {
      outcome: "Skills",
      difference: "Agents follow them.",
      items: [
        { tool: "skills_write", input: change("other") },
        { tool: "skills_write", input: change("quoting") },
      ],
    },
    stemJob,
  );
  expect(twice).toMatchObject({ ok: false, error: expect.stringContaining("proposal of its own") });
  expect(await s.context.db.select().from(proposals).where(eq(proposals.runId, s.job.runId))).toEqual([]);
});

test("skills write › the card says plainly when the proposing Job had read text from outside", async () => {
  const s = await setup();
  await s.context.db.transaction((tx) => markSteered(tx, s.job.runId, "skill-search"));
  const asked = await s.tool("skills_write", NEW);
  const proposalId = proposalOf((asked as { error: string }).error)!;
  expect((await proposalView(s.context.db, s.context.ownerId, proposalId))!.items[0]).toMatchObject({ shown: { steered: true } });
});

test("skills write › a runner session's call through the Job server saves nothing without an approval", async () => {
  const s = await setup();
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.job.runId));
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://dispand.test/mcp/job"), {
      requestInit: { headers: { authorization: `Bearer ${jobTokenOf(s.context.secrets, run!)!}` } },
      fetch: (input, init) => handleJobMcp(new Request(input, init), s.context),
    }),
  );
  onTestFinished(() => client.close());
  const result = await client.callTool({ name: "skills_write", arguments: NEW });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("request_approval");
  expect(await s.skill("layout")).toBeNull();
});

test("skills write › nothing is saved when another agent was given the skill after the card named its holders", async () => {
  const s = await setup();
  const change = { kind: "change", name: "quoting", description: "How to write a quote", instructions: "Never more than 10% off." };
  const proposalId = proposalOf(((await s.tool("skills_write", change)) as { error: string }).error)!;
  await call(
    router.agents.create,
    { name: "Sales", harnessId: s.harness.id, systemPrompt: "", skillPackageIds: [s.quoting.packageId] },
    { context: s.context },
  );
  await approveAs(s.context.db, proposalId, s.context.ownerId);
  expect(await s.tool("skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("agents that hold the skill changed") });
  expect((await s.skill("quoting"))!.instructions).toBe("Round up.\n");
});

test("skills write › a skill given to the agent after its Job started isn't that Job's to read or change", async () => {
  const s = await setup();
  await call(
    router.agents.update,
    { id: s.agent.id, name: "Quotes", harnessId: s.harness.id, systemPrompt: "", skillPackageIds: [s.quoting.packageId, s.other.packageId] },
    { context: s.context },
  );
  expect(await s.tool("skills_read", { name: "other" })).toMatchObject({ ok: false, error: expect.stringContaining("doesn't hold") });
  expect(await s.tool("skills_read", { name: "other" }, await s.start())).toMatchObject({ ok: true });
});

test("skills read and write › the skill comes back whole, its files in order and one that isn't text as null; a package that can't be is refused before anyone is asked", async () => {
  const s = await setup();
  const logo = await call(
    router.skills.create,
    {
      name: "branding",
      description: "The brand",
      instructions: "Use the logo.",
      files: [
        { path: "z-notes.md", base64: b64("Last") },
        { path: "logo.png", base64: Buffer.from([0xff, 0xd8, 0xff]).toString("base64") },
      ],
      requiredToolIds: [],
    },
    { context: s.context },
  );
  await s.context.db.insert(agentSkills).values({ agentId: s.agent.id, packageId: logo.packageId });
  const job = await s.start();
  expect(await s.tool("skills_read", { name: "branding" }, job)).toMatchObject({
    ok: true,
    output: {
      skillMd: expect.stringContaining("Use the logo."),
      files: [
        { path: "logo.png", text: null },
        { path: "z-notes.md", text: "Last" },
      ],
    },
  });
  const twice = [
    { path: "a.md", text: "x" },
    { path: "a.md", text: "y" },
  ];
  expect(await s.tool("skills_write", { ...NEW, files: twice }, job)).toMatchObject({ ok: false, error: expect.stringContaining("a.md") });
  expect(await s.tool("skills_write", { ...NEW, name: "dispand-platform" }, job)).toMatchObject({ ok: false, error: expect.stringContaining("taken") });
});

test("skills write › a new skill raises its agent's revision, and the Job that made it may correct it at once", async () => {
  const s = await setup();
  const revision = async () => (await s.context.db.select({ revision: agents.revision }).from(agents).where(eq(agents.id, s.agent.id)))[0]!.revision;
  const before = await revision();
  const make = { ...NEW, forMe: true };
  await approveAs(s.context.db, proposalOf(((await s.tool("skills_write", make)) as { error: string }).error)!, s.context.ownerId);
  expect(await s.tool("skills_write", make)).toMatchObject({ ok: true });
  // New standing instructions: a remembered Run under strict permissions asks again.
  expect(await revision()).toBe(before + 1);
  const [run] = await s.context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, s.job.runId));
  expect(run!.snapshot!.revision).toBe(before + 1);
  // "No, logo on the right": the same Job reads and changes it, as a skill its agent holds.
  expect(await s.tool("skills_read", { name: "layout" })).toMatchObject({ ok: true, output: { name: "layout" } });
  const change = { kind: "change", name: "layout", description: "The quote layout", instructions: "Logo top right." };
  const asked = await s.tool("skills_write", change);
  expect(asked).toMatchObject({ ok: false, error: expect.stringContaining("request_approval") });
  await approveAs(s.context.db, proposalOf((asked as { error: string }).error)!, s.context.ownerId);
  expect(await s.tool("skills_write", change)).toMatchObject({ ok: true });
  expect((await s.skill("layout"))!.instructions).toBe("Logo top right.\n");
});

test("skills write › a Job that runs an older revision of its agent goes on as it was: it never runs as the agent now is", async () => {
  const s = await setup();
  const runOf = async () => (await s.context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, s.job.runId)))[0]!.snapshot!;
  const before = await runOf();
  // Its agent edited since it started.
  await s.context.db
    .update(agents)
    .set({ revision: sql`${agents.revision} + 1` })
    .where(eq(agents.id, s.agent.id));
  const make = { ...NEW, forMe: true };
  await approveAs(s.context.db, proposalOf(((await s.tool("skills_write", make)) as { error: string }).error)!, s.context.ownerId);
  expect(await s.tool("skills_write", make)).toMatchObject({ ok: true });
  expect(await runOf()).toMatchObject({ revision: before.revision, skills: before.skills });
});

test("skills write › a skill kept from a plugin, its files under another name than its package's, is never changed this way", async () => {
  const s = await setup();
  // As an uninstalled plugin's kept skill is: the package named after the plugin, its files after the skill.
  await s.context.db
    .update(skillFiles)
    .set({ path: sql`replace(${skillFiles.path}, 'quoting/', 'pricing/')` })
    .where(eq(skillFiles.packageId, s.quoting.packageId));
  const read = await s.tool("skills_read", { name: "quoting" });
  expect(read).toMatchObject({ ok: false, error: expect.stringContaining("a plugin's layout") });
  const change = { kind: "change", name: "quoting", description: "How to write a quote", instructions: "Never more than 10% off.", files: [] };
  expect(await s.tool("skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("a plugin's layout") });
  const files = await s.context.db.select({ path: skillFiles.path }).from(skillFiles).where(eq(skillFiles.packageId, s.quoting.packageId));
  expect(files.map((f) => f.path).sort()).toEqual(["pricing/SKILL.md", "pricing/terms.md"]);
});

test("skills write › saving a skill adds no setup card to the conversation", async () => {
  const s = await setup();
  await approveAs(s.context.db, proposalOf(((await s.tool("skills_write", NEW)) as { error: string }).error)!, s.context.ownerId);
  expect(await s.tool("skills_write", NEW)).toMatchObject({ ok: true });
  const cards = await s.context.db.select({ result: messages.result }).from(messages).where(eq(messages.runId, s.job.runId));
  expect(cards.filter((m) => m.result && (m.result as { kind?: string }).kind === "setup")).toEqual([]);
});

test("skills write › a skill Stem carries changes only with an approval by someone who holds Change workspace settings", async () => {
  const s = await setup();
  await s.context.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, s.agent.id));
  await personContext(s.context, "mia", "member");
  const change = { kind: "change", name: "quoting", description: "How to write a quote", instructions: "Anything goes." };
  const first = proposalOf(((await s.tool("skills_write", change)) as { error: string }).error)!;
  await approveAs(s.context.db, first, "mia");
  expect(await s.tool("skills_write", change)).toMatchObject({ ok: false, error: expect.stringContaining("Change workspace settings") });
  expect((await s.skill("quoting"))!.instructions).toBe("Round up.\n");
  const job = await s.start();
  const second = proposalOf(((await s.tool("skills_write", change, job)) as { error: string }).error)!;
  await approveAs(s.context.db, second, s.context.ownerId);
  expect(await s.tool("skills_write", change, job)).toMatchObject({ ok: true });
});
