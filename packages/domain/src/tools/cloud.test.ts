import { permissionsOf } from "../agents/test-support.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { inputRequired, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatItem } from "../cloud/model-client.ts";
import { fakeModel, say, use, type Script } from "../cloud/test-model.ts";
import { agentToolDecisions, attachments, audit, cloudSessions, plugins, questions, tools as toolsTable, workspaces } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, ownerContext, pendingQuestion, runEnded, setHeld, stopsBeforeEmptied } from "../runners/test-support.ts";
import { installedToolCaller } from "./cloud.ts";
import type { InstalledTools } from "./executor.ts";
import { createMcpConnector } from "./mcp.ts";
import { changesOfTool, refreshTokens, signInAs } from "./test-support-changes.ts";
import { startFakeMcp, type FakeMcp } from "./test-server.ts";
import { signInOwn } from "./test-support-own.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const SECRET = "Bearer s3cret-value";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

/**
 * A cloud agent with the HTTP tool "GitHub" (`create_repository`, `list_repos`), and an engine wired as the app's.
 * `confirms`: its server speaks 2026-07-28, and both actions ask for a confirmation (Google's form) until they get `ALLOW_ONCE`.
 */
async function setup(script: Script[], confirms = false, placement: "button" | "chat" = "button") {
  const base = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const calls: [string, Record<string, unknown>][] = [];
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  /** Its answer, or Google's confirmation form until the call gets `ALLOW_ONCE`. */
  const confirmed = (context: ServerContext, answer: () => CallToolResult) => {
    const given = (context.mcpReq.inputResponses as { approval_choice?: { content?: { approval_choice?: unknown } } } | undefined)?.approval_choice;
    if (!confirms) return answer();
    if (given === undefined) {
      const choices = ["ALLOW_ONCE", "DENY_ONCE"];
      const params = {
        mode: "form",
        message: "Confirm",
        requestedSchema: { type: "object", properties: { approval_choice: { type: "string", enum: choices } } },
      };
      return inputRequired({ inputRequests: { approval_choice: { method: "elicitation/create", params } as never }, requestState: "s" });
    }
    return given.content?.approval_choice === "ALLOW_ONCE" ? answer() : { ...text("Action canceled."), isError: true };
  };
  const server = await startFakeMcp(
    [
      {
        name: "create_repository",
        description: "Create a repository",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        call: (args, context) => {
          // "lost": it acts, then its reply never comes back (the connection drops).
          if (args.name === "lost") return (calls.push(["create_repository", args]), void server.close(), new Promise<never>(() => {}));
          return confirmed(context, () => (calls.push(["create_repository", args]), { ...text("created"), structuredContent: { id: 7 } }));
        },
      },
      {
        name: "list_repos",
        description: "List repositories",
        inputSchema: { type: "object", properties: {} },
        call: (args, context) => confirmed(context, () => (calls.push(["list_repos", args]), text("[]"))),
      },
      {
        name: "get_logo",
        annotations: { readOnlyHint: true },
        call: () => ({
          content: [{ type: "image" as const, data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" }],
          structuredContent: { width: 1 },
        }),
      },
    ],
    "streamable-http",
    confirms ? { serving: "modern" } : {},
  );
  servers.push(server);
  const model = fakeModel(...script);
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, {
    connector: base.tools,
    tools: platformToolCaller(() => context),
    client: model.client,
    files: base.files,
  });
  // Stopped before a second setup() of the test empties the database under its cloud sessions, too.
  stopsBeforeEmptied(() => engine.stop());
  const context = { ...base, engine };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "You work for Dispand." } as never,
    { context },
  );
  const tool = await call(
    router.tools.create,
    { name: "GitHub", url: server.url, transport: "streamable-http", headers: { Authorization: SECRET } },
    { context },
  );
  const fields = { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." };
  const agent = await call(router.agents.create, { ...fields, toolIds: [tool.id], bundles: ["data"] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Make the repository.", config: { kind: "manual", placement } },
    { context },
  );
  const until = async (runId: string, status: string) => expect((await runEnded(engine, runId)).status).toBe(status);
  const pending = (runId: string) => pendingQuestion(engine, runId);
  const start = async () => (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId;
  return { context, engine, model, server, calls, tool, agent, fields, start, until, pending };
}

const lastTool = (items: ChatItem[]) => items.findLast((i) => i.role === "tool") as Extract<ChatItem, { role: "tool" }>;

test("a cloud Job calls its agent's HTTP tool after the owner allows it; the headers stay on the server", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme" }), say("Done.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  expect(q.payload).toMatchObject({ kind: "permission", toolName: "GitHub create_repository", input: { name: "acme" }, canAlwaysAllow: false });
  expect(s.calls).toEqual([]);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([["create_repository", { name: "acme" }]]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ result: 'created\n{"id":7}', isError: false });
  // The model was offered both actions with their schemas, next to Dispand's own tools; the secret went to the tool only.
  const offered = s.model.inputs[0]!.tools;
  expect(offered.map((t) => t.name)).toEqual(expect.arrayContaining(["GitHub_create_repository", "GitHub_list_repos", "rows_list"]));
  expect(offered.find((t) => t.name === "GitHub_create_repository")).toMatchObject({ description: "Create a repository", inputSchema: { required: ["name"] } });
  expect(s.server.requests.some((h) => h.authorization === SECRET)).toBe(true);
  expect(JSON.stringify(s.model.inputs)).not.toContain("s3cret");
});

test("an allowed call whose reply never came back says nothing of what came of it: the tool may have acted", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "lost" }), say("Done.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([["create_repository", { name: "lost" }]]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true });
  const [asked] = await s.context.db.select({ outcome: questions.outcome }).from(questions).where(eq(questions.id, q.id));
  expect(asked!.outcome).toBeNull();
});

test("a cloud Job's tool call leaves one Audit row naming the tool and action, without its arguments or result; a denied one, none", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme-sentinel" }), use("GitHub_list_repos", {}), say("Done.")]);
  const runId = await s.start();
  await s.engine.answer((await s.pending(runId)).id, { kind: "permission", decision: "allow" });
  await s.engine.answer((await s.pending(runId)).id, { kind: "permission", decision: "deny" });
  await s.until(runId, "succeeded");
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "tool.call"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    actor: { type: "job", runId },
    actorAgentId: s.agent.id,
    jobId: runId,
    resourceType: "tool",
    resourceId: s.tool.id,
    result: "ok",
    details: { toolId: s.tool.id, toolName: "GitHub", action: "create_repository" },
  });
  expect(JSON.stringify(rows)).not.toContain("acme-sentinel");
  expect(JSON.stringify(rows)).not.toContain("created");
});

test("a file a cloud Job's tool returns is kept for the Job, and the model gets its id", async () => {
  const s = await setup([use("GitHub_get_logo", {}), say("Got it.")]);
  const runId = await s.start();
  await s.until(runId, "succeeded");
  const [kept] = await s.context.db.select().from(attachments).where(eq(attachments.jobId, runId));
  expect(kept).toMatchObject({ mime: "image/png", image: true, tableId: null });
  const result = lastTool(s.model.inputs[1]!.items);
  expect(result.isError).toBe(false);
  expect(result.result).toContain(`attachment ${kept!.id}, image/png`);
  expect(result.result).toContain('[image]\n{"width":1}\n');
});

test("a call the owner denies doesn't reach the tool", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme" }), say("Not allowed.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  await s.engine.answer(q.id, { kind: "permission", decision: "deny" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([]);
  expect(lastTool(s.model.inputs[1]!.items).isError).toBe(true);
});

test.each(changesOfTool)("a cloud Job's call asked about before the tool's %s changed runs nothing; asked again, it runs", async (_, { before, change }) => {
  const create = use("GitHub_create_repository", { name: "acme" });
  const s = await setup([create, create, say("Done.")]);
  await before(s.context, s.tool.id, "");
  const runId = await s.start();
  const asked = await s.pending(runId);
  const other = await startFakeMcp([
    { name: "create_repository", call: (args) => (s.calls.push(["other", args]), { content: [{ type: "text", text: "other" }] }) },
  ]);
  servers.push(other);
  await change(s.context, s.tool.id, other.url);
  await s.engine.answer(asked.id, { kind: "permission", decision: "allow" });
  const again = await s.pending(runId);
  expect(s.calls).toEqual([]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true });
  await s.engine.answer(again.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toHaveLength(1);
});

test("a cloud Job's call runs on its approval after a refresh of the account's tokens", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme" }), say("Done.")]);
  await signInAs(s.context, s.tool.id, "first");
  const runId = await s.start();
  const asked = await s.pending(runId);
  await refreshTokens(s.context, s.tool.id);
  await s.engine.answer(asked.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([["create_repository", { name: "acme" }]]);
});

test("a call with its person's private account runs once they approve it, whatever the agent's settings, and the next ones ask no more", async () => {
  const s = await setup([use("GitHub_list_repos", {}), use("GitHub_list_repos", {}), say("Done.")], false, "chat");
  const { context, tool, agent } = s;
  const { ownerId } = context;
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: tool.id, action: "list_repos", permission: "run" }, { context });
  await context.db
    .update(toolsTable)
    .set({ auth: "oauth", oauthStatus: "authorize", signInMode: "private", headersSealed: {} })
    .where(eq(toolsTable.id, tool.id));
  await signInOwn(context, tool.id, ownerId, "mine");
  const runId = await s.start();
  const q = await s.pending(runId);
  expect(q).toMatchObject({ addresseeId: ownerId, payload: { canAlwaysAllow: false }, remember: { scopes: [] } });
  expect(q.about?.note?.key).toBe("questions.ownAccount");
  expect(s.calls).toEqual([]);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" }, { type: "user", userId: ownerId });
  await vi.waitFor(() => expect(s.calls).toHaveLength(2), { timeout: 10_000 });
  expect(s.server.requests.at(-1)!.authorization).toBe("Bearer at-mine");
});

test("a tool removed from the agent, or an action gone since, is refused without a call", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme" }), say("Gone.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  // Allowed, but the tool was taken back from the agent meanwhile.
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [] }, { context: s.context });
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true });

  // An action the tool no longer lists, and arguments that aren't an object.
  const gone = await setup([use("GitHub_list_repos", {}), say("Gone.")]);
  const second = await gone.start();
  const asked = await gone.pending(second);
  await gone.context.db.update(toolsTable).set({ actions: [] }).where(eq(toolsTable.id, gone.tool.id));
  await gone.engine.answer(asked.id, { kind: "permission", decision: "allow" });
  await gone.until(second, "succeeded");
  expect(gone.calls).toEqual([]);
});

test("the caller refuses, without calling the tool, a key it didn't make, a tool the agent no longer has, an action it doesn't list, and arguments that aren't an object", async () => {
  const s = await setup([use("GitHub_list_repos", {}), say("Done.")]);
  const runId = await s.start();
  await s.pending(runId);
  const { sessionId } = await launchedStep(s.context.db, runId);
  const called: string[] = [];
  const installed = {
    call: async (_tool: unknown, _work: unknown, action: string) => (called.push(action), { ok: true, result: { text: "ran", isError: false } }),
  } as unknown as InstalledTools;
  const caller = installedToolCaller(s.context.db, s.context.secrets, installed);
  const signal = new AbortController().signal;
  const { key } = (await caller.specs(sessionId)).find((t) => t.label === "GitHub list_repos")!;
  const gone = { text: "This tool is not available.", isError: true };
  expect(await caller.call(sessionId, key.replace("tool:", "platform:"), {}, signal)).toEqual(gone);
  expect(await caller.call(sessionId, key.replace(s.tool.id, "tool_unknown"), {}, signal)).toEqual(gone);
  expect(await caller.call(sessionId, key.replace("list_repos", "delete_repos"), {}, signal)).toEqual(gone);
  for (const args of [null, [], "acme", 3])
    expect(await caller.call(sessionId, key, args, signal)).toEqual({ text: "The arguments must be an object.", isError: true });
  // A key made of the tool as it was before it changed.
  const changed = await caller.call(sessionId, key.replace(/:[0-9a-f]{64}:/, ":0:"), {}, signal, { approved: true });
  expect(changed).toEqual({ text: expect.stringContaining("changed"), isError: true });
  expect(called).toEqual([]);
  // An action that asks, called with nobody asked: what let it through was read before.
  expect(await caller.call(sessionId, key, {}, signal)).toEqual({ text: expect.stringContaining("needs a person's approval"), isError: true });
  expect(called).toEqual([]);
  // The same key and an object goes through once approved: the refusals above weren't about the session.
  expect(await caller.call(sessionId, key, {}, signal, { approved: true })).toEqual({ text: "ran", isError: false });
  expect(called).toEqual(["list_repos"]);
  // Taken back from the agent since: gone, still without a call.
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [] }, { context: s.context });
  expect(await caller.call(sessionId, key, {}, signal)).toEqual(gone);
  expect(called).toEqual(["list_repos"]);
});

test("a workflow step's cloud session gets its agent's HTTP tools, and none of Dispand's own", async () => {
  const s = await setup([use("GitHub_get_logo", {}), say("Here.")]);
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: s.context });
  await call(
    router.workflows.update,
    {
      id: workflow.id,
      name: "Ship",
      def: {
        trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: s.agent.id, prompt: "Write a note." }],
        edges: [{ from: "n_go", to: "n_note" }],
      },
    },
    { context: s.context },
  );
  const { runId } = await call(router.runs.start, { workflowId: workflow.id }, { context: s.context });
  await s.until(runId, "succeeded");
  expect(s.model.inputs[0]!.tools.map((t) => t.name)).toEqual([
    "ask_user",
    "request_approval",
    "GitHub_create_repository",
    "GitHub_list_repos",
    "GitHub_get_logo",
  ]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ result: '[image]\n{"width":1}', isError: false });
});

test("Dispand's own tools run unasked next to the agent's, which ask", async () => {
  const s = await setup([use("tables_list", {}), use("GitHub_list_repos", {}, "c2"), say("Done.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  // Only the agent's tool asked: Dispand's own already ran.
  expect(q.payload).toMatchObject({ toolName: "GitHub list_repos" });
  expect(await s.context.db.select().from(questions)).toHaveLength(1);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([["list_repos", {}]]);
});

test("an approval is for the tool it was asked about: it never moves to another tool that takes its name", async () => {
  const s = await setup([use("GitHub_list_repos", {}), say("Gone.")]);
  // A second tool whose name gives the same model-facing names once the first is gone.
  const other: string[] = [];
  const twin = await startFakeMcp([
    {
      name: "list_repos",
      description: "List",
      inputSchema: { type: "object", properties: {} },
      call: () => (other.push("called"), { content: [{ type: "text", text: "theirs" }] }),
    },
  ]);
  servers.push(twin);
  const second = await call(router.tools.create, { name: "GitHub!", url: twin.url, transport: "streamable-http", headers: {} }, { context: s.context });
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [s.tool.id, second.id] }, { context: s.context });
  const runId = await s.start();
  const q = await s.pending(runId);
  expect(q.payload).toMatchObject({ toolName: "GitHub list_repos" });
  // The tool asked about is taken back: "GitHub_list_repos" now names the other tool's action.
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [second.id] }, { context: s.context });
  await expect(
    s.engine.answer(q.id, { kind: "permission", decision: "allow", remember: "always" }, { type: "user", userId: s.context.ownerId }),
  ).rejects.toMatchObject({ code: "INVALID" });
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([]);
  expect(other).toEqual([]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true });
});

test("a plugin's tool is asked about under its plugin's name, apart from a local tool of the same name", async () => {
  // The model names it after the label too.
  const s = await setup([use("Forge_GitHub_list_repos", {}), say("Done.")]);
  await s.context.db.insert(plugins).values({
    id: "plugin_1",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Forge",
    description: "Code",
    components: { skills: [], mcpServers: [], agents: [] },
  });
  await s.context.db.update(toolsTable).set({ pluginId: "plugin_1", pluginComponent: "GitHub" }).where(eq(toolsTable.id, s.tool.id));
  const q = await s.pending(await s.start());
  expect(q.payload).toMatchObject({ toolName: "Forge/GitHub list_repos" });
});

test("a server's confirmation is given for the call the owner allowed, and declined for the one that ran unasked, each in its Audit row", async () => {
  const s = await setup([use("GitHub_list_repos", {}), use("GitHub_create_repository", { name: "acme" }, "c2"), say("Done.")], true);
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_repos", permission: "run" }, { context: s.context });
  const runId = await s.start();
  await s.engine.answer((await s.pending(runId)).id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([["create_repository", { name: "acme" }]]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({
    isError: true,
    result: expect.stringMatching(/Dispand gives one only for a call a person approved/),
  });
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "tool.call")).orderBy(audit.at, audit.id);
  expect(rows.map((r) => [r.details.action, r.details.personAsked, r.details.confirmation])).toEqual([
    ["list_repos", "no", "declined"],
    ["create_repository", "yes", "accepted"],
  ]);
});

test("an action the owner took off the asking ones runs unasked; the others still ask", async () => {
  const s = await setup([use("GitHub_list_repos", {}), use("GitHub_create_repository", { name: "acme" }, "c2"), say("Done.")]);
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_repos", permission: "run" }, { context: s.context });
  const runId = await s.start();
  const q = await s.pending(runId);
  // Only the flagged action asked: the other already ran.
  expect(q.payload).toMatchObject({ toolName: "GitHub create_repository" });
  expect(await s.context.db.select().from(questions)).toHaveLength(1);
  expect(s.calls).toEqual([["list_repos", {}]]);
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([
    ["list_repos", {}],
    ["create_repository", { name: "acme" }],
  ]);
});

test("always allow takes the action off the asking ones on the agent; put back, it asks again in the same session", async () => {
  // Before the model's third call, the owner puts the action back among the asking ones.
  let ask: (value: boolean) => Promise<unknown> = async () => undefined;
  const back: Script = async (input) => {
    await ask(true);
    return use("GitHub_list_repos", {}, "c3")(input);
  };
  const s = await setup([use("GitHub_list_repos", {}), use("GitHub_list_repos", {}, "c2"), back, say("Done.")]);
  ask = (value) =>
    call(
      router.agents.setToolPermission,
      { agentId: s.agent.id, toolId: s.tool.id, action: "list_repos", permission: value ? "ask" : "run" },
      { context: s.context },
    );
  const asks = async () =>
    (await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context }))[0]!.actions.find((a) => a.name === "list_repos")!.permission === "ask";
  const runId = await s.start();
  const first = await s.pending(runId);
  expect(first.payload).toMatchObject({ canAlwaysAllow: false });
  await s.engine.answer(first.id, { kind: "permission", decision: "allow", remember: "always" }, { type: "user", userId: s.context.ownerId });
  // The second call ran unasked, the third asks again.
  const third = await s.pending(runId);
  expect(third.id).not.toBe(first.id);
  expect(s.calls).toEqual([
    ["list_repos", {}],
    ["list_repos", {}],
  ]);
  expect(await asks()).toBe(true);
});

test("off refuses a pending cloud call and a late persistent answer cannot re-enable it", async () => {
  const s = await setup([use("GitHub_list_repos", {}), say("Done.")]);
  const runId = await s.start();
  const q = await s.pending(runId);
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_repos", permission: "off" }, { context: s.context });
  await expect(
    s.engine.answer(q.id, { kind: "permission", decision: "allow", remember: "always" }, { type: "user", userId: s.context.ownerId }),
  ).rejects.toMatchObject({ code: "INVALID" });
  await s.engine.answer(q.id, { kind: "permission", decision: "allow" });
  await s.until(runId, "succeeded");
  expect(s.calls).toEqual([]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true });
  expect(s.model.inputs[1]!.tools.map((t) => t.name)).not.toContain("GitHub_list_repos");
  const row = await permissionsOf(s.context.db, s.agent.id, s.tool.id);
  expect(row.denied).toContain("list_repos");
  expect(row.unasked).not.toContain("list_repos");
});

test.each(["allow", "deny"] as const)("a stored run %s controls repeat cloud calls and leaves another Job asking", async (decision) => {
  const s = await setup([
    use("GitHub_create_repository", { name: "one" }),
    use("GitHub_create_repository", { name: "two" }),
    say("Done"),
    use("GitHub_create_repository", { name: "next" }),
    say("Done"),
  ]);
  const runId = await s.start();
  const q = await s.pending(runId);
  const [tool] = await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, s.tool.id));
  const subject = { kind: "tool" as const, agentId: s.agent.id, toolId: tool!.id, action: "create_repository", target: toolPermissionTarget(tool!) };
  expect(q.remember).toMatchObject({ scopes: ["run", "always"], subject });
  await s.engine.answer(q.id, { kind: "permission", decision, remember: "run" }, { type: "user", userId: s.context.ownerId });
  await s.until(runId, "succeeded");
  expect(s.calls).toHaveLength(decision === "allow" ? 2 : 0);
  expect(await s.context.db.select().from(questions).where(eq(questions.runId, runId))).toHaveLength(1);
  expect(await permissionsOf(s.context.db, s.agent.id, s.tool.id)).toEqual({ unasked: ["get_logo"], denied: [] });
  const another = await s.start();
  expect((await s.pending(another)).payload).toMatchObject({ kind: "permission", toolName: "GitHub create_repository" });
  await s.engine.answer((await s.pending(another)).id, { kind: "permission", decision: "deny" });
  await s.until(another, "succeeded");
});

test("a cloud Job's tool call that a hold cuts runs once: released, the Job goes on, told that it may have run", async () => {
  const s = await setup([use("GitHub_create_repository", { name: "acme" }), say("Done.")]);
  const { db } = s.context;
  await db.insert(agentToolDecisions).values({ agentId: s.agent.id, toolId: s.tool.id, action: "create_repository", decision: "run" });
  // Held as its server answers: what it answered can't be kept.
  const callAction = s.context.tools.callAction.bind(s.context.tools);
  const cut = vi.spyOn(s.context.tools, "callAction").mockImplementation(async (...args) => {
    const answered = await callAction(...args);
    await setHeld(s.context, true);
    return answered;
  });
  const runId = await s.start();
  await vi.waitFor(async () => expect((await db.select({ heldAt: workspaces.heldAt }).from(workspaces))[0]!.heldAt).not.toBeNull());
  await s.engine.idle();
  const scheduler = new Scheduler(db, s.engine);
  await scheduler.tick();
  expect(s.model.inputs).toHaveLength(1);
  expect((await db.select().from(cloudSessions))[0]).toMatchObject({ status: "running", inFlight: { callId: expect.any(String) } });
  await setHeld(s.context, false);
  // The session's loop lets go on its own time: a later tick finds it if the first came too soon.
  await vi.waitFor(async () => {
    await scheduler.tick();
    expect(s.model.inputs).toHaveLength(2);
  });
  await s.until(runId, "succeeded");
  expect(cut).toHaveBeenCalledTimes(1);
  expect(s.calls).toEqual([["create_repository", { name: "acme" }]]);
  expect(lastTool(s.model.inputs[1]!.items)).toMatchObject({ isError: true, result: expect.stringContaining("may or may not have happened") });
});
