import { call } from "@orpc/server";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { agents, agentTools, audit, messages, plugins, proposals, runners, runs, stepRuns, tools, workspaceMembers } from "../db/schema.ts";
import type { SetupEvent } from "../messages/record-result.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { handleToolOAuthCallback } from "../tools/oauth.ts";
import { startFakeAuthServer } from "../tools/test-auth-server.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import { type Readiness, wakeSetupsOnRunner } from "./readiness.ts";
import { nextStep } from "./setup-next.ts";
import { inInbox } from "./setup-test-support.ts";

const APP = "https://dispand.test";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** The run's chat step: the one with a session. */
async function chatStep(db: Db, runId: string): Promise<string | undefined> {
  const [step] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
  return step?.id;
}

/** The owner, and a going chat Job of an agent with `configure`, as its session calls its tools. Its runner is connected while `link.online` says so. */
async function world() {
  const base = await ownerContext();
  const link = { online: true };
  const hub = Object.assign(Object.create(base.hub) as typeof base.hub, { isOnline: () => link.online });
  const context = { ...base, hub, tools: createMcpConnector({ appUrl: APP }) };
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
    const proposed = await tool("propose", { outcome: "Set it up", difference: "It works once approved.", items, plugin: "Software factory" });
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
  return { context, link, harness, builder, go, job, tool, apply, cards };
}

test("readiness lists the tools a setup needs signed in or set, and the engine adds one card to the conversation, whatever the agent writes", async () => {
  const w = await world();
  expect(await w.tool("setup_readiness", {})).toEqual({
    ok: true,
    output: { made: false, title: null, steps: [], done: [], asked: [], waiting: 0, ready: false, startsAlone: false },
  });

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
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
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
  const signedInAt = new Date("2026-01-02T03:04:05Z");
  await w.context.db.update(tools).set({ oauthStatus: "connected", signedInAt }).where(eq(tools.id, gmail!));
  await w.context.db
    .update(tools)
    .set({ headersSealed: { authorization: "sealed" }, auth: "headers" })
    .where(eq(tools.id, github!));
  // Both stay on the card, done; when a key was saved isn't recorded.
  const done = [
    { kind: "tool", id: github, name: "GitHub", at: null },
    { kind: "tool", id: gmail, name: "Gmail", at: signedInAt },
  ];
  expect(await w.tool("setup_readiness", {})).toEqual({ ok: true, output: { ...needed, steps: [], done, ready: true } });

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
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: { steps: [{ ...needed.steps[0], refused: true }], done: [done[1]], ready: false },
  });
});

test("a tool of private accounts is a step until the conversation's person connects their own account, whoever else has", async () => {
  const w = await world();
  const mail = await call(
    router.tools.create,
    { name: "Mail", url: "https://mail.example.com/mcp", transport: "streamable-http", headers: {}, auth: "oauth", signInMode: "private" },
    { context: w.context },
  );
  await w.apply([{ tool: "agents_create", input: { name: "Planner", harnessId: w.harness.id, systemPrompt: "Plan.", toolIds: [mail.id] } }]);
  const read = () => call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context });
  const needed = { steps: [{ kind: "tool-sign-in", toolId: mail.id, name: "Mail" }], done: [], ready: false };
  const pat = await personContext(w.context, "pat", "member");
  await signInOwn(w.context, mail.id, "pat");
  expect(await read()).toMatchObject(needed);
  expect((await call(router.tools.get, { id: mail.id }, { context: w.context })).signIn).toBe("needed");
  expect((await call(router.tools.get, { id: mail.id }, { context: pat })).signIn).toBe("connected");
  await signInOwn(w.context, mail.id, w.context.ownerId);
  expect(await read()).toMatchObject({ steps: [], done: [{ kind: "tool", id: mail.id, name: "Mail" }], ready: true });
  expect((await call(router.tools.get, { id: mail.id }, { context: w.context })).signIn).toBe("connected");
});

test("in a shared conversation, how its person's private account stands is told to them alone: anyone else, and the Job, are told how the tool stands", async () => {
  const w = await world();
  const fields = {
    url: "https://mail.example.com/mcp",
    transport: "streamable-http" as const,
    headers: {},
    auth: "oauth" as const,
    signInMode: "private" as const,
  };
  const mail = await call(router.tools.create, { name: "Mail", ...fields }, { context: w.context });
  await w.apply([{ tool: "agents_create", input: { name: "Planner", harnessId: w.harness.id, systemPrompt: "Plan.", toolIds: [mail.id] } }]);
  const pat = await personContext(w.context, "pat", "member");
  const read = async (context: typeof pat) => {
    const { steps, done, ready } = await call(router.tools.setupReadiness, { runId: w.job.runId }, { context });
    return { steps: steps.length, done: done.length, ready };
  };
  const job = async () => {
    const { output } = (await w.tool("setup_readiness", {})) as { output: Readiness };
    return { steps: output.steps.length, done: output.done.length, ready: output.ready };
  };
  const [missing, connected] = [
    { steps: 1, done: 0, ready: false },
    { steps: 0, done: 1, ready: true },
  ];
  expect([await read(w.context), await job()]).toEqual([missing, missing]);
  await w.context.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, w.job.runId));
  const others = async () => [await read(pat), await job()];
  const before = await others();
  expect([await read(w.context), ...before]).toEqual([missing, connected, connected]);
  await signInOwn(w.context, mail.id, w.context.ownerId);
  expect([await read(w.context), ...(await others())]).toEqual([connected, ...before]);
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
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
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

test("a colleague who reads the conversation reads its whole setup, what Stem still needs as any agent's", async () => {
  const w = await world();
  const other = await personContext(w.context, "user_bob", "member");
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.context });
  const { agentId, triggerId } = await stemOf(w.context, w.harness.id);
  await w.context.db.insert(agentTools).values({ agentId, toolId: gmail.id });
  await w.apply([{ tool: "tables_create", input: { name: "Issues" } }]);
  const [applied] = await w.context.db.select().from(proposals).where(eq(proposals.runId, w.job.runId));
  const usedAt = new Date().toISOString();
  await w.context.db.update(proposals).set({
    items: [...applied!.items, { tool: "agents_update", input: { id: agentId }, usedAt }, { tool: "triggers_update", input: { id: triggerId }, usedAt }],
  });
  await call(router.runs.share, { runId: w.job.runId, version: 0 }, { context: w.context });
  const read = async (context: typeof other) => (await call(router.tools.setupReadiness, { runId: w.job.runId }, { context })).steps;
  const signIn = { kind: "tool-sign-in", toolId: gmail.id, name: "Gmail" };
  expect(await read(w.context)).toEqual([signIn]);
  expect(await read(other)).toEqual([signIn]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [signIn], asked: [], waiting: 0, ready: false } });
});

test("a sign-in that stopped working is the Stuck group's item, not the setup's step too", async () => {
  const w = await world();
  const gmail = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: w.context });
  await w.apply([{ tool: "agents_create", input: { name: "Clerk", harnessId: w.harness.id, systemPrompt: "Read mail.", toolIds: [gmail.id] } }]);
  const setupRuns = async () => (await call(router.questions.setups, undefined, { context: w.context })).map((e) => e.runId);
  expect(await setupRuns()).toEqual([w.job.runId]);
  await w.context.db.update(tools).set({ oauthStatus: "reauthorize", signedInAt: new Date(), signedInBy: w.context.ownerId }).where(eq(tools.id, gmail.id));
  expect(await setupRuns()).toEqual([]);
  expect((await call(router.questions.stuck, undefined, { context: w.context })).signIns).toMatchObject([{ id: gmail.id }]);
  // The card still shows it: only the Inbox lists it once.
  expect((await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).steps).toMatchObject([{ toolId: gmail.id }]);
});

test.each(["shared", "private"] as const)(
  "a sign-in started from the setup card comes back to the conversation, and the card then shows the %s tool connected",
  async (signInMode) => {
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
      { name: "Mail", url: mcp.url, transport: "streamable-http", headers: {}, auth: "oauth", signInMode },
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
    // Every conversation opens by its run alone, in its workspace: the chat page finds its agent.
    const chatPage = (runId: string) => `/assistant?run=${runId}&w=${w.context.workspaceId}`;
    expect(await signIn(w.job.runId)).toBe(chatPage(w.job.runId));
    expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toMatchObject({ steps: [], ready: true });
    // The step it cleared wakes that conversation's agent (`Engine.wakeChat`), as Dispand's event, once.
    expect(wakeChat.mock.calls).toEqual([[w.job.runId, { kind: "event", event: "signed-in", toolId: mail.id, name: "Mail" }, w.context.ownerId]]);

    const { triggerId } = await stemOf(w.context, w.harness.id);
    const { runId: stem } = await call(router.jobs.start, { triggerId }, { context: w.context });
    expect(await signIn(stem)).toBe(chatPage(stem));

    // A Job in no conversation (a button's, a schedule's): its Job's page.
    const button = await call(
      router.triggers.create,
      { agentId: w.builder.id, name: "Sort", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
      { context: w.context },
    );
    const { runId: pressed } = await call(router.jobs.start, { triggerId: button.id }, { context: w.context });
    expect(await signIn(pressed)).toBe(`/settings/workflows/runs/${pressed}?w=${w.context.workspaceId}`);
    // A conversation whose chat was turned off since still opens, to read.
    await call(router.triggers.update, { id: w.go.id, enabled: false }, { context: w.context });
    expect(await signIn(w.job.runId)).toBe(chatPage(w.job.runId));
    // Signed in already: no step was cleared, so nothing wakes.
    expect(wakeChat).toHaveBeenCalledTimes(1);
    if (signInMode === "shared") return;
    // In a conversation others read, that their account is connected now is not said.
    await call(router.tools.disconnectMine, { id: mail.id }, { context: w.context });
    await w.context.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, w.job.runId));
    expect(await signIn(w.job.runId)).toBe(chatPage(w.job.runId));
    expect(wakeChat).toHaveBeenCalledTimes(1);
  },
);

test("a tool of private accounts is set up for the workspace once its client is in place, and for the conversation's person once they connect: a client entered wakes nobody", async () => {
  const w = await world();
  const context = w.context;
  const privately = async (catalogId: string, name: string) => {
    const made = await call(router.tools.installFromCatalog, { catalogId, name, settings: {}, signInMode: "private" }, { context });
    return (made as Extract<typeof made, { tool: unknown }>).tool;
  };
  const mail = await privately("microsoft-mail", "Mail");
  const open = await call(
    router.tools.create,
    { name: "Open", url: "https://open.example.com/mcp", transport: "streamable-http", headers: {}, auth: "oauth", signInMode: "private" },
    { context },
  );
  await w.apply([{ tool: "agents_create", input: { name: "Clerk", harnessId: w.harness.id, systemPrompt: "Read.", toolIds: [mail.id, open.id] } }]);
  const read = (ctx = context) => call(router.tools.setupReadiness, { runId: w.job.runId }, { context: ctx });
  const reviewed = async (ctx = context) =>
    (await call(router.workspace.review, undefined, { context: ctx })).flatMap((s) => (s.kind === "tool-needs-sign-in" ? [s.toolId] : []));
  const steps = [mail, open].map((t) => ({ kind: "tool-sign-in", toolId: t.id, name: t.name }));
  expect((await read()).steps).toEqual(steps);
  await signInOwn(context, open.id, context.ownerId);
  expect((await read()).steps).toEqual([steps[0]]);
  expect(await reviewed()).toEqual([mail.id]);
  expect(await call(router.tools.get, { id: open.id }, { context: await personContext(context, "pat", "member") })).toMatchObject({ signIn: "needed" });
  expect(mail).toMatchObject({ signIn: "needed", oauthStatus: "authorize" });

  // The install's own client is one in place.
  const provided = {
    ...context,
    tools: createMcpConnector({ appUrl: APP, providedClients: { microsoft: { client_id: "install-id", client_secret: "install-s3cret" } } }),
  };
  expect(await reviewed(provided)).toEqual([]);
  expect((await read(provided)).steps).toEqual([steps[0]]);
  expect(await call(router.tools.get, { id: mail.id }, { context: provided })).toMatchObject({ signIn: "needed", oauthStatus: "authorize", mine: null });

  const wakeChat = vi.spyOn(context.engine, "wakeChat").mockResolvedValue(true);
  const client = { clientId: "given-id", clientSecret: "given-s3cret" };
  const { url } = await call(router.tools.authorize, { id: mail.id, client, runId: w.job.runId }, { context });
  expect(await reviewed()).toEqual([]);
  expect((await read()).steps).toEqual([steps[0]]);
  expect(await call(router.tools.get, { id: mail.id }, { context })).toMatchObject({
    signIn: "needed",
    oauthStatus: "authorize",
    mine: { status: "authorize" },
  });

  const back = new URLSearchParams({ state: new URL(url).searchParams.get("state")!, error: "access_denied" });
  const reason = stored("tools.fail.microsoftRefused");
  const app = { db: context.db, auth: context.auth, secrets: context.secrets, tools: context.tools, engine: context.engine };
  const done = await handleToolOAuthCallback(new Request(`${APP}/oauth/callback?${back.toString()}`, { headers: context.headers }), app);
  // Why it failed is on the tool's page, not on the card: they come back there. Their agents, whose conversation others may read, aren't told.
  expect([done.status, done.headers.get("location")]).toEqual([303, `/settings/tools?tool=${mail.id}`]);
  expect(await call(router.tools.get, { id: mail.id }, { context })).toMatchObject({ mine: { error: reason } });
  expect(await w.tool("tools_get", { id: mail.id })).toMatchObject({ ok: true, output: { mine: { status: "authorize", error: null } } });
  expect((await read()).steps).toEqual([steps[0]]);
  expect(wakeChat).not.toHaveBeenCalled();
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

test("a person's own mailbox is theirs to connect on the card, a member's too, and connecting it there wakes the conversation once; another person's conversation is refused", async () => {
  const w = await world();
  w.context.tools = { ...w.context.tools, listActions: async () => [{ name: "search_messages", description: "Search", inputSchema: { type: "object" } }] };
  const wakeChat = vi.spyOn(w.context.engine, "wakeChat").mockResolvedValue(true);
  const made = await call(
    router.tools.installFromCatalog,
    { catalogId: "imap", settings: { address: "ada@fastmail.com", password: "p" }, signInMode: "private" },
    { context: w.context },
  );
  if (!("tool" in made)) throw new Error("no tool");
  const mail = made.tool;
  await w.apply([{ tool: "agents_create", input: { name: "Clerk", harnessId: w.harness.id, systemPrompt: "Read mail.", toolIds: [mail.id] } }]);
  await call(router.tools.disconnectMine, { id: mail.id }, { context: w.context });
  const step = { kind: "tool-settings", toolId: mail.id, name: mail.name, own: true };
  const card = await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context });
  expect(card.steps).toEqual([step]);
  // A member's own too, not only a manager's.
  expect(nextStep(card, false)).toEqual({ detected: step });
  expect(await inInbox(w.context, w.job.runId)).toBe(true);

  const settings = { address: "ada@fastmail.com", password: "p" };
  const manager = await personContext(w.context, "user_bob", "manager");
  await expect(call(router.tools.connectMailbox, { id: mail.id, settings, runId: w.job.runId }, { context: manager })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await call(router.tools.connectMailbox, { id: mail.id, settings, runId: w.job.runId }, { context: w.context });
  expect(wakeChat.mock.calls).toEqual([[w.job.runId, { kind: "event", event: "signed-in", toolId: mail.id, name: mail.name }, w.context.ownerId]]);
  expect((await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).steps).toEqual([]);
  // Connected again: the step was already clear.
  await call(router.tools.connectMailbox, { id: mail.id, settings, runId: w.job.runId }, { context: w.context });
  expect(wakeChat).toHaveBeenCalledTimes(1);
});

test("an agent that needs a runner is drafted, not dropped: it waits on the card, never starts a Job, and is ready once its runner connects and it is made", async () => {
  const w = await world();
  w.link.online = false;
  const draft = {
    plugin: "Software factory",
    name: "Developer",
    harness: "cli",
    systemPrompt: "Check out, build and test.",
    bundles: ["data"],
    tables: ["Issues"],
  };
  const applied = await w.apply([
    { tool: "tables_create", input: { name: "Issues" } },
    { tool: "agents_draft", input: draft },
    { tool: "agents_draft", input: { ...draft, name: "Writer", harness: "cloud", tables: undefined } },
  ]);
  expect(applied.items.map((i) => i.outcome)).toEqual(["made", "made", "made"]);
  // No runner connected and no harness running now: a runner for the CLI draft, a model for the other.
  expect(await w.tool("setup_readiness", {})).toEqual({
    ok: true,
    output: {
      made: true,
      title: "Software factory",
      steps: [
        { kind: "runner", name: "Developer", draft: true, pluginId: expect.any(String) },
        { kind: "harness", name: "Writer", draft: true, pluginId: expect.any(String) },
      ],
      done: [],
      asked: [],
      waiting: 0,
      ready: false,
      startsAlone: false,
    },
  });

  // A draft is a definition of the setup's plugin: no agent, so nothing starts a Job of it, and no item may name it.
  expect(await w.context.db.select().from(agents).where(eq(agents.name, "Developer"))).toEqual([]);
  const [plugin] = await w.context.db.select().from(plugins).where(eq(plugins.name, "Generated: Software factory"));
  expect(plugin!.definitions.agents.map((d) => d.name)).toEqual(["Developer", "Writer"]);
  const trigger = await w.tool("propose", {
    outcome: "Set it up",
    difference: "It works once approved.",
    items: [
      { tool: "agents_draft", input: draft },
      { tool: "triggers_create", input: { agentId: { $item: 0 }, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "chat" } } },
    ],
  });
  // Only a Job writes a draft, as an approved item: never a person's own call.
  await expect(call(router.agents.draft, draft as never, { context: w.context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(trigger).toEqual({ ok: false, error: 'Item 2 (triggers_create): { "$item": 0 } names agents_draft, which creates nothing to name' });

  // Its runner connects: the drafts wait only to be set up, on the harness picked then.
  w.link.online = true;
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: {
      steps: [
        { kind: "set-up", name: "Developer", pluginId: plugin!.id },
        { kind: "set-up", name: "Writer", pluginId: plugin!.id },
      ],
      ready: false,
    },
  });
  const made = await w.apply([
    { tool: "agents_create", input: { name: "Developer", harnessId: w.harness.id, systemPrompt: "Check out, build and test." } },
    { tool: "agents_create", input: { name: "Writer", harnessId: w.harness.id, systemPrompt: "Write." } },
  ]);
  expect(made.setup).toMatchObject({
    steps: [],
    done: [
      { kind: "draft", name: "Developer", at: expect.any(Date) },
      { kind: "draft", name: "Writer", at: expect.any(Date) },
    ],
    ready: true,
  });
  const listed = await call(router.plugins.list, {}, { context: w.context });
  expect(listed.find((p) => p.id === plugin!.id)?.definitions.agents.map((d) => d.setUp)).toEqual([true, true]);

  // Made on a CLI whose runner went away: it can't run, so the card asks for the runner again.
  w.link.online = false;
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: {
      steps: [
        { kind: "runner", name: "Developer", draft: false },
        { kind: "runner", name: "Writer", draft: false },
      ],
      ready: false,
    },
  });
  const setupRuns = async () => (await call(router.questions.setups, undefined, { context: w.context })).map((e) => e.runId);
  expect(await setupRuns()).toEqual([w.job.runId]);
  // Gone 15 minutes with this Job open on it: the runner is the Stuck group's item, and the setup asks nothing else.
  await w.context.db
    .update(runners)
    .set({ lastSeenAt: new Date(Date.now() - 20 * 60_000) })
    .where(eq(runners.id, w.harness.runnerId));
  expect((await call(router.questions.stuck, undefined, { context: w.context })).runners).toMatchObject([{ id: w.harness.runnerId, jobs: 1 }]);
  expect(await setupRuns()).toEqual([]);
});

test("a manager sets a code draft up on a CLI only, the agent stays theirs when the plugin goes, and it is a draft again once deleted", async () => {
  const w = await world();
  const draft = { plugin: "Software factory", name: "Developer", harness: "cli", systemPrompt: "Check out, build and test.", bundles: [] };
  await w.apply([{ tool: "agents_draft", input: draft }]);
  const [plugin] = await w.context.db.select().from(plugins).where(eq(plugins.name, "Generated: Software factory"));
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", apiKey: "sk-test", model: "m", systemPrompt: "" } as never,
    { context: w.context },
  );
  // A cloud model has no shell: a code draft goes on Claude Code or Codex.
  await expect(
    call(router.plugins.setupPreview, { id: plugin!.id, pick: { agents: [{ name: "Developer", harnessId: cloud.id }] } }, { context: w.context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  const pick = { agents: [{ name: "Developer", harnessId: w.harness.id }] };
  const { reviewed } = await call(router.plugins.setupPreview, { id: plugin!.id, pick }, { context: w.context });
  const { outcomes } = await call(router.plugins.setUp, { id: plugin!.id, pick, reviewed }, { context: w.context });
  const developer = outcomes.find((o) => o.tool === "agents_create")!.id!;
  // A generated plugin only lists what it made: the agent isn't its element, so removing the plugin keeps it.
  const [row] = await w.context.db.select({ pluginId: agents.pluginId }).from(agents).where(eq(agents.id, developer));
  expect(row!.pluginId).toBeNull();
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [], ready: true } });

  await call(router.agents.delete, { id: developer }, { context: w.context });
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: { steps: [{ kind: "set-up", name: "Developer", pluginId: plugin!.id }], ready: false },
  });

  // Made by a proposal on a cloud harness, it can't do the draft's work: the draft still waits.
  await w.apply([{ tool: "agents_create", input: { name: "Developer", harnessId: cloud.id, systemPrompt: "Check out, build and test." } }]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: { steps: [{ kind: "set-up", name: "Developer", pluginId: plugin!.id }], ready: false },
  });
});

test("a model or a runner's CLI added from the setup card wakes its conversation once it runs; another person's conversation is refused", async () => {
  const w = await world();
  const wakeChat = vi.spyOn(w.context.engine, "wakeChat").mockResolvedValue(true);
  const { runnerId } = await runnerWithClis(w.context, "Builder box");
  const cli = { name: "Codex", runnerId, kind: "codex", permissionMode: "default", runId: w.job.runId } as const;
  // Its runner isn't connected: the step isn't done, so nothing wakes.
  w.link.online = false;
  await call(router.harnesses.create, cli, { context: w.context });
  expect(wakeChat).not.toHaveBeenCalled();

  w.link.online = true;
  const added = await call(router.harnesses.create, { ...cli, name: "Codex 2" }, { context: w.context });
  const model = await call(
    router.harnesses.create,
    {
      type: "cloud",
      name: "API",
      kind: "openai-compatible",
      baseUrl: "https://llm.test/v1",
      apiKey: "sk-test",
      model: "m",
      systemPrompt: "",
      runId: w.job.runId,
    } as never,
    { context: w.context },
  );
  expect(wakeChat.mock.calls).toEqual([
    [w.job.runId, { kind: "event", event: "runner-connected", harnessId: added.id, name: "Codex 2" }, w.context.ownerId],
    [w.job.runId, { kind: "event", event: "model-connected", harnessId: model.id, name: "API" }, w.context.ownerId],
  ]);

  const manager = await personContext(w.context, "user_bob", "manager");
  await expect(call(router.harnesses.create, { ...cli, name: "Codex 3" }, { context: manager })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a drafted agent set up from the setup card wakes its conversation; from Settings it doesn't; another person's conversation is refused", async () => {
  const w = await world();
  const wakeChat = vi.spyOn(w.context.engine, "wakeChat").mockResolvedValue(true);
  const draft = { plugin: "Software factory", name: "Developer", harness: "cli", systemPrompt: "Check out, build and test.", bundles: [] };
  await w.apply([{ tool: "agents_draft", input: draft }]);
  const [plugin] = await w.context.db.select().from(plugins).where(eq(plugins.name, "Generated: Software factory"));
  const pick = { agents: [{ name: "Developer", harnessId: w.harness.id }] };
  const { reviewed } = await call(router.plugins.setupPreview, { id: plugin!.id, pick }, { context: w.context });

  const manager = await personContext(w.context, "user_bob", "manager");
  await expect(call(router.plugins.setUp, { id: plugin!.id, pick, reviewed, runId: w.job.runId }, { context: manager })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const { outcomes } = await call(router.plugins.setUp, { id: plugin!.id, pick, reviewed, runId: w.job.runId }, { context: w.context });
  const developer = outcomes.find((o) => o.tool === "agents_create")!.id!;
  expect(wakeChat.mock.calls).toEqual([[w.job.runId, { kind: "event", event: "agent-set-up", agentId: developer, name: "Developer" }, w.context.ownerId]]);

  // Deleted, it is a draft again; set up from Settings (no conversation), or from a conversation that doesn't wait on it, nothing wakes.
  await call(router.agents.delete, { id: developer }, { context: w.context });
  const again = await call(router.plugins.setupPreview, { id: plugin!.id, pick }, { context: w.context });
  await call(router.plugins.setUp, { id: plugin!.id, pick, reviewed: again.reviewed }, { context: w.context });
  await call(router.agents.delete, { id: (await w.context.db.select().from(agents).where(eq(agents.name, "Developer")))[0]!.id }, { context: w.context });
  const { runId: unrelated } = await call(router.jobs.start, { triggerId: w.go.id }, { context: w.context });
  const third = await call(router.plugins.setupPreview, { id: plugin!.id, pick }, { context: w.context });
  await call(router.plugins.setUp, { id: plugin!.id, pick, reviewed: third.reviewed, runId: unrelated }, { context: w.context });
  expect(wakeChat).toHaveBeenCalledTimes(1);

  // Its runner left again while the sheet was open: the draft it waited on still wakes it, and a wake that fails never fails the setup.
  await call(router.agents.delete, { id: (await w.context.db.select().from(agents).where(eq(agents.name, "Developer")))[0]!.id }, { context: w.context });
  const fourth = await call(router.plugins.setupPreview, { id: plugin!.id, pick }, { context: w.context });
  w.link.online = false;
  wakeChat.mockRejectedValueOnce(new Error("engine stopped"));
  const made = await call(router.plugins.setUp, { id: plugin!.id, pick, reviewed: fourth.reviewed, runId: w.job.runId }, { context: w.context });
  expect(made.outcomes.find((o) => o.tool === "agents_create")?.outcome).toBe("made");
  expect(wakeChat).toHaveBeenCalledTimes(2);
});

test("a CLI saved from the setup card while its runner was away wakes its conversation once that runner connects, once per harness", async () => {
  const w = await world();
  const runnerId = w.harness.runnerId;
  // As `wakeChat` leaves it: the event's row in the conversation.
  const wakeChat = vi.fn(async (runId: string, event: SetupEvent) => {
    await w.context.db.insert(messages).values({
      id: `msg_wake_${wakeChat.mock.calls.length}`,
      ownerId: null,
      runId,
      stepRunId: (await chatStep(w.context.db, runId))!,
      role: "user",
      text: "",
      result: event,
    });
    return true;
  });
  const app = { db: w.context.db, hub: w.context.hub, engine: { wakeChat } };
  w.link.online = false;
  await w.apply([{ tool: "agents_draft", input: { plugin: "Software factory", name: "Developer", harness: "cli", systemPrompt: "Build.", bundles: [] } }]);
  const codex = await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default", runId: w.job.runId } as never, {
    context: w.context,
  });

  // Another runner connecting clears nothing the card waits on.
  const other = await runnerWithClis(w.context, "Other box");
  w.link.online = true;
  await wakeSetupsOnRunner(app, other.runnerId);
  expect(wakeChat).not.toHaveBeenCalled();

  // A personal subscription's chat: its turns are its subscriber's to start, so nothing wakes it.
  const step = (await chatStep(w.context.db, w.job.runId))!;
  await w.context.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: w.context.ownerId } })
    .where(eq(stepRuns.id, step));
  await wakeSetupsOnRunner(app, runnerId);
  expect(wakeChat).not.toHaveBeenCalled();
  await w.context.db
    .update(stepRuns)
    .set({ placement: { kind: "workspace" } })
    .where(eq(stepRuns.id, step));

  // A wake that fails leaves no event, and is logged: the next connection tries again.
  wakeChat.mockRejectedValueOnce(new Error("engine stopped"));
  await wakeSetupsOnRunner(app, runnerId);
  // Its runner connects: the conversation wakes, with the newest CLI on it.
  await wakeSetupsOnRunner(app, runnerId);
  expect(wakeChat.mock.calls.slice(1)).toEqual([
    [w.job.runId, { kind: "event", event: "runner-connected", harnessId: codex.id, name: "Codex" }, w.context.ownerId],
  ]);

  // It reconnects later (an update, a laptop asleep): its earlier CLI wakes the conversation once, then nothing is left.
  await wakeSetupsOnRunner(app, runnerId);
  await wakeSetupsOnRunner(app, runnerId);
  expect(wakeChat.mock.calls.map((c) => (c[1] as { harnessId: string }).harnessId)).toEqual([codex.id, codex.id, w.harness.id]);
});

test("a refusal is replaced by another proposal's item made after it, however late its own proposal goes on, and never by its own proposal's", async () => {
  const w = await world();
  await call(router.tables.create, { name: "Issues" }, { context: w.context });
  const daily = { agentId: w.builder.id, name: "Daily", instructions: "Work.", config: { kind: "manual", placement: "chat" } };
  const goOn = async (n: number) => {
    const ids = await w.context.db.select({ id: proposals.id }).from(proposals).orderBy(asc(proposals.createdAt));
    expect(await w.tool("proposal_apply", { proposalId: ids[n]!.id })).toMatchObject({ ok: true });
  };
  // Refused (the name is taken), and the rest not reached.
  const first = await w.apply([
    { tool: "tables_create", input: { name: "Issues" } },
    { tool: "tables_create", input: { name: "Tasks" } },
    { tool: "triggers_create", input: daily },
  ]);
  expect(first.items.map((i) => i.outcome)).toEqual(["refused", "not made", "not made"]);
  // Made under another name: it replaces the refusal, even once the first proposal goes on after it.
  await w.apply([{ tool: "tables_create", input: { name: "Bugs" } }]);
  await goOn(0);
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [], ready: true } });
  // Refused again in a third proposal: going on with that one makes its other table, which doesn't replace its own refusal.
  await w.apply([
    { tool: "tables_create", input: { name: "Issues" } },
    { tool: "tables_create", input: { name: "Notes" } },
  ]);
  await goOn(2);
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { steps: [{ kind: "item-refused", tool: "tables_create", name: "Issues" }] } });
});

test("a workflow saved later replaces the unmade save of that workflow, never another's", async () => {
  const w = await world();
  await call(router.tables.create, { name: "Issues" }, { context: w.context });
  const workflow = (name: string) => ({
    name,
    def: {
      trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
      steps: [{ id: "n_agent", key: "work", type: "agent", name: "Work", agentId: w.builder.id, prompt: "Work." }],
      edges: [{ from: "n_start", to: "n_agent" }],
    },
  });
  // Refused (the name is taken), so neither workflow is reached.
  const first = await w.apply([
    { tool: "tables_create", input: { name: "Issues" } },
    { tool: "workflows_save", input: workflow("Digest") },
    { tool: "workflows_save", input: workflow("Triage") },
  ]);
  expect(first.items.map((i) => i.outcome)).toEqual(["refused", "not made", "not made"]);
  // Triage saved by another proposal: Digest still waits.
  await w.apply([{ tool: "workflows_save", input: workflow("Triage") }]);
  expect(await w.tool("setup_readiness", {})).toMatchObject({
    ok: true,
    output: {
      steps: [
        { kind: "item-refused", tool: "tables_create", name: "Issues" },
        { kind: "item-not-made", tool: "workflows_save", name: "Digest" },
      ],
    },
  });
});

test("what Dispand checks itself puts the setup in the Inbox as the card says, and only what its person may do", async () => {
  const w = await world();
  const { runId } = w.job;
  const applied = await w.apply([
    { tool: "tools_add_from_catalog", input: { catalogId: "github" } },
    { tool: "tools_add_from_catalog", input: { catalogId: "gmail" } },
    { tool: "agents_create", input: { name: "Planner", harnessId: w.harness.id, systemPrompt: "Plan.", toolIds: [{ $item: 0 }, { $item: 1 }] } },
  ]);
  const [github, gmail] = applied.items.map((i) => i.id!);
  expect(await inInbox(w.context, runId)).toBe(true);
  // A member signs in, and leaves the settings to a manager.
  const bob = await personContext(w.context, "user_bob", "member");
  await w.context.db.update(runs).set({ ownerId: bob.ownerId }).where(eq(runs.id, runId));
  expect(await inInbox(bob, runId, { manages: false })).toBe(true);
  await w.context.db.update(tools).set({ oauthStatus: "connected" }).where(eq(tools.id, gmail!));
  expect(await inInbox(bob, runId, { manages: false })).toBe(false);
  // A bell open since before their role changed counts by the one they have now.
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const counts = await call(router.questions.stream, undefined, { context: bob, signal: stop.signal });
  expect((await counts.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  const role = (to: "manager" | "member") => w.context.db.update(workspaceMembers).set({ role: to }).where(eq(workspaceMembers.userId, bob.ownerId));
  await role("manager");
  bob.engine.attentionChanged(w.context.workspaceId, bob.ownerId);
  expect((await counts.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
  await role("member");
  await w.context.db.update(runs).set({ ownerId: w.context.ownerId }).where(eq(runs.id, runId));
  expect(await inInbox(w.context, runId)).toBe(true);
  await w.context.db
    .update(tools)
    .set({ headersSealed: { authorization: "sealed" }, auth: "headers" })
    .where(eq(tools.id, github!));
  expect(await inInbox(w.context, runId)).toBe(false);
  // Its agent's runner goes away and comes back.
  w.link.online = false;
  expect(await inInbox(w.context, runId)).toBe(true);
  w.link.online = true;
  expect(await inInbox(w.context, runId)).toBe(false);
  // Its sign-in refused since.
  await w.context.db.update(tools).set({ oauthStatus: "authorize" }).where(eq(tools.id, gmail!));
  expect(await inInbox(w.context, runId)).toBe(true);

  // Not now, then more of it approved: what it needs is new to them.
  await call(router.tools.postponeSetup, { runId }, { context: w.context });
  expect(await inInbox(w.context, runId, { postponed: true })).toBe(false);
  await w.apply([{ tool: "tables_create", input: { name: "Issues" } }]);
  expect(await inInbox(w.context, runId)).toBe(true);
});

test("a setup whose trigger starts Jobs by itself says so, for its card to offer notifications; a button's doesn't", async () => {
  const w = await world();
  await w.apply([
    { tool: "agents_create", input: { name: "Planner", harnessId: w.harness.id, systemPrompt: "Plan." } },
    { tool: "triggers_create", input: { agentId: { $item: 0 }, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } } },
  ]);
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toMatchObject({ startsAlone: false });
  await w.apply([
    { tool: "agents_create", input: { name: "Weekly", harnessId: w.harness.id, systemPrompt: "Plan." } },
    {
      tool: "triggers_create",
      input: { agentId: { $item: 0 }, name: "Mondays", instructions: "Go.", config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } },
    },
  ]);
  expect(await call(router.tools.setupReadiness, { runId: w.job.runId }, { context: w.context })).toMatchObject({ startsAlone: true });
});
