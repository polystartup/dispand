import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agentConsults, agentEscalations, agents as agentsTable, agentToolDecisions, pluginConflicts, triggers as triggersTable } from "../db/schema.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { type JobIdentity, callPlatformTool } from "../platform/call.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { installReviewed, lawFirmMarket } from "./test-support.ts";

test("a Job's copy is refused once a tool of the original changed while the Approval waited; a private copy, a copy of one it can't read and an agent of no plugin never are made", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
    const { runnerId } = await runnerWithClis(owner);
    const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
    const intake = await call(
      router.agents.createFromTemplate,
      { pluginId, harnessId: cli.id, template: "Intake and research", name: "Intake" },
      { context: owner },
    );
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "case-law", agentId: intake.id }] }, { context: owner });
    const mine = await call(router.agents.create, { name: "Mine", harnessId: cli.id, systemPrompt: "", access: "private" }, { context: owner });
    const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
    const trigger = await call(
      router.triggers.create,
      { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context: owner },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
    const job: JobIdentity = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: builder.id };
    const tool = (name: string, input: unknown) => callPlatformTool(owner, job, name, input);
    const applied = async (item: { tool: string; input: unknown }, meanwhile?: () => Promise<unknown>) => {
      const made = await tool("propose", { outcome: "Another agent", difference: "Today none.", items: [item] });
      if (!(made as { ok: boolean }).ok) return made;
      const { proposalId } = (made as { output: { proposalId: string } }).output;
      await approveAs(owner.db, proposalId, owner.ownerId);
      await meanwhile?.();
      return tool("proposal_apply", { proposalId });
    };
    const refused = { output: { items: [{ outcome: "refused" }] } };
    // What its tools may do is bound as proposed: a Run given meanwhile isn't copied unseen.
    const [given] = (await call(router.agents.get, { id: intake.id }, { context: owner })).tools;
    expect(
      await applied({ tool: "agents_duplicate", input: { id: intake.id, name: "Intake, again" } }, () =>
        call(router.agents.setToolPermission, { agentId: intake.id, toolId: given!.toolId, action: "lookup", permission: "run" }, { context: owner }),
      ),
    ).toMatchObject(refused);
    // A Job makes the workspace's agents alone: a copy of a private agent would be private, and is never made.
    expect(await applied({ tool: "agents_duplicate", input: { id: mine.id, name: "Mine, again" } })).toMatchObject(refused);
    expect(
      await applied({ tool: "agents_create_from_template", input: { pluginId: "plugin_gone", template: "Intake and research", name: "x", harnessId: cli.id } }),
    ).toMatchObject(refused);
    for (const name of ["Intake, again", "Mine, again", "x"]) expect(await owner.db.select().from(agentsTable).where(eq(agentsTable.name, name))).toEqual([]);
  } finally {
    fx.remove();
    void server.close();
  }
});

test("a Job's copy shows the approver what runs unasked, always or by its rules, whom it consults by name, and how many private agents", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const server = await startFakeMcp([{ name: "lookup", description: "Finds case law", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  const fx = lawFirmMarket(server.url);
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
    const { runnerId } = await runnerWithClis(owner);
    const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
    const intake = await call(
      router.agents.createFromTemplate,
      { pluginId, harnessId: cli.id, template: "Intake and research", name: "Intake" },
      { context: owner },
    );
    const pick = { servers: [{ name: "case-law" }] };
    const preview = await call(router.plugins.setupPreview, { id: pluginId, pick }, { context: owner });
    await call(router.plugins.setUp, { id: pluginId, pick, reviewed: preview.reviewed, give: [{ tool: "case-law", agentId: intake.id }] }, { context: owner });
    const [given] = (await call(router.agents.get, { id: intake.id }, { context: owner })).tools;
    const decided = (action: string, decision: "run" | "ask", runWhen: { argument: string; operator: "oneOf"; value: string[] }[] = []) => ({
      agentId: intake.id,
      toolId: given!.toolId,
      action,
      decision,
      strictTarget: null,
      limits: runWhen.length ? { runWhen, neverWhen: [], schema: "{}", strictTarget: null } : null,
    });
    const runWhen = [{ argument: "court", operator: "oneOf" as const, value: ["Paris"] }];
    await owner.db
      .insert(agentToolDecisions)
      .values([decided("find", "run"), decided("summarize", "run"), decided("search", "ask", runWhen), decided("draft", "ask")]);
    const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
    const mine = await call(router.agents.create, { name: "Mine", harnessId: cli.id, systemPrompt: "", access: "private" }, { context: owner });
    const helper = await call(router.agents.create, { name: "Helper", harnessId: cli.id, systemPrompt: "" }, { context: owner });
    await owner.db.update(agentsTable).set({ consultMode: "whitelist" }).where(eq(agentsTable.id, intake.id));
    // Whom it may ask, by id in a stable order: each reader is told the names they may know.
    const askable = (await Promise.all(["zed", "amy"].map((name) => personContext(owner, name, "member")))).map((p) => p.ownerId);
    await owner.db.insert(agentEscalations).values(askable.map((userId) => ({ agentId: intake.id, userId })));
    await owner.db.insert(agentConsults).values([builder, mine, helper].map((a) => ({ agentId: intake.id, consultedId: a.id })));
    const trigger = await call(
      router.triggers.create,
      { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context: owner },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
    const job: JobIdentity = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: builder.id };
    const made = await callPlatformTool(owner, job, "propose", {
      outcome: "A copy",
      difference: "Today none.",
      items: [{ tool: "agents_duplicate", input: { id: intake.id, name: "Intake, again" } }],
    });
    const { proposalId } = (made as { output: { proposalId: string } }).output;
    const { shown } = (await proposalView(owner.db, owner.ownerId, proposalId))!.items[0]!;
    // An action that asks, or that runs only when its arguments match, is told apart; a private agent it consults is counted, never named.
    expect((shown as { grants: unknown }).grants).toMatchObject({
      consultMode: "whitelist",
      consults: ["Builder", "Helper"],
      privateConsults: 1,
      tools: ["case-law"],
      unasked: ["case-law › find", "case-law › summarize"],
      unaskedWhen: [{ name: "case-law › search", runWhen, neverWhen: [] }],
      escalations: askable.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    });
  } finally {
    fx.remove();
    void server.close();
  }
});

test("a Job's unlink shows the plugin's triggers it detaches and the decisions waiting on them, and takes them once approved", async () => {
  const owner = { ...(await ownerContext()), gitFileUrls: true };
  const fx = lawFirmMarket();
  try {
    const market = await call(router.marketplaces.add, { url: fx.repo.url }, { context: owner });
    const { pluginId } = await installReviewed(owner, { marketplaceId: market.id, entryName: "law-firm", skills: ["legal-research"] });
    const { runnerId } = await runnerWithClis(owner);
    const cli = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
    const intake = await call(
      router.agents.createFromTemplate,
      { pluginId, harnessId: cli.id, template: "Intake and research", name: "Intake" },
      { context: owner },
    );
    const manual = (agentId: string, name: string) =>
      call(router.triggers.create, { agentId, name, instructions: "Work.", config: { kind: "manual", placement: "button" } }, { context: owner });
    // Three of the plugin's triggers on it, two with a decision waiting.
    const theirs = [await manual(intake.id, "Mail"), await manual(intake.id, "Matters"), await manual(intake.id, "Research")];
    for (const t of theirs) await owner.db.update(triggersTable).set({ pluginId }).where(eq(triggersTable.id, t.id));
    await owner.db.insert(pluginConflicts).values(
      theirs.slice(0, 2).map((t, i) => ({
        id: `conflict_${i}`,
        ownerId: owner.ownerId,
        pluginId,
        kind: "trigger" as const,
        elementId: t.id,
        field: "instructions",
        status: "open" as const,
      })),
    );
    const builder = await call(router.agents.create, { name: "Builder", harnessId: cli.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
    const { runId } = await call(router.jobs.start, { triggerId: (await manual(builder.id, "Go")).id }, { context: owner });
    const job: JobIdentity = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: builder.id };
    const made = await callPlatformTool(owner, job, "propose", {
      outcome: "Its own",
      difference: "Linked today.",
      items: [{ tool: "agents_unlink", input: { id: intake.id } }],
    });
    const { proposalId } = (made as { output: { proposalId: string } }).output;
    const { shown } = (await proposalView(owner.db, owner.ownerId, proposalId))!.items[0]!;
    expect(shown).toMatchObject({ detaches: { triggers: ["Mail", "Matters", "Research"], decisions: 2 } });
    await approveAs(owner.db, proposalId, owner.ownerId);
    expect(await callPlatformTool(owner, job, "proposal_apply", { proposalId })).toMatchObject({ output: { items: [{ outcome: "made" }] } });
    expect(await owner.db.select().from(pluginConflicts)).toEqual([]);
    for (const t of theirs) expect((await owner.db.select().from(triggersTable).where(eq(triggersTable.id, t.id)))[0]).toMatchObject({ pluginId: null });
  } finally {
    fx.remove();
  }
});
