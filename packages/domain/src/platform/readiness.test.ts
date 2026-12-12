import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, messages, tools } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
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
  return { context, harness, builder, go, job, tool, apply, cards };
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
  // Each read leaves its Audit row, with no content of the setup.
  const reads = await w.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, w.job.runId), eq(audit.action, "platform.call"), sql`${audit.details}->>'tool' = 'setup_readiness'`));
  expect(reads).toHaveLength(2);
  expect(reads[0]).toMatchObject({ result: "ok", resourceType: "job", details: { tool: "setup_readiness" } });
  expect(JSON.stringify(reads)).not.toContain("GitHub");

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

  // A listing that timed out isn't a step; a key the tool refused (401) is: set, but it can't run.
  await w.context.db
    .update(tools)
    .set({ actionsError: stored("tools.fail.timeout", { host: "api.example.com" }) })
    .where(eq(tools.id, github!));
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [], ready: true } });
  await w.context.db
    .update(tools)
    .set({ actionsError: stored("tools.fail.refusedHeaders", { status: 401 }) })
    .where(eq(tools.id, github!));
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [needed.steps[0]], ready: false } });
});

test("a trigger the setup makes for an agent it didn't make counts that agent's tools", async () => {
  const w = await world();
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.context });
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: w.harness.id, systemPrompt: "", toolIds: [gmail.id] }, { context: w.context });
  await w.apply([
    { tool: "triggers_create", input: { agentId: clerk.id, name: "Ask", instructions: "Read mail.", config: { kind: "manual", placement: "chat" } } },
  ]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: { steps: [{ kind: "tool-sign-in", toolId: gmail.id, name: "Gmail" }], ready: false },
  });
});

test("an item an apply left unmade is a step, until a later proposal makes it", async () => {
  const w = await world();
  await call(router.tables.create, { name: "Issues" }, { context: w.context });
  // Made, refused (the name is taken), then not reached: partly applied.
  const applied = await w.apply([
    { tool: "tables_create", input: { name: "Tasks" } },
    { tool: "tables_create", input: { name: "Issues" } },
    { tool: "fields_create", input: { tableId: { $item: 1 }, name: "Due", type: "date" } },
    { tool: "fields_create", input: { tableId: { $item: 1 }, name: "Size", type: "number" } },
  ]);
  expect(applied.items.map((i) => i.outcome)).toEqual(["made", "refused", "not made", "not made"]);
  const partly = {
    made: true,
    title: "Software factory",
    steps: [
      { kind: "item-refused", tool: "tables_create", name: "Issues" },
      { kind: "item-not-made", tool: "fields_create", name: "Due" },
      { kind: "item-not-made", tool: "fields_create", name: "Size" },
    ],
    waiting: 0,
    ready: false,
  };
  expect(applied.setup).toEqual(partly);
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toEqual(partly);

  // Proposed again under another name and made: each made item replaces one left unmade, and one only.
  const bugs = await w.apply([
    { tool: "tables_create", input: { name: "Bugs" } },
    { tool: "fields_create", input: { tableId: { $item: 0 }, name: "Due", type: "date" } },
  ]);
  expect(await w.tool("setup_readiness", {})).toEqual({
    ok: true,
    output: { ...partly, steps: [{ kind: "item-not-made", tool: "fields_create", name: "Size" }] },
  });
  await w.apply([{ tool: "fields_create", input: { tableId: bugs.items[0]!.id, name: "Size", type: "number" } }]);
  expect(await w.tool("setup_readiness", {})).toEqual({ ok: true, output: { ...partly, steps: [], ready: true } });
});

test("a trigger the setup changes counts its agent's tools, those its skills bring included", async () => {
  const w = await world();
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.context });
  const { packageId } = await call(
    router.skills.create,
    { name: "mail", description: "Mail", instructions: "Read mail.", requiredToolIds: [gmail.id] },
    { context: w.context },
  );
  const clerk = await call(
    router.agents.create,
    { name: "Clerk", harnessId: w.harness.id, systemPrompt: "", skillPackageIds: [packageId] },
    { context: w.context },
  );
  const ask = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Ask", instructions: "Read mail.", config: { kind: "manual", placement: "button" } },
    { context: w.context },
  );
  await w.apply([{ tool: "triggers_update", input: { id: ask.id, name: "Sort" } }]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: { steps: [{ kind: "tool-sign-in", toolId: gmail.id, name: "Gmail" }], ready: false },
  });
  // Turned off, it starts nothing: its agent's tools don't hold the setup.
  await w.apply([{ tool: "triggers_update", input: { id: ask.id, enabled: false } }]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [], ready: true } });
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
  const wakeChat = vi.fn(async () => true);
  const app = { db: w.context.db, auth: w.context.auth, secrets: w.context.secrets, tools: w.context.tools, engine: { wakeChat } };
  const signIn = async (runId: string) => {
    const { url } = await call(router.tools.authorize, { id: mail.id, runId }, { context: w.context });
    const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
    const done = await handleToolOAuthCallback(new Request(`${APP}/oauth/callback?${back.searchParams.toString()}`, { headers: w.context.headers }), app);
    expect(done.status).toBe(303);
    return done.headers.get("location");
  };
  // Another agent's chat opens with its agent and trigger, in the conversation's workspace.
  expect(await signIn(w.job.runId)).toBe(`/assistant?run=${w.job.runId}&agent=${w.builder.id}&trigger=${w.go.id}&w=${w.context.workspaceId}`);
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toMatchObject({ steps: [], ready: true });
  // The step it cleared wakes that conversation's agent (`Engine.wakeChat`), as Dispand's event, once.
  expect(wakeChat.mock.calls).toEqual([[w.job.runId, { kind: "event", event: "signed-in", toolId: mail.id, name: "Mail" }, w.context.ownerId]]);

  // Stem's opens by its run alone, as the sidebar opens it.
  const { triggerId } = await call(router.agents.ensureAssistant, { harnessId: w.harness.id }, { context: w.context });
  const { runId: stem } = await call(router.jobs.start, { triggerId }, { context: w.context });
  expect(await signIn(stem)).toBe(`/assistant?run=${stem}&w=${w.context.workspaceId}`);

  // A Job with no chat to open (a button's, a schedule's, a chat since turned off): its Job's page.
  const jobPage = (runId: string) => `/settings/workflows/runs/${runId}?w=${w.context.workspaceId}`;
  const button = await call(
    router.triggers.create,
    { agentId: w.builder.id, name: "Sort", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
    { context: w.context },
  );
  const { runId: pressed } = await call(router.jobs.start, { triggerId: button.id }, { context: w.context });
  expect(await signIn(pressed)).toBe(jobPage(pressed));
  await call(router.triggers.update, { id: w.go.id, enabled: false }, { context: w.context });
  expect(await signIn(w.job.runId)).toBe(jobPage(w.job.runId));
  // Signed in already: no step was cleared, so nothing wakes.
  expect(wakeChat).toHaveBeenCalledTimes(1);
});

test("settings saved from the setup card wake its conversation once, only when they clear the step; another person's conversation is refused", async () => {
  const w = await world();
  // The tool's real server is never reached: its listing is the connector's fake.
  w.context.tools = { ...w.context.tools, listActions: async () => [{ name: "search", description: "Search", inputSchema: { type: "object" } }] };
  const wakeChat = vi.spyOn(w.context.engine, "wakeChat").mockResolvedValue(true);
  const applied = await w.apply([{ tool: "tools_add_from_catalog", input: { catalogId: "github" } }]);
  const github = applied.items[0]!.id!;
  const manager = await personContext(w.context, "user_bob", "manager");
  await expect(call(router.tools.fillSettings, { id: github, settings: { token: "t" }, runId: w.job.runId }, { context: manager })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });

  await call(router.tools.fillSettings, { id: github, settings: { token: "t" }, runId: w.job.runId }, { context: w.context });
  expect(wakeChat.mock.calls).toEqual([[w.job.runId, { kind: "event", event: "settings-saved", toolId: github, name: "GitHub" }, w.context.ownerId]]);
  // Saved again: the step was already clear.
  await call(router.tools.fillSettings, { id: github, settings: { token: "t2" }, runId: w.job.runId }, { context: w.context });
  expect(wakeChat).toHaveBeenCalledTimes(1);
});
