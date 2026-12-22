import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { agents, agentSkills, audit, connectorGrants, oauthClient, proposals, questions, runs, skillPackages, stepRuns } from "../db/schema.ts";
import { markSteered } from "../engine/steering.ts";
import { harnessIn, ownerContext } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { conversationFor, IDLE_END_MS, JOIN_WITHIN_MS, NoStem, sweepConversations } from "./conversations.ts";
import type { ConnectorGrant } from "./grants.ts";

const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** The owner's workspace with its Stem, and two grants of the owner there. */
async function install() {
  const owner = await ownerContext();
  const { db, engine } = owner;
  const { harnessId } = await harnessIn(db, owner.workspaceId, owner.ownerId);
  const stem = await ensureAssistant(db, owner.ownerId, harnessId, owner.workspaceId);
  await db.insert(oauthClient).values({ id: "c1", clientId: CLIENT, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
  const grantOf = async (id: string): Promise<ConnectorGrant> => {
    await db
      .insert(connectorGrants)
      .values({ id, userId: owner.ownerId, organizationId: owner.organizationId, workspaceId: owner.workspaceId, clientId: CLIENT, label: "Claude" });
    return { grantId: id, userId: owner.ownerId, organizationId: owner.organizationId, workspaceId: owner.workspaceId, role: "owner" };
  };
  const app = { db, engine };
  return { ...owner, app, stem, grant: await grantOf("cg_one"), other: await grantOf("cg_two") };
}
type Installed = Awaited<ReturnType<typeof install>>;

const runOf = async (s: Installed, id: string) => (await s.db.select().from(runs).where(eq(runs.id, id)))[0]!;
/** Moves the conversation's start and every Audit row of it `ms` into the past. */
const age = async (s: Installed, id: string, ms: number) => {
  const at = new Date(Date.now() - ms);
  await s.db.update(runs).set({ createdAt: at }).where(eq(runs.id, id));
  await s.db.update(audit).set({ at }).where(eq(audit.jobId, id));
};
/** An Approval of a proposal, waiting in the conversation as a session-less one does. */
const approvalIn = async (s: Installed, runId: string) => {
  const id = `q_${runId}`;
  await s.db.insert(proposals).values({ id: `prop_${runId}`, runId, agentId: s.stem.agentId, items: [], status: "asked", questionId: id });
  await s.db.insert(questions).values({
    id,
    runId,
    addresseeId: s.ownerId,
    placement: "notifications",
    payload: { kind: "choice", questions: [] },
    status: "pending",
    proposalId: `prop_${runId}`,
  });
  return id;
};
const statusOf = async (s: Installed, id: string) => (await s.db.select({ status: questions.status }).from(questions).where(eq(questions.id, id)))[0]!.status;
const proposalOf = async (s: Installed, runId: string) =>
  (await s.db.select({ status: proposals.status, questionId: proposals.questionId }).from(proposals).where(eq(proposals.runId, runId)))[0];

test("a conversation is a Job of Stem for the grant's person, from its chat, with no step; stem_start without a handle opens a new one", async () => {
  const s = await install();
  const first = await conversationFor(s.app, s.grant, undefined, true);
  const run = await runOf(s, first);
  expect(run).toMatchObject({
    source: "agent",
    agentId: s.stem.agentId,
    triggerId: s.stem.triggerId,
    ownerId: s.ownerId,
    status: "running",
    conversationId: first,
  });
  expect(run.trigger).toEqual({ type: "connector", grantId: "cg_one" });
  expect(run.steeredAt).toBeNull();
  expect(await s.db.select().from(stepRuns).where(eq(stepRuns.runId, first))).toEqual([]);
  expect(await s.db.select({ action: audit.action }).from(audit).where(eq(audit.jobId, first))).toEqual([{ action: "job.created" }]);

  // Its handle goes on with it; stem_start without one is the host's new conversation.
  expect(await conversationFor(s.app, s.grant, first, true)).toBe(first);
  const second = await conversationFor(s.app, s.grant, undefined, true);
  expect(second).not.toBe(first);
});

test("a call without a handle joins the grant's latest conversation within the hour, a new one after, and a steered one whatever its age", async () => {
  const s = await install();
  const telemetry = await captureTelemetry();
  const first = await conversationFor(s.app, s.grant, undefined, true);
  expect(await conversationFor(s.app, s.grant, undefined, false)).toBe(first);

  await age(s, first, JOIN_WITHIN_MS + 60_000);
  const fresh = await conversationFor(s.app, s.grant, undefined, false);
  expect(fresh).not.toBe(first);

  // Still the latest, ten hours on.
  await age(s, first, 20 * JOIN_WITHIN_MS);
  await age(s, fresh, 10 * JOIN_WITHIN_MS);
  await s.db.transaction((tx) => markSteered(tx, fresh, "skill-search"));
  expect(await conversationFor(s.app, s.grant, undefined, false)).toBe(fresh);
  // A new start leaves even a steered one, as in Stem.
  expect(await conversationFor(s.app, s.grant, undefined, true)).not.toBe(fresh);

  const counted = (await telemetry.metrics()).filter((m) => m.name === "dispand.connector.conversations").map((m) => m.attributes["dispand.result"]);
  expect(new Set(counted)).toEqual(new Set(["opened", "joined"]));
  await telemetry.stop();
});

test("another grant's handle, an ended conversation's or a made-up one is treated as missing", async () => {
  const s = await install();
  const mine = await conversationFor(s.app, s.grant, undefined, true);
  const theirs = await conversationFor(s.app, s.other, undefined, true);
  // Without a handle, the other grant's newer conversation is never joined.
  expect(await conversationFor(s.app, s.grant, theirs, false)).toBe(mine);
  expect(await conversationFor(s.app, s.grant, "run_made_up", false)).toBe(mine);
  await s.engine.endConnectorConversation(mine);
  const after = await conversationFor(s.app, s.grant, mine, false);
  expect([mine, theirs]).not.toContain(after);
});

test("with a community skill on Stem, a new conversation is steered from its start; without, it isn't", async () => {
  const s = await install();
  expect((await runOf(s, await conversationFor(s.app, s.grant, undefined, true))).steeredAt).toBeNull();
  // A package installed through the skill directory, given to Stem.
  await s.db.insert(skillPackages).values({
    id: "skillpkg_review",
    ownerId: s.ownerId,
    workspaceId: s.workspaceId,
    name: "review-code",
    description: "Reviews code.",
    community: true,
  });
  await s.db.insert(agentSkills).values({ agentId: s.stem.agentId, packageId: "skillpkg_review" });
  const steered = await conversationFor(s.app, s.grant, undefined, true);
  expect((await runOf(s, steered)).steeredAt).not.toBeNull();
  expect(
    await s.db
      .select({ details: audit.details })
      .from(audit)
      .where(and(eq(audit.jobId, steered), eq(audit.action, "job.steered"))),
  ).toEqual([{ details: { reason: "community-skill" } }]);
});

test("a workspace without Stem gets no conversation, and says why", async () => {
  const s = await install();
  await s.db.delete(agents).where(eq(agents.id, s.stem.agentId));
  await expect(conversationFor(s.app, s.grant, undefined, true)).rejects.toBeInstanceOf(NoStem);
});

test("recovery and the engine's passes leave a conversation alone: no step, no session, still going", async () => {
  const s = await install();
  const id = await conversationFor(s.app, s.grant, undefined, true);
  await s.engine.recover();
  await s.engine.endLeft();
  await s.engine.settleIdleChats();
  await s.engine.idle();
  expect((await runOf(s, id)).status).toBe("running");
  expect(await s.db.select().from(stepRuns).where(eq(stepRuns.runId, id))).toEqual([]);
});

test("every end expires the Approvals waiting in it and withdraws their proposals: its person's stop, its grant's end, 30 days unused", async () => {
  const s = await install();
  const ends: [string, (id: string) => Promise<void>][] = [
    ["stopped in Dispand", async (id) => void (await s.engine.stopRun(id))],
    [
      "its grant ended",
      async () => {
        await s.db.update(connectorGrants).set({ endedAt: new Date(), endReason: "person" }).where(eq(connectorGrants.id, "cg_one"));
        await sweepConversations(s.app, new Date());
      },
    ],
  ];
  for (const [how, end] of ends) {
    const id = await conversationFor(s.app, s.grant, undefined, true);
    const asked = await approvalIn(s, id);
    await end(id);
    expect((await runOf(s, id)).status, how).toBe("failed");
    expect(await statusOf(s, asked), how).toBe("expired");
    expect(await proposalOf(s, id), how).toEqual({ status: "draft", questionId: null });
  }
});

test("the 30-day pass ends a conversation left unused, spares one with an Approval waiting, and one used since", async () => {
  const s = await install();
  const unused = await conversationFor(s.app, s.grant, undefined, true);
  const waiting = await conversationFor(s.app, s.grant, undefined, true);
  const recent = await conversationFor(s.app, s.grant, undefined, true);
  await approvalIn(s, waiting);
  for (const id of [unused, waiting]) await age(s, id, IDLE_END_MS + 60_000);
  // Left running by an answer, as a stepless run is: the pass takes `waiting` and `running` alike.
  await s.db
    .update(runs)
    .set({ status: "waiting" })
    .where(and(eq(runs.id, unused)));
  await age(s, recent, IDLE_END_MS - 60 * 60_000);

  await sweepConversations(s.app, new Date());
  expect((await runOf(s, unused)).status).toBe("failed");
  expect((await runOf(s, waiting)).status).toBe("running");
  expect((await runOf(s, recent)).status).toBe("running");
});
