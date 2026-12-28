import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  agentEscalations,
  agents as agentsTable,
  agentToolDecisions,
  plugins as pluginsTable,
  proposals as proposalsTable,
  tables as tablesTable,
  tools as toolsTable,
} from "../db/schema.ts";
import { say } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { type JobIdentity, callPlatformTool } from "../platform/call.ts";
import { itemsView, proposalView } from "../platform/proposals.ts";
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

test("New agent lists each template with how many agents follow it, and says what making one would make, nothing made", async () => {
  const { owner, member, pluginId, harness, make, remove } = await installed();
  try {
    const input = { pluginId, template: "Matter upkeep", harnessId: harness.id };
    // A table it would make is said to be made, and given: not one it is made without.
    expect(await call(router.agents.templatePreview, input, { context: member })).toMatchObject({
      tables: expect.arrayContaining(["Matters", "Clients"]),
      grants: { tables: ["Matters"], missingTables: [] },
    });
    expect(await owner.db.select().from(tablesTable)).toEqual([]);
    await make(member, { template: "Matter upkeep", name: "Upkeep" });
    const listed = await call(router.agents.templates, undefined, { context: member });
    expect(listed.find((d) => d.name === "Matter upkeep")).toMatchObject({ pluginId, plugin: "law-firm", usedBy: 1, pending: false });
    expect(listed.find((d) => d.name === "Intake and research")).toMatchObject({ usedBy: 0 });
    expect(await call(router.agents.templatePreview, input, { context: member })).toMatchObject({ tables: [] });
    // Made as the preview read it: a tool its template asks for set up since is read again first.
    const intake = { pluginId, template: "Intake and research", harnessId: harness.id };
    const { reviewed } = await call(router.agents.templatePreview, intake, { context: member });
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed }, { context: owner });
    await expect(make(member, { template: "Intake and research", name: "Intake", reviewed })).rejects.toMatchObject({ code: "CONFLICT" });
    const again = await call(router.agents.templatePreview, intake, { context: member });
    expect(await make(member, { template: "Intake and research", name: "Intake", reviewed: again.reviewed })).toMatchObject({ id: expect.any(String) });
  } finally {
    remove();
  }
});

test("what its template names that isn't there yet is said, and the agent works without it; a consult goes to the oldest agent of its template", async () => {
  const { member, pluginId, harness, make, remove } = await installed();
  try {
    const intake = await make(member, { template: "Intake and research", name: "Intake" });
    // The agent Drafting would consult is named on what the person reads, as on a Job's card.
    const drafted = await call(router.agents.templatePreview, { pluginId, template: "Drafting", harnessId: harness.id }, { context: member });
    expect(drafted.grants).toMatchObject({ consultMode: "whitelist", consults: ["Intake"] });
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

test("a copy of an agent of a template is refused while the plugin is malware or the template waits for an update; so is Set up of malware", async () => {
  const { owner, member, pluginId, harness, make, remove } = await installed();
  try {
    await owner.db
      .update(pluginsTable)
      .set({ contentDigest: "d".repeat(64) })
      .where(eq(pluginsTable.id, pluginId));
    const pluginScans = { scanOf: () => Promise.resolve({ status: "scanned", verdict: "malicious" }) } as unknown as PluginScans;
    const pick = { primitives: ["Clients", "Matters"], agents: [{ name: "Matter upkeep", harnessId: harness.id }] };
    const { reviewed } = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await expect(call(router.plugins.setUp, { id: pluginId, pick, reviewed }, { context: { ...owner, pluginScans } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { key: "agent.template.malware" },
    });
    const upkeep = await make(member, { template: "Matter upkeep", name: "Upkeep" });
    const duplicate = (context: typeof member) => call(router.agents.duplicate, { id: upkeep.id, name: "Upkeep 2" }, { context });
    await expect(duplicate({ ...member, pluginScans } as typeof member)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "agent.template.malware" } });
    // An update that hasn't reached every agent of the template: a copy that follows it would start from the wrong version.
    const [plugin] = await owner.db.select({ definitions: pluginsTable.definitions }).from(pluginsTable).where(eq(pluginsTable.id, pluginId));
    const definition = plugin!.definitions.agents.find((d) => d.name === "Matter upkeep")!;
    await owner.db
      .update(pluginsTable)
      .set({ definitions: { ...plugin!.definitions, pending: { "matter upkeep": definition } } })
      .where(eq(pluginsTable.id, pluginId));
    await expect(duplicate(member)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "agent.template.pending" } });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Upkeep 2"))).toEqual([]);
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

    const propose = async (items: unknown[]) => {
      const proposed = await tool("propose", { outcome: "Upkeep agents", difference: "Today none.", items });
      expect(proposed).toMatchObject({ ok: true });
      const { proposalId } = (proposed as { output: { proposalId: string } }).output;
      await approveAs(owner.db, proposalId, owner.ownerId);
      return tool("proposal_apply", { proposalId });
    };
    expect(await propose([{ tool: "agents_create_from_template", input: make }])).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
    const [upkeep] = await owner.db.select().from(agentsTable).where(eq(agentsTable.pluginId, pluginId));
    expect(await row(upkeep!.id)).toMatchObject({ name: "Upkeep", access: "workspace", pluginComponent: "Matter upkeep" });
    // A copy of an agent the proposal makes is never shown as it would be copied: refused.
    const unseen = await propose([
      { tool: "agents_create_from_template", input: { ...make, name: "Upkeep 2" } },
      { tool: "agents_duplicate", input: { id: { $item: 0 }, name: "Upkeep 2, ours" } },
    ]);
    expect(unseen).toMatchObject({ output: { items: [{ outcome: "made" }, { outcome: "refused" }] } });
    const applied = await propose([
      { tool: "agents_duplicate", input: { id: upkeep!.id, name: "Upkeep, ours" } },
      { tool: "agents_unlink", input: { id: { $item: 0 } } },
    ]);
    expect(applied).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }] } });
    const [ours] = await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Upkeep, ours"));
    // The copy followed the template, then was unlinked: its instructions are its own.
    expect(ours).toMatchObject({ access: "workspace", pluginId: null, systemPrompt: "Keep each matter's conclusions up to date." });
  } finally {
    remove();
  }
});

/** A Job of an agent that may change the workspace's configuration, on a CLI harness: what it proposes waits for a person. */
async function aJob(owner: Awaited<ReturnType<typeof installed>>["owner"]) {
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
  /** One item proposed and approved: its proposal's id. */
  const approved = async (item: { tool: string; input: unknown }) => {
    const proposed = await tool("propose", { outcome: "One change", difference: "Today none.", items: [item] });
    const { proposalId } = (proposed as { output: { proposalId: string } }).output;
    await approveAs(owner.db, proposalId, owner.ownerId);
    return proposalId;
  };
  return { cli, tool, approved };
}

test("unlinking an agent a Job proposed shows the triggers it detaches, and isn't done once another follows the plugin", async () => {
  const { owner, pluginId, make, remove } = await installed();
  try {
    const upkeep = await make(owner, { template: "Matter upkeep", name: "Upkeep" });
    const { tool, approved } = await aJob(owner);
    const proposalId = await approved({ tool: "agents_unlink", input: { id: upkeep.id } });
    const { shown } = (await proposalView(owner.db, owner.ownerId, proposalId))!.items[0]!;
    expect(shown).toMatchObject({ detaches: { triggers: [], decisions: 0 } });
    // A trigger of the plugin set up on it while the Approval waits: unlinking would detach it unseen.
    const pick = { primitives: ["Clients", "Matters"], triggers: ["Matter changed"] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed }, { context: owner });
    expect(await tool("proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect((await owner.db.select().from(agentsTable).where(eq(agentsTable.id, upkeep.id)))[0]).toMatchObject({ pluginId });

    const setUp = async () =>
      (await call(router.plugins.list, {}, { context: owner })).find((p) => p.id === pluginId)!.definitions.triggers.find((d) => d.name === "Matter changed")!
        .setUp;
    expect(await setUp()).toBe(true);
    const again = await approved({ tool: "agents_unlink", input: { id: upkeep.id } });
    expect((await proposalView(owner.db, owner.ownerId, again))!.items[0]!.shown).toMatchObject({ detaches: { triggers: ["Matter changed"], decisions: 0 } });
    expect(await tool("proposal_apply", { proposalId: again })).toMatchObject({ output: { items: [{ outcome: "made" }] } });
    expect((await owner.db.select().from(agentsTable).where(eq(agentsTable.id, upkeep.id)))[0]).toMatchObject({ pluginId: null });
    // Its trigger went with it: the plugin offers to set it up again, for another agent.
    expect(await setUp()).toBe(false);
  } finally {
    remove();
  }
});

test("an agent a Job proposed from a template isn't made with what was set up while the Approval waited", async () => {
  const { owner, pluginId, remove } = await installed();
  try {
    const { cli, tool, approved } = await aJob(owner);
    const proposalId = await approved({
      tool: "agents_create_from_template",
      input: { pluginId, template: "Intake and research", name: "Intake", harnessId: cli.id },
    });
    // The tool its template asks for is set up meanwhile: the agent would have it, which nobody approved.
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed }, { context: owner });
    expect(await tool("proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Intake"))).toEqual([]);
  } finally {
    remove();
  }
});

test("an agent a Job proposed from a template, a copy, or one a person reviewed, isn't made once a tool it would be given goes elsewhere", async () => {
  const { owner, pluginId, harness, make, remove } = await installed();
  const elsewhere = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  try {
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    // An agent given it, which a Job proposes to copy.
    const given = await make(owner, { template: "Intake and research", name: "Given" });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "case-law", agentId: given.id }] }, { context: owner });
    const { cli, tool, approved } = await aJob(owner);
    const proposalId = await approved({
      tool: "agents_create_from_template",
      input: { pluginId, template: "Intake and research", name: "Intake", harnessId: cli.id },
    });
    const copyId = await approved({ tool: "agents_duplicate", input: { id: given.id, name: "Given 2" } });
    // A person's preview, read before the move: confirming it is refused, to be read again.
    const intake = { pluginId, template: "Intake and research", harnessId: harness.id };
    const read = await call(router.agents.templatePreview, intake, { context: owner });
    const [caseLaw] = await owner.db.select({ id: toolsTable.id }).from(toolsTable).where(eq(toolsTable.pluginComponent, "case-law"));
    await call(router.tools.update, { id: caseLaw!.id, url: elsewhere.url }, { context: owner });
    await expect(make(owner, { template: "Intake and research", name: "Intake", reviewed: read.reviewed })).rejects.toThrow();
    const again = await call(router.agents.templatePreview, intake, { context: owner });
    expect(again.reviewed).not.toBe(read.reviewed);
    for (const id of [proposalId, copyId])
      expect(await tool("proposal_apply", { proposalId: id })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect(
      await owner.db
        .select()
        .from(agentsTable)
        .where(inArray(agentsTable.name, ["Intake", "Given 2"])),
    ).toEqual([]);
  } finally {
    void elsewhere.close();
    remove();
  }
});

test("a copy a Job proposed shows the tools its skills require, and isn't made once a skill requires another", async () => {
  const { owner, pluginId, remove } = await installed();
  try {
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed }, { context: owner });
    const [caseLaw] = await owner.db.select({ id: toolsTable.id }).from(toolsTable).where(eq(toolsTable.pluginComponent, "case-law"));
    const fields = { name: "tidy", description: "Tidy", instructions: "Tidy", requiredToolIds: [] as string[] };
    const { packageId } = await call(router.skills.create, fields, { context: owner });
    const { cli, tool, approved } = await aJob(owner);
    const clerk = await call(router.agents.create, { name: "Clerk", harnessId: cli.id, systemPrompt: "", skillPackageIds: [packageId] }, { context: owner });
    // Required by its skill when proposed: on the card.
    await call(router.skills.update, { ...fields, packageId, requiredToolIds: [caseLaw!.id] }, { context: owner });
    const shownFirst = await approved({ tool: "agents_duplicate", input: { id: clerk.id, name: "Clerk 2" } });
    expect((await proposalView(owner.db, owner.ownerId, shownFirst))!.items[0]!.shown).toMatchObject({ grants: { tools: ["case-law"] } });
    // Required since: never given unseen.
    await call(router.skills.update, { ...fields, packageId }, { context: owner });
    const proposalId = await approved({ tool: "agents_duplicate", input: { id: clerk.id, name: "Clerk 3" } });
    await call(router.skills.update, { ...fields, packageId, requiredToolIds: [caseLaw!.id] }, { context: owner });
    expect(await tool("proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Clerk 3"))).toEqual([]);
  } finally {
    remove();
  }
});

test("an agent a Job proposed from a template never gets the workspace's own table of the name of a plugin table not set up", async () => {
  const { owner, pluginId, row, remove } = await installed();
  try {
    const { cli, tool, approved } = await aJob(owner);
    const own = await call(router.tables.create, { name: "Matters" }, { context: owner });
    const proposalId = await approved({
      tool: "agents_create_from_template",
      input: { pluginId, template: "Matter upkeep", name: "Upkeep", harnessId: cli.id },
    });
    expect(await tool("proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "made" }] } });
    const [made] = await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Upkeep"));
    expect(await row(made!.id)).toMatchObject({ pluginComponent: "Matter upkeep" });
    expect((await call(router.agents.get, { id: made!.id }, { context: owner })).dataTables).not.toContain(own.id);
  } finally {
    remove();
  }
});

test("a copy a Job proposed isn't made once its original's tool may run unasked, nor of a private agent, whose name stays out of the proposal", async () => {
  const { owner, member, pluginId, make, remove } = await installed();
  try {
    const intake = await make(member, { template: "Intake and research", name: "Intake" });
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "case-law", agentId: intake.id }] }, { context: owner });
    // Whom its Jobs may ask, and a tool action that runs unasked when its arguments match: the copy inherits both as they are.
    await owner.db.update(agentsTable).set({ escalateMode: "whitelist" }).where(eq(agentsTable.id, intake.id));
    await owner.db.insert(agentEscalations).values({ agentId: intake.id, userId: member.ownerId });
    const [caseLawTool] = await owner.db.select({ id: toolsTable.id }).from(toolsTable).where(eq(toolsTable.pluginComponent, "case-law"));
    const runWhen = [{ argument: "court", operator: "oneOf" as const, value: ["Paris"] }];
    await owner.db.insert(agentToolDecisions).values({
      agentId: intake.id,
      toolId: caseLawTool!.id,
      action: "search",
      decision: "ask",
      strictTarget: null,
      limits: { runWhen, neverWhen: [], schema: "{}", strictTarget: null },
    });
    // A Run with a "never when" rule runs unasked unless it holds: the approver reads that rule, not an unconditional Run.
    const neverWhen = [{ argument: "court", operator: "oneOf" as const, value: ["Lyon"] }];
    await owner.db.insert(agentToolDecisions).values({
      agentId: intake.id,
      toolId: caseLawTool!.id,
      action: "summarize",
      decision: "run",
      strictTarget: null,
      limits: { runWhen: [], neverWhen, schema: "{}", strictTarget: null },
    });
    const { tool, approved } = await aJob(owner);
    const proposalId = await approved({ tool: "agents_duplicate", input: { id: intake.id, name: "Intake, again" } });
    // One of its tables only managers open, since it was proposed: named to a manager, counted to a member, never named.
    const [research] = await owner.db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.name, "Research"));
    await call(router.tables.setManagersOnly, { id: research!.id, managersOnly: true }, { context: owner });
    // The approver reads what the copy is given, as the original has it: what its Jobs may do, its tables and whom it consults by name,
    // and its tools, one whose every action asks included.
    const { shown } = (await proposalView(owner.db, owner.ownerId, proposalId))!.items[0]!;
    const { grants } = shown as { grants: Record<string, unknown> };
    expect(grants).toMatchObject({
      bundles: expect.any(Array),
      consultMode: expect.any(String),
      consults: [],
      privateConsults: 0,
      tools: ["case-law"],
      unasked: [],
      escalateMode: "whitelist",
      escalations: [expect.any(String)],
      otherEscalations: 0,
      unaskedWhen: [
        { name: "case-law › search", runWhen, neverWhen: [] },
        { name: "case-law › summarize", runWhen: [], neverWhen },
      ],
    });
    expect(grants).toMatchObject({ tables: ["Clients", "Matters", "Research"], managersOnlyTables: 0 });
    const [stored] = await owner.db.select({ items: proposalsTable.items }).from(proposalsTable).where(eq(proposalsTable.id, proposalId));
    const toMember = (await itemsView(owner.db, owner.workspaceId, stored!.items, { userId: member.ownerId })).items[0]!.shown;
    expect(toMember).toMatchObject({ grants: { tables: ["Clients", "Matters"], managersOnlyTables: 1 } });
    expect(JSON.stringify(toMember)).not.toContain("Research");
    await call(router.tables.setManagersOnly, { id: research!.id, managersOnly: false }, { context: owner });
    const [given] = (await call(router.agents.get, { id: intake.id }, { context: member })).tools;
    await call(router.agents.setToolPermission, { agentId: intake.id, toolId: given!.toolId, action: "lookup", permission: "run" }, { context: member });
    expect(await tool("proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "refused" }] } });
    expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, "Intake, again"))).toEqual([]);

    const mine = await make(member, { template: "Intake and research", name: "Mia's own", access: "private" });
    const proposed = await tool("propose", {
      outcome: "A copy",
      difference: "None.",
      items: [{ tool: "agents_duplicate", input: { id: mine.id, name: "Copy" } }],
    });
    expect(JSON.stringify(proposed)).not.toContain("Mia's own");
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
