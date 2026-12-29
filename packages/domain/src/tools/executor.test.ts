import { call } from "@orpc/server";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { eq } from "drizzle-orm";
import { tools, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { addRunner, ownerContext } from "../runners/test-support.ts";
import type { ToolStep } from "../workflows/model.ts";
import type { ArgValue } from "./arguments.ts";
import { connectorToolExecutor, InstalledTools, loadToolSchemas } from "./executor.ts";
import { startFakeMcp, type FakeAction, type FakeMcp } from "./test-server.ts";
import { stored, storedSentence } from "../messages/index.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const SECRET = "Bearer s3cret-value";

/** A failed call with its stored message as the English sentence. */
const said = <T extends object>(r: T): T => ("error" in r && typeof r.error === "string" ? { ...r, error: storedSentence(r.error) } : r);

/** `create_repository(name required, private optional)`, recording each call's arguments. */
function github(
  calls: Record<string, unknown>[],
  answer: FakeAction["call"] = () => ({ content: [{ type: "text", text: '{"html_url":"https://x","id":7}' }] }),
): FakeAction {
  return {
    name: "create_repository",
    inputSchema: { type: "object", properties: { name: { type: "string" }, private: { type: "boolean" } }, required: ["name"] },
    call: (args, context) => {
      calls.push(args);
      return answer(args, context);
    },
  };
}

async function setup(action: FakeAction) {
  const context = await ownerContext();
  const server = await startFakeMcp([action]);
  servers.push(server);
  const tool = await call(
    router.tools.create,
    { name: "GitHub", url: server.url, transport: "streamable-http", headers: { Authorization: SECRET } },
    { context },
  );
  const executor = connectorToolExecutor(new InstalledTools(context.db, context.secrets, context.tools));
  const step: ToolStep = { id: "n_tool", key: "github", type: "tool", name: "GitHub", toolId: tool.id, action: "create_repository", inputs: [] };
  const run = (values: Record<string, ArgValue>, s: ToolStep = step) =>
    executor.run({ id: "run_none", workspaceId: context.workspaceId }, s, new Map(Object.entries(values)), new AbortController().signal);
  return { context, server, tool, step, run };
}

test("a tool step calls the action with its coerced values and gives result and fields", async () => {
  const calls: Record<string, unknown>[] = [];
  const { run } = await setup(github(calls));
  expect(await run({ name: "acme", private: "TRUE" })).toEqual({
    ok: true,
    outputs: { result: '{"html_url":"https://x","id":7}', html_url: "https://x", id: "7" },
  });
  expect(calls).toEqual([{ name: "acme", private: true }]);
});

test("a tool step's result is the parts' text alone when the action also answers structured content", async () => {
  const answers = [
    { content: [{ type: "text" as const, text: "3" }], structuredContent: { result: 3 } },
    { content: [{ type: "text" as const, text: "Created issue 5" }], structuredContent: { id: 5 } },
  ];
  const { run } = await setup(github([], () => answers.shift()!));
  expect(await run({ name: "acme" })).toEqual({ ok: true, outputs: { result: "3" } });
  expect(await run({ name: "acme" })).toEqual({ ok: true, outputs: { result: "Created issue 5", id: "5" } });
});

test("a wrong argument type fails without calling the tool", async () => {
  const calls: Record<string, unknown>[] = [];
  const { run } = await setup(github(calls));
  expect(said(await run({ name: "acme", private: "yes" }))).toEqual({ ok: false, error: "“private” must be true or false" });
  expect(said(await run({ name: { skipped: "Brief" } }))).toEqual({ ok: false, error: "“name” has no value (“Brief” was skipped)." });
  expect(calls).toEqual([]);
});

test("an error result fails the step, with the tool's headers redacted", async () => {
  const { run } = await setup(github([], () => ({ content: [{ type: "text", text: `bad token ${SECRET}` }], isError: true })));
  const result = await run({ name: "acme" });
  expect(said(result)).toEqual({ ok: false, error: "The tool answered with an error: bad token ••••" });
  expect(JSON.stringify(result)).not.toContain("s3cret");
});

test("an unreachable tool fails with a short reason, never the header", async () => {
  const { run, server } = await setup(github([]));
  await server.close();
  const result = await run({ name: "acme" });
  expect(said(result)).toEqual({ ok: false, error: `Couldn't reach ${new URL(server.url).host}.` });
});

test("a tool or action that's gone, or another workspace's tool, fails the step", async () => {
  const { run, step, tool, context } = await setup(github([]));
  expect(said(await run({ name: "acme" }, { ...step, action: "delete_repository" }))).toEqual({
    ok: false,
    error: "GitHub no longer has the action “delete_repository”.",
  });
  await context.db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  const executor = connectorToolExecutor(new InstalledTools(context.db, context.secrets, context.tools));
  expect(said(await executor.run({ id: "run_none", workspaceId: "sibling" }, step, new Map([["name", "acme"]]), new AbortController().signal))).toEqual({
    ok: false,
    error: "The step's tool no longer exists.",
  });
  expect(await loadToolSchemas(context.db, "sibling", [tool.id])).toEqual([]);
  expect(await loadToolSchemas(context.db, context.workspaceId, [tool.id])).toMatchObject([{ id: tool.id, name: "GitHub", kind: "http" }]);
  // Owner procedures below need the install's one workspace.
  await context.db.delete(workspaces).where(eq(workspaces.id, "sibling"));
  // Another member's tool of the workspace is the workspace's.
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.update(tools).set({ ownerId: "user_other" }).where(eq(tools.id, tool.id));
  expect(await loadToolSchemas(context.db, context.workspaceId, [tool.id])).toMatchObject([{ id: tool.id }]);
  await context.db.update(tools).set({ ownerId: context.ownerId }).where(eq(tools.id, tool.id));
  await call(router.tools.delete, { id: tool.id }, { context });
  expect(said(await run({ name: "acme" }))).toEqual({ ok: false, error: "The step's tool no longer exists." });
});

test("a runner tool in a Tool step fails without a call", async () => {
  const { context, step } = await setup(github([]));
  const { runnerId } = await addRunner(context, "Workstation");
  await context.db.insert(tools).values({
    id: "tool_fetch",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Fetch",
    kind: "runner",
    runnerId,
    runnerTool: "fetch",
    actions: [{ name: "create_repository", description: "", inputSchema: { type: "object" } }],
  });
  const executor = connectorToolExecutor(new InstalledTools(context.db, context.secrets, context.tools));
  expect(
    await executor.run({ id: "run_none", workspaceId: context.workspaceId }, { ...step, toolId: "tool_fetch" }, new Map(), new AbortController().signal),
  ).toEqual({
    ok: false,
    error: stored("tools.call.onRunner", { name: "Fetch" }),
  });
});

test("a tool call is a span with the tool and the action and how it ended, never its arguments or its answer", async () => {
  const calls: Record<string, unknown>[] = [];
  const { run, tool } = await setup(github(calls, () => ({ content: [{ type: "text", text: "sentinel-tool-answer" }] })));
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  await run({ name: "sentinel-tool-argument" });
  const [span] = t.spans().filter((x) => x.name === "tool.call");
  expect(span!.attributes).toEqual({
    "dispand.tool.id": tool.id,
    "dispand.tool.action": "create_repository",
    "dispand.result": "ok",
    "dispand.tool.sign_in": "shared",
  });
  expect(await t.metrics()).toContainEqual({ name: "dispand.tool.calls", attributes: { "dispand.result": "ok", "dispand.tool.sign_in": "shared" } });
  const all = await t.all();
  for (const sentinel of ["sentinel-tool-argument", "sentinel-tool-answer", SECRET]) expect(all).not.toContain(sentinel);
});

test("workspace-disabled actions refuse workflow steps and calls using cached tool rows", async () => {
  const calls: Record<string, unknown>[] = [];
  const s = await setup(github(calls));
  const installed = new InstalledTools(s.context.db, s.context.secrets, s.context.tools);
  const cached = (await installed.find(s.context.workspaceId, s.tool.id))!;
  await call(router.tools.setActionEnabled, { toolId: s.tool.id, action: "create_repository", enabled: false }, { context: s.context });
  expect(await s.run({ name: "acme" })).toMatchObject({ ok: false, error: expect.stringContaining("disabled") });
  expect(
    await installed.call(cached, { runId: "run_none", agentId: null }, "create_repository", { name: "acme" }, { signal: new AbortController().signal }),
  ).toMatchObject({
    ok: false,
    error: expect.stringContaining("disabled"),
  });
  expect((await installed.find(s.context.workspaceId, s.tool.id))!.actions).toEqual([]);
  expect(calls).toEqual([]);
});

test("a GitHub catalog tool never merges through its server nor approves a review, whatever its permissions; other reviews go", async () => {
  const calls: { action: string; args: Record<string, unknown> }[] = [];
  const action = (name: string): FakeAction => ({
    name,
    inputSchema: { type: "object", properties: { event: { type: "string" }, pullNumber: { type: "number" } } },
    call: (args) => {
      calls.push({ action: name, args });
      return { content: [{ type: "text", text: "done" }] };
    },
  });
  const context = await ownerContext();
  const server = await startFakeMcp([action("merge_pull_request"), action("pull_request_review_write")]);
  servers.push(server);
  const created = await call(
    router.tools.create,
    { name: "GitHub", url: server.url, transport: "streamable-http", headers: { Authorization: SECRET } },
    { context },
  );
  await context.db.update(tools).set({ catalogId: "github" }).where(eq(tools.id, created.id));
  const installed = new InstalledTools(context.db, context.secrets, context.tools);
  const tool = (await installed.find(context.workspaceId, created.id))!;
  const go = (name: string, args: Record<string, unknown>) =>
    installed.call(tool, { runId: "run_none", agentId: null }, name, args, { signal: new AbortController().signal }).then(said);
  expect(await go("merge_pull_request", { pullNumber: 1 })).toMatchObject({
    ok: false,
    error: storedSentence(stored("tools.call.githubMerge", { name: "GitHub" })),
  });
  for (const event of ["APPROVE", " approve "])
    expect(await go("pull_request_review_write", { event, pullNumber: 1 })).toMatchObject({
      ok: false,
      error: storedSentence(stored("tools.call.githubApprove", { name: "GitHub" })),
    });
  expect(calls).toEqual([]);
  expect(await go("pull_request_review_write", { event: "REQUEST_CHANGES", pullNumber: 1 })).toMatchObject({ ok: true });
  expect(calls.map((c) => c.action)).toEqual(["pull_request_review_write"]);
});

test("another tool's actions of the same names go", async () => {
  const calls: Record<string, unknown>[] = [];
  const s = await setup({ ...github(calls), name: "merge_pull_request" });
  expect(await s.run({ name: "x" }, { ...s.step, action: "merge_pull_request" })).toMatchObject({ ok: true });
  expect(calls).toHaveLength(1);
});
