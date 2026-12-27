import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents as agentsTable, plugins as pluginsTable, tables as tablesTable } from "../db/schema.ts";
import { say } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { type JobIdentity, callPlatformTool } from "../platform/call.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import type { PluginScans } from "./scans.ts";
import { installReviewed, lawFirmMarket } from "./test-support.ts";

/** The law-firm plugin installed with its skill, nothing set up, a cloud harness, and a member of the workspace. */
async function installed() {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
  const { pluginId } = await installReviewed(owner, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: owner },
  );
  const member = { ...(await personContext(owner, "mia", "member")), gitFileUrls: true };
  const make = (context: typeof member, input: { template: string; name: string } & Record<string, unknown>) =>
    call(router.agents.createFromTemplate, { pluginId, harnessId: harness.id, ...input }, { context });
  const row = async (id: string) => (await owner.db.select().from(agentsTable).where(eq(agentsTable.id, id)))[0]!;
  const remove = () => {
    fx.remove();
    void server.close();
  };
  return { owner, member, pluginId, harness, make, row, remove };
}

test("a member makes two agents from one template, each following it, and the plugin's tables it works on are made once, with the first", async () => {
  const { owner, member, pluginId, make, row, remove } = await installed();
  try {
    const first = await make(member, { template: "Matter upkeep", name: "Upkeep, London", extraInstructions: "Sign as the London office." });
    // Matters names Clients: both are made, as the plugin's.
    const made = await owner.db.select({ id: tablesTable.id, name: tablesTable.name, pluginId: tablesTable.pluginId }).from(tablesTable);
    expect(made.map((t) => [t.name, t.pluginId]).sort()).toEqual([
      ["Clients", pluginId],
      ["Matters", pluginId],
    ]);
    const second = await make(member, { template: "matter upkeep", name: "Upkeep, Paris" });
    expect(await owner.db.select().from(tablesTable)).toHaveLength(2);
    const matters = made.find((t) => t.name === "Matters")!.id;
    expect(await row(first.id)).toMatchObject({
      name: "Upkeep, London",
      ownerId: "mia",
      access: "workspace",
      pluginId,
      pluginComponent: "Matter upkeep",
      systemPrompt: "Keep each matter's conclusions up to date.",
      extraInstructions: "Sign as the London office.",
    });
    expect(await row(second.id)).toMatchObject({ name: "Upkeep, Paris", pluginId, pluginComponent: "Matter upkeep", extraInstructions: "" });
    for (const { id } of [first, second])
      expect(await call(router.agents.get, { id }, { context: member })).toMatchObject({ template: "Matter upkeep", dataTables: [matters] });
    // None is recorded under the definition: a setup finds them by their link.
    const [plugin] = await owner.db.select({ created: pluginsTable.created }).from(pluginsTable).where(eq(pluginsTable.id, pluginId));
    expect(Object.keys(plugin!.created.from ?? {}).filter((k) => k.startsWith("agent:"))).toEqual([]);
  } finally {
    remove();
  }
});

test("what its template names that isn't there yet is said, and the agent works without it; a consult goes to the oldest agent of its template", async () => {
  const { member, make, remove } = await installed();
  try {
    const intake = await make(member, { template: "Intake and research", name: "Intake" });
    // The case-law server isn't a tool yet, nor the catalog's mail: adding a tool is a manager's.
    expect(intake.waiting).toEqual(expect.arrayContaining([say("plugins.setup.waiting.noTool", { tool: "case-law" })]));
    const got = await call(router.agents.get, { id: intake.id }, { context: member });
    expect(got.tools).toEqual([]);
    expect(got.skills).toHaveLength(1);
    const later = await make(member, { template: "Intake and research", name: "Intake, later" });
    const drafting = await make(member, { template: "Drafting", name: "Drafting" });
    expect((await call(router.agents.get, { id: drafting.id }, { context: member })).consults).toEqual([{ agentId: intake.id, inactive: null }]);
    void later;
  } finally {
    remove();
  }
});

test("a tool set up later joins the agents of the templates that ask for it only when the manager's Set up gives it", async () => {
  const { owner, member, pluginId, make, remove } = await installed();
  try {
    const intake = await make(member, { template: "Intake and research", name: "Intake" });
    const other = await make(member, { template: "Intake and research", name: "Intake, Paris" });
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    expect(preview.offers).toEqual([
      {
        tool: "case-law",
        agents: [
          { id: intake.id, name: "Intake" },
          { id: other.id, name: "Intake, Paris" },
        ],
      },
    ]);
    // An agent the sheet didn't offer it to is refused, before anything is made.
    await expect(
      call(
        router.plugins.setUp,
        { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "case-law", agentId: "agent_elsewhere" }] },
        { context: owner },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A tool the sheet didn't offer an agent is refused too, even when that agent was offered another.
    await expect(
      call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "other", agentId: intake.id }] }, { context: owner }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Only one of the agents offered, by the manager's pick: the other stays without it.
    const give = [{ tool: "case-law", agentId: intake.id }];
    const done = await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give }, { context: owner });
    expect(done.given).toMatchObject([{ agentId: intake.id }]);
    const tools = async (id: string) => (await call(router.agents.get, { id }, { context: member })).tools;
    expect(await tools(intake.id)).toHaveLength(1);
    expect(await tools(other.id)).toEqual([]);
  } finally {
    remove();
  }
});

test("a table only managers open is left out of a member's agent, said as one not there; a manager's has it", async () => {
  const { owner, member, make, remove } = await installed();
  try {
    await make(owner, { template: "Matter upkeep", name: "Upkeep" });
    const [matters] = await owner.db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.name, "Matters"));
    await call(router.tables.setManagersOnly, { id: matters!.id, managersOnly: true }, { context: owner });
    await call(router.tables.rename, { id: matters!.id, name: "Zebra files" }, { context: owner });
    const mine = await make(member, { template: "Matter upkeep", name: "Upkeep, mine" });
    // Said as a table not there, by the template's name: neither that it exists nor what it is called now.
    expect(mine.waiting).toContainEqual(say("plugins.setup.waiting.noTable", { table: "Matters" }));
    expect(JSON.stringify(mine.waiting)).not.toMatch(/zebra/i);
    expect((await call(router.agents.get, { id: mine.id }, { context: owner })).dataTables).toEqual([]);
    const theirs = await make(owner, { template: "Matter upkeep", name: "Upkeep, managers" });
    expect((await call(router.agents.get, { id: theirs.id }, { context: owner })).dataTables).toEqual([matters!.id]);
  } finally {
    remove();
  }
});

test("a private agent made from a template follows none: the plugin's instructions are its own, its additional ones after them", async () => {
  const { member, make, row, remove } = await installed();
  try {
    const { id } = await make(member, { template: "Matter upkeep", name: "Mine", access: "private", extraInstructions: "Only mine." });
    expect(await row(id)).toMatchObject({
      access: "private",
      pluginId: null,
      pluginComponent: null,
      systemPrompt: "Keep each matter's conclusions up to date.\n\nOnly mine.",
      extraInstructions: "",
    });
  } finally {
    remove();
  }
});

test("one refusal undoes the whole creation, the tables made for it included; a malware version makes none, and an unknown template is said", async () => {
  const { owner, member, pluginId, make, remove } = await installed();
  try {
    await expect(make(member, { template: "Matter upkeep", name: "Upkeep", harnessId: "harness_gone" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This doesn't exist.",
    });
    expect(await owner.db.select().from(tablesTable)).toEqual([]);
    await expect(make(member, { template: "Paralegal", name: "x" })).rejects.toMatchObject({
      code: "NOT_FOUND",
      data: { key: "agent.template.notFound", values: { template: "Paralegal", plugin: "law-firm" } },
    });
    await owner.db
      .update(pluginsTable)
      .set({ contentDigest: "d".repeat(64) })
      .where(eq(pluginsTable.id, pluginId));
    const pluginScans = { scanOf: () => Promise.resolve({ status: "scanned", verdict: "malicious" }) } as unknown as PluginScans;
    await expect(make({ ...member, pluginScans } as typeof member, { template: "Matter upkeep", name: "Upkeep" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { key: "agent.template.malware", values: { plugin: "law-firm" } },
    });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.pluginId, pluginId))).toEqual([]);
  } finally {
    remove();
  }
});

test("a Job proposes an agent from a template, a copy of it and its unlinking; each is made once a person approves, and none by itself", async () => {
  const { owner, pluginId, row, remove } = await installed();
  try {
    const { runnerId } = await runnerWithClis(owner);
    const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
    const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
    const trigger = await call(
      router.triggers.create,
      { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context: owner },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
    const job: JobIdentity = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: builder.id };
    const tool = (name: string, input: unknown) => callPlatformTool(owner, job, name, input);
    const make = { pluginId, template: "Matter upkeep", name: "Upkeep", harnessId: cli.id };
    // Asked of a person first: not made by the Job alone.
    expect(await tool("agents_create_from_template", make)).toMatchObject({ ok: false });
    // A private agent is a person's own: never one a Job makes.
    const privately = await tool("propose", {
      outcome: "Mine",
      difference: "None.",
      items: [{ tool: "agents_create_from_template", input: { ...make, name: "Mine", access: "private" } }],
    });
    const asked = (privately as { output: { proposalId: string } }).output.proposalId;
    await approveAs(owner.db, asked, owner.ownerId);
    expect(await tool("proposal_apply", { proposalId: asked })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });

    const made = await tool("propose", {
      outcome: "An upkeep agent, and a copy of it of our own",
      difference: "Today none.",
      items: [
        { tool: "agents_create_from_template", input: make },
        { tool: "agents_duplicate", input: { id: { $item: 0 }, name: "Upkeep, ours" } },
        { tool: "agents_unlink", input: { id: { $item: 1 } } },
      ],
    });
    expect(made).toMatchObject({ ok: true });
    const { proposalId } = (made as { output: { proposalId: string } }).output;
    await approveAs(owner.db, proposalId, owner.ownerId);
    const applied = await tool("proposal_apply", { proposalId });
    expect(applied).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }, { outcome: "made" }] } });
    const [upkeep, ours] = (await owner.db.select().from(agentsTable).where(eq(agentsTable.pluginId, pluginId))).concat(
      await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Upkeep, ours")),
    );
    expect(await row(upkeep!.id)).toMatchObject({ name: "Upkeep", access: "workspace", pluginComponent: "Matter upkeep" });
    // The copy followed the template, then was unlinked: its instructions are its own.
    expect(ours).toMatchObject({ access: "workspace", pluginId: null, systemPrompt: "Keep each matter's conclusions up to date." });
  } finally {
    remove();
  }
});

test("a copy or a template's agent a Job proposed is refused once the original changed, or the plugin moved to another version, while the Approval waited", async () => {
  const { owner, pluginId, remove } = await installed();
  try {
    const { runnerId } = await runnerWithClis(owner);
    const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
    const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
    const original = await call(router.agents.create, { name: "Intake", harnessId: cli.id, systemPrompt: "Sort the mail." }, { context: owner });
    const trigger = await call(
      router.triggers.create,
      { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context: owner },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
    const job: JobIdentity = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: builder.id };
    const tool = (name: string, input: unknown) => callPlatformTool(owner, job, name, input);
    const proposed = async (item: { tool: string; input: unknown }) => {
      const made = await tool("propose", { outcome: "Another agent", difference: "Today none.", items: [item] });
      const { proposalId } = (made as { output: { proposalId: string } }).output;
      await approveAs(owner.db, proposalId, owner.ownerId);
      return proposalId;
    };
    // The copy is approved as the original was when proposed: its revision and what its tools may do.
    const copy = await proposed({ tool: "agents_duplicate", input: { id: original.id, name: "Intake, again" } });
    await owner.db.update(agentsTable).set({ revision: 99 }).where(eq(agentsTable.id, original.id));
    expect(await tool("proposal_apply", { proposalId: copy })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    const made = await proposed({ tool: "agents_create_from_template", input: { pluginId, template: "Matter upkeep", name: "Upkeep", harnessId: cli.id } });
    await owner.db
      .update(pluginsTable)
      .set({ sha: "f".repeat(40) })
      .where(eq(pluginsTable.id, pluginId));
    expect(await tool("proposal_apply", { proposalId: made })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Intake, again"))).toEqual([]);
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.pluginId, pluginId))).toEqual([]);
  } finally {
    remove();
  }
});
