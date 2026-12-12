import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { messages, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { handleToolOAuthCallback } from "../tools/oauth.ts";
import { startFakeAuthServer } from "../tools/test-auth-server.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";

const APP = "https://dispand.test";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** The owner, and a going chat Job of an agent with `configure`, as its session calls its tools. */
async function world() {
  const context = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: APP }) };
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const builder = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const go = await call(
    router.triggers.create,
    { agentId: builder.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: go.id }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: builder.id,
  };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  /** Proposes `items` under the setup's name, approves them as the owner's answer does, and applies them. */
  const apply = async (items: unknown[]) => {
    const proposed = await tool("propose", { items, plugin: "Software factory" });
    if (!proposed.ok) throw new Error(proposed.error);
    const proposalId = (proposed.output as { proposalId: string }).proposalId;
    await approveAs(context.db, proposalId, context.ownerId);
    const applied = await tool("proposal_apply", { proposalId });
    if (!applied.ok) throw new Error(applied.error);
    return applied.output as { items: { outcome: string; id?: string }[]; setup: unknown };
  };
  const cards = () =>
    context.db
      .select({ result: messages.result })
      .from(messages)
      .where(and(eq(messages.runId, job.runId), sql`${messages.result}->>'kind' = 'setup'`));
  return { context, harness, job, tool, apply, cards };
}

test("readiness lists the tools a setup needs signed in or set, and the engine adds one card to the conversation, whatever the agent writes", async () => {
  const w = await world();
  expect(await w.tool("setup_readiness", {})).toEqual({ ok: true, output: { made: false, title: null, steps: [], waiting: 0, ready: false } });

  const applied = await w.apply([
    { tool: "tools_add_from_catalog", input: { catalogId: "github" } },
    { tool: "tools_add_from_catalog", input: { catalogId: "gmail" } },
    { tool: "agents_create", input: { name: "Planner", harnessId: w.harness.id, systemPrompt: "Plan.", toolIds: [{ $item: 0 }, { $item: 1 }] } },
  ]);
  const [github, gmail] = applied.items.map((i) => i.id!);
  const needed = {
    made: true,
    title: "Software factory",
    steps: [
      { kind: "tool-settings", toolId: github, name: "GitHub" },
      { kind: "tool-sign-in", toolId: gmail, name: "Gmail" },
    ],
    waiting: 0,
    ready: false,
  };
  // The agent reads it with the apply's outcome, and again by its tool; its person, on the card.
  expect(applied.setup).toEqual(needed);
  expect(await w.tool("setup_readiness", {})).toEqual({ ok: true, output: needed });
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toEqual(needed);
  expect(await w.cards()).toEqual([{ result: { kind: "setup", runId: w.job.runId } }]);

  // A later proposal changes what the same card reads: still one card.
  await w.apply([{ tool: "tables_create", input: { name: "Issues" } }]);
  expect(await w.cards()).toHaveLength(1);

  // Signed in and set (as their procedures leave them): ready.
  await w.context.db.update(tools).set({ oauthStatus: "connected" }).where(eq(tools.id, gmail!));
  await w.context.db
    .update(tools)
    .set({ headersSealed: { authorization: "sealed" }, auth: "headers" })
    .where(eq(tools.id, github!));
  expect(await w.tool("setup_readiness", {})).toEqual({ ok: true, output: { ...needed, steps: [], ready: true } });
});

test("a conversation's setup is its person's to read: another member is refused alike, and a Job never reads it as a procedure", async () => {
  const w = await world();
  const other = await personContext(w.context, "user_bob", "member");
  await expect(call(router.tools.setupReadiness, { runId: w.job.runId }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.tools.authorize, { id: "tool_any", runId: w.job.runId }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await w.tool("tools_setupReadiness", { runId: w.job.runId })).toEqual({ ok: false, error: "Unknown tool" });
});

test("a sign-in started from the setup card comes back to the conversation, and the card then shows the tool connected", async () => {
  const as = await startFakeAuthServer({ metadataDocuments: true });
  closers.push(as.close);
  const mcp = await startFakeMcp(
    [{ name: "echo", description: "Says it back", inputSchema: { type: "object" }, call: () => ({ content: [{ type: "text", text: "hi" }] }) }],
    "streamable-http",
    { oauth: { authorizationServer: as.url, accepts: (t: string) => as.accepts(t) } },
  );
  closers.push(mcp.close);
  const w = await world();
  const mail = await call(
    router.tools.create,
    { name: "Mail", url: mcp.url, transport: "streamable-http", headers: {}, auth: "oauth" },
    { context: w.context },
  );
  await w.apply([{ tool: "agents_create", input: { name: "Clerk", harnessId: w.harness.id, systemPrompt: "Read mail.", toolIds: [mail.id] } }]);
  const card = await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context });
  expect(card.steps).toEqual([{ kind: "tool-sign-in", toolId: mail.id, name: "Mail" }]);

  // The card's Sign in: the browser leaves for the server and comes back to the callback.
  const { url } = await call(router.tools.authorize, { id: mail.id, runId: w.job.runId }, { context: w.context });
  const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
  const app = { db: w.context.db, auth: w.context.auth, secrets: w.context.secrets, tools: w.context.tools };
  const done = await handleToolOAuthCallback(new Request(`${APP}/oauth/callback?${back.searchParams.toString()}`, { headers: w.context.headers }), app);
  expect(done.status).toBe(303);
  expect(done.headers.get("location")).toBe(`/assistant?run=${w.job.runId}`);
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toMatchObject({ steps: [], ready: true });
});
