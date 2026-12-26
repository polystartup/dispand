import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { inScope } from "../db/scope.ts";
import { audit, connectorGrants, oauthAccessToken, oauthClient, oauthRefreshToken, proposals, questions, runs, skillPackages, tables } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { requestApproval } from "./approvals.ts";
import { type ConnectorGrant, storedToken } from "./grants.ts";
import { memoryRateLimits } from "./limits.ts";
import { type ConnectorApp, handleConnectorMcp } from "./mcp.ts";

const APP_URL = "https://dispand.test";
const MCP = `${APP_URL}/mcp`;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** The owner's workspace with its Stem, and a connection of the owner's to it, by its token. */
async function connected(rateLimits = memoryRateLimits()) {
  const owner = await ownerContext();
  await ensureAssistant(owner.db, owner.ownerId, (await harnessIn(owner.db, owner.workspaceId, owner.ownerId)).harnessId, owner.workspaceId);
  const { db, ownerId: userId, organizationId, workspaceId } = owner;
  await db.insert(oauthClient).values({ id: "c1", clientId: CLIENT, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
  await db.insert(connectorGrants).values({ id: "g1", userId, organizationId, workspaceId, clientId: CLIENT, label: "Claude" });
  const token = "dc_g1-access-0123456789";
  const issued = { clientId: CLIENT, userId, referenceId: "g1", scopes: ["offline_access"], createdAt: new Date() };
  await db.insert(oauthRefreshToken).values({ id: "r1", token: "refresh-g1", expiresAt: new Date(Date.now() + 86_400_000), ...issued });
  await db
    .insert(oauthAccessToken)
    .values({ id: "a1", token: storedToken(token), refreshId: "r1", expiresAt: new Date(Date.now() + 3_600_000), resources: [MCP], ...issued });
  const app = { ...owner, authDb: db, rateLimits, appUrl: APP_URL } as ConnectorApp;
  /** One tool call as the host makes it: its structured answer, and whether it is an error. */
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await handleConnectorMcp(
      new Request(MCP, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          authorization: `Bearer ${token}`,
          "x-real-ip": "192.0.2.1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      app,
    );
    const text = await response.text();
    const { result } = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as {
      result: { structuredContent?: { conversation: string; result?: unknown; error?: string }; content: { text: string }[]; isError?: boolean };
    };
    return result;
  };
  return { ...owner, app, tool };
}

test("a workspace tool runs in the person's conversation as Stem's Job, and gives its handle back", async () => {
  const s = await connected();
  const made = await s.tool("tables_create", { name: "Leads" });
  expect(made.isError).toBeUndefined();
  const { conversation } = made.structuredContent!;
  expect(made.structuredContent!.result).toMatchObject({ name: "Leads" });
  // Without its handle, the next call joins it (used this hour); with it, it stays in it.
  expect((await s.tool("tables_list")).structuredContent!.conversation).toBe(conversation);
  expect((await s.tool("tables_list", { conversation })).structuredContent!.conversation).toBe(conversation);
  const [run] = await s.db.select({ ownerId: runs.ownerId, trigger: runs.trigger }).from(runs).where(eq(runs.id, conversation));
  expect(run).toEqual({ ownerId: s.ownerId, trigger: { type: "connector", grantId: "g1" } });
  const calls = await inScope({ workspaceId: s.workspaceId }, () =>
    s.db
      .select({ jobId: audit.jobId, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "platform.call"), eq(audit.jobId, conversation))),
  );
  expect(calls.map((c) => (c.details as { tool: string }).tool)).toEqual(["tables_create", "tables_list", "tables_list"]);
});

test("a connected app's write with a field its tool doesn't have is refused by name; one written from an older tool list goes on", async () => {
  const s = await connected();
  const refused = await s.tool("tables_create", { name: "Leads", colour: "red" });
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toContain('Unrecognized key: "colour"');
  expect(await s.db.select().from(tables).where(eq(tables.name, "Leads"))).toEqual([]);
  // No write tool lost a field since apps connect: an older list only lacks the newer, optional ones. Its handle is no unknown field.
  const { conversation } = (await s.tool("stem_start")).structuredContent!;
  expect((await s.tool("tables_create", { name: "Leads", conversation })).isError).toBeUndefined();
  // A null for an optional field is that field left out, here too.
  const [table] = await s.db.select({ id: tables.id }).from(tables).where(eq(tables.name, "Leads"));
  const field = await s.tool("fields_create", { tableId: table!.id, name: "Email", type: "text", choices: null, referencesTableId: null, conversation });
  expect(field.isError, field.content[0]!.text).toBeUndefined();
});

test("steered by what it read from outside, a direct write asks instead, as in Stem's chat", async () => {
  const s = await connected();
  const { conversation } = (await s.tool("plugins_discover")).structuredContent!;
  const write = await s.tool("tables_create", { name: "Leads", conversation });
  expect(write.isError).toBe(true);
  expect(write.structuredContent).toEqual({ conversation, error: expect.stringContaining("propos") });
  expect(await s.db.select().from(tables).where(eq(tables.name, "Leads"))).toEqual([]);
});

test("a connection past its rate answers a tool error, counted as limited, and runs nothing", async () => {
  const refusing = { consume: () => Promise.resolve({ allowed: false, retryAfter: 12 }) };
  const s = await connected(refusing);
  const t = await captureTelemetry();
  const answer = await s.tool("tables_create", { name: "Leads" });
  expect(answer.isError).toBe(true);
  expect(answer.content[0]!.text).toContain("12 seconds");
  expect(await s.db.select().from(runs).where(eq(runs.ownerId, s.ownerId))).toEqual([]);
  expect(await t.metrics()).toContainEqual({
    name: "dispand.connector.tool_calls",
    attributes: { "mcp.tool.name": "tables_create", "dispand.result": "limited" },
  });
  await t.stop();
});

test("request_approval asks the person in their Inbox, for the conversation's proposal or in words, and gives its link", async () => {
  const s = await connected();
  const proposed = await s.tool("propose", {
    outcome: "Track leads",
    difference: "A table for them.",
    items: [{ tool: "tables_create", input: { name: "Leads" } }],
  });
  const { conversation } = proposed.structuredContent!;
  const proposalId = (proposed.structuredContent!.result as { proposalId: string }).proposalId;
  const asked = await s.tool("request_approval", { message: "Create the Leads table?", proposal: proposalId, conversation });
  expect(asked.isError).toBeUndefined();
  const { approval, link, status } = asked.structuredContent!.result as { approval: string; link: string; status: string };
  expect({ status, link }).toEqual({ status: "waiting", link: `${APP_URL}/inbox?item=${approval}&w=${s.workspaceId}` });
  const [q] = await s.db.select().from(questions).where(eq(questions.id, approval));
  expect(q).toMatchObject({ runId: conversation, addresseeId: s.ownerId, placement: "notifications", stepRunId: null, proposalId, status: "pending" });
  expect((await s.db.select({ status: proposals.status }).from(proposals).where(eq(proposals.id, proposalId)))[0]!.status).toBe("asked");
  const inbox = await call(router.questions.list, { status: "all" }, { context: s });
  expect(inbox.map((item: { id: string }) => item.id)).toContain(approval);
  // In words only: no proposal, still the person's to answer.
  const words = await s.tool("request_approval", { message: "Email the client?", conversation });
  const wordsId = (words.structuredContent!.result as { approval: string }).approval;
  expect((await s.db.select().from(questions).where(eq(questions.id, wordsId)))[0]).toMatchObject({ proposalId: null, status: "pending" });
  // No tool the model calls answers it: the person answers in Dispand.
  for (const id of [approval, wordsId]) expect((await s.tool("questions_answer", { questionId: id, text: "yes", conversation })).isError).toBe(true);
  expect((await s.db.select({ status: questions.status }).from(questions).where(eq(questions.id, approval)))[0]!.status).toBe("pending");
  // Its conversation's end expires both, and the proposal goes back to a draft.
  await s.app.engine.endConnectorConversation(conversation);
  expect((await s.db.select({ status: questions.status }).from(questions).where(eq(questions.runId, conversation))).map((r) => r.status)).toEqual([
    "expired",
    "expired",
  ]);
  expect((await s.db.select({ status: proposals.status }).from(proposals).where(eq(proposals.id, proposalId)))[0]!.status).toBe("draft"); // The app reads it as expired, and can't ask in that conversation any more.
  expect((await s.tool("answer_status", { approval })).structuredContent!.result).toMatchObject({ status: "expired" });
  const grant: ConnectorGrant = { grantId: "g1", userId: s.ownerId, organizationId: s.organizationId, workspaceId: s.workspaceId, role: "owner" };
  expect(await requestApproval(s.app, grant, conversation, { message: "Again?" })).toEqual({
    ok: false,
    error: "This conversation is over: start a new one with stem_start.",
  });
});

test("an Approval asked in words: empty words are refused; approved with no reason, nothing is applied", async () => {
  const s = await connected();
  const started = await s.tool("tables_list", {});
  const { conversation } = started.structuredContent!;
  expect((await s.tool("request_approval", { message: " ", conversation })).isError).toBe(true);
  const { approval } = (await s.tool("request_approval", { message: "Email the client?", conversation })).structuredContent!.result as { approval: string };
  await call(router.questions.answer, { questionId: approval, answer: { kind: "permission", decision: "allow" } }, { context: s });
  const status = (await s.tool("answer_status", { approval, conversation })).structuredContent!.result as Record<string, unknown>;
  expect(status).toMatchObject({ status: "approved" });
  expect(status).not.toHaveProperty("reason");
  expect(status).not.toHaveProperty("applied");
});

test("approved in the Inbox, Dispand makes the proposal in the conversation, once; answer_status says what was made", async () => {
  const s = await connected();
  const proposed = await s.tool("propose", {
    outcome: "Track leads",
    difference: "A table for them.",
    items: [{ tool: "tables_create", input: { name: "Leads" } }],
  });
  const { conversation } = proposed.structuredContent!;
  const proposalId = (proposed.structuredContent!.result as { proposalId: string }).proposalId;
  const asked = await s.tool("request_approval", { message: "Create the Leads table?", proposal: proposalId, conversation });
  const { approval } = asked.structuredContent!.result as { approval: string };
  expect((await s.tool("answer_status", { approval })).structuredContent!.result).toMatchObject({ status: "waiting" });
  await call(router.questions.answer, { questionId: approval, answer: { kind: "permission", decision: "allow", message: "Go ahead" } }, { context: s });
  expect(await s.db.select({ name: tables.name }).from(tables).where(eq(tables.name, "Leads"))).toEqual([{ name: "Leads" }]);
  // Asked again, nothing is made twice.
  const status = (await s.tool("answer_status", { approval, conversation })).structuredContent!.result;
  expect(status).toMatchObject({
    status: "approved",
    reason: "Go ahead",
    applied: { items: [expect.objectContaining({ tool: "tables_create", outcome: "made before" })] },
  });
  expect(await s.db.select({ name: tables.name }).from(tables).where(eq(tables.name, "Leads"))).toHaveLength(1);
});

test("declined, nothing is made and the reason comes back; another connection's Approval is not found", async () => {
  const s = await connected();
  const proposed = await s.tool("propose", {
    outcome: "Track leads",
    difference: "A table for them.",
    items: [{ tool: "tables_create", input: { name: "Leads" } }],
  });
  const { conversation } = proposed.structuredContent!;
  const proposalId = (proposed.structuredContent!.result as { proposalId: string }).proposalId;
  const { approval } = (await s.tool("request_approval", { message: "Create it?", proposal: proposalId, conversation })).structuredContent!.result as {
    approval: string;
  };
  await call(router.questions.answer, { questionId: approval, answer: { kind: "permission", decision: "deny", message: "Not now" } }, { context: s });
  expect((await s.tool("answer_status", { approval })).structuredContent!.result).toMatchObject({ status: "declined", reason: "Not now" });
  expect(await s.db.select().from(tables).where(eq(tables.name, "Leads"))).toEqual([]);
  // The same person's other connection doesn't reach it.
  await s.db
    .update(runs)
    .set({ trigger: { type: "connector", grantId: "g_other" } })
    .where(eq(runs.id, conversation));
  const other = await s.tool("answer_status", { approval });
  expect(other.isError).toBe(true);
  expect(other.structuredContent!.error).toMatch(/^Not found/);
});

test("approved after its connection ended, before the hourly pass expires it, nothing is made", async () => {
  const s = await connected();
  const proposed = await s.tool("propose", {
    outcome: "Track leads",
    difference: "A table for them.",
    items: [{ tool: "tables_create", input: { name: "Leads" } }],
  });
  const { conversation } = proposed.structuredContent!;
  const proposalId = (proposed.structuredContent!.result as { proposalId: string }).proposalId;
  const { approval } = (await s.tool("request_approval", { message: "Create it?", proposal: proposalId, conversation })).structuredContent!.result as {
    approval: string;
  };
  await s.db.update(connectorGrants).set({ endedAt: new Date(), endReason: "person" }).where(eq(connectorGrants.id, "g1"));
  await call(router.questions.answer, { questionId: approval, answer: { kind: "permission", decision: "allow" } }, { context: s });
  expect(await s.db.select().from(tables).where(eq(tables.name, "Leads"))).toEqual([]);
});

test("a skill a connected app writes is saved only once its person approved it", async () => {
  const s = await connected();
  const input = { kind: "create", name: "layout", description: "The quote layout", instructions: "Logo top left." };
  const direct = await s.tool("skills_write", input);
  expect(direct.isError).toBe(true);
  expect(direct.content[0]!.text).toContain("approval");
  const saved = await inScope({ workspaceId: s.workspaceId }, () =>
    s.db
      .select()
      .from(skillPackages)
      .where(and(eq(skillPackages.workspaceId, s.workspaceId), eq(skillPackages.name, "layout"))),
  );
  expect(saved).toEqual([]);
});

test("managers only › a connected app, Stem for its person, opens no such table, whoever they are", async () => {
  const s = await connected();
  const table = await call(router.tables.create, { name: "Salaries" }, { context: s });
  await call(router.tables.setManagersOnly, { id: table.id, managersOnly: true }, { context: s });
  const listed = await s.tool("tables_list");
  expect(JSON.stringify(listed)).not.toContain("Salaries");
  for (const [name, input] of [
    ["tables_get", { id: table.id }],
    ["rows_list", { tableId: table.id }],
  ] as const)
    expect(await s.tool(name, input), name).toMatchObject({ isError: true, structuredContent: { error: "Not found" } });
});
