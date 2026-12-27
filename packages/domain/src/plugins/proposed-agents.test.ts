import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents as agentsTable } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { type JobIdentity, callPlatformTool } from "../platform/call.ts";
import { approveAs, asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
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
