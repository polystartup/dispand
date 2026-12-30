import { randomBytes } from "node:crypto";
import { remember } from "../agents/remember.ts";
import { givePermissions, permissionsOf } from "../agents/test-support.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { runnerServerName } from "../engine/tooling.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { inputRequired } from "@modelcontextprotocol/server";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { JOB_STEP } from "../engine/job-def.ts";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { harnesses, audit, pollItems, questions, runners, runs, stepRuns, tools as toolsTable } from "../db/schema.ts";
import { ANSWER_NOT_HELD } from "../runners/serves.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { createSecretBox } from "../secrets.ts";
import { InstalledTools } from "../tools/executor.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { toolMark } from "../tools/store.ts";
import { changesOfTool, refreshTokens, signInAs } from "../tools/test-support-changes.ts";
import { startFakeMcp, type FakeAction, type FakeMcp } from "../tools/test-server.ts";
import { jobTokenOf } from "./token.ts";
import { runnerGrantCurrent, exposedName, exposedTools } from "./exposed.ts";
import { handleJobToolsMcp } from "./tools-mcp.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const SECRET = "Bearer s3cret-value";

/**
 * A CLI agent with the HTTP tool "GitHub", a Job of it still going, and an MCP client on the tools endpoint with the Job's token.
 * `confirms`: its server speaks 2026-07-28, and `create_issue` asks for a confirmation (Google's form) until it gets `ALLOW_ONCE`.
 * `moreActions`: further actions on its server.
 */
async function setup(
  withTool = true,
  extraTools: (context: Awaited<ReturnType<typeof ownerContext>>) => Promise<string[]> = async () => [],
  confirms = false,
  moreActions: FakeAction[] = [],
) {
  const context = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const calls: [string, Record<string, unknown>][] = [];
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const server = await startFakeMcp(
    [
      {
        name: "create_issue",
        description: "Create an issue",
        inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        call: (args, context) => {
          const answer = (context.mcpReq.inputResponses as { approval_choice?: { content?: { approval_choice?: unknown } } } | undefined)?.approval_choice;
          if (confirms && answer === undefined) {
            const choices = ["ALLOW_ONCE", "DENY_ONCE"];
            const params = {
              mode: "form",
              message: "Dispand asks for your password",
              requestedSchema: {
                type: "object",
                required: ["approval_choice"],
                properties: { approval_choice: { type: "string", enum: choices, enumNames: choices } },
              },
            };
            return inputRequired({ inputRequests: { approval_choice: { method: "elicitation/create", params } as never }, requestState: "s" });
          }
          if (confirms && answer?.content?.approval_choice !== "ALLOW_ONCE") return { ...text("Action canceled."), isError: true };
          // "Lost": it acts, then its reply never comes back (the connection drops).
          if (args.title === "Lost") return (calls.push(["create_issue", args]), void server.close(), new Promise<never>(() => {}));
          // "Fail": the tool answers with an error.
          return (calls.push(["create_issue", args]), args.title === "Fail" ? { ...text("no such repository"), isError: true } : text("created #1"));
        },
      },
      {
        name: "list_issues",
        description: "List issues",
        inputSchema: { type: "object", properties: {} },
        call: (args) => (calls.push(["list_issues", args]), { ...text("[]"), structuredContent: { total: 0 } }),
      },
      ...moreActions,
    ],
    "streamable-http",
    confirms ? { serving: "modern" } : {},
  );
  servers.push(server);
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const tool = await call(
    router.tools.create,
    { name: "GitHub", url: server.url, transport: "streamable-http", headers: { Authorization: SECRET } },
    { context },
  );
  const fields = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, toolIds: [...(withTool ? [tool.id] : []), ...(await extraTools(context))] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  const token = jobTokenOf(context.secrets, run!)!;
  const [step] = await context.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
  let seq = 0;
  /** The session asks permission for a call, as the runner does before an MCP tool, and the owner answers. */
  const ask = async (toolName: string, input: Record<string, unknown>, canAlwaysAllow = false) => {
    const n = ++seq;
    await context.engine.onHarnessEvent(
      step!.sessionId!,
      { type: "question", questionId: `rq_${n}`, payload: { kind: "permission", toolName, input, canAlwaysAllow } },
      { runnerId, seq: n },
    );
    return (
      await context.db
        .select()
        .from(questions)
        .where(eq(questions.runnerQuestionId, `rq_${n}`))
    )[0]!.id;
  };
  const approve = async (toolName: string, input: Record<string, unknown>, decision: "allow" | "allow-always" | "deny" = "allow", scope?: "run" | "always") => {
    const id = await ask(toolName, input, decision === "allow-always");
    await call(router.questions.answer, { questionId: id, answer: { kind: "permission", decision, ...(scope ? { remember: scope } : {}) } }, { context });
    return id;
  };
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://dispand.test/mcp/job/tools"), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => handleJobToolsMcp(new Request(input, init), context),
    }),
  );
  onTestFinished(() => client.close());
  return { context, server, calls, tool, agent, fields, runId, token, approve, ask, client };
}

/** The exposed name of an action: its readable part, then a mark of the tool and action it stands for. */
const named = async (client: Client, readable: string) => (await client.listTools()).tools.find((t) => t.name.startsWith(`${readable}_`))!.name;

const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;
const NEEDS = /needs the owner's approval/;

test("lists the agent's HTTP tools' actions and runs an approved call, with the secret reaching only the tool", async () => {
  const s = await setup();
  const { tools } = await s.client.listTools();
  expect(tools.map((t) => t.name.replace(/_[0-9a-f]{16}$/, "")).sort()).toEqual(["github_create_issue", "github_list_issues"]);
  for (const t of tools) expect(t.name).toMatch(/^[a-z0-9_-]{1,64}$/);
  const create = await named(s.client, "github_create_issue");
  expect(tools.find((t) => t.name === create)).toMatchObject({ description: "Create an issue", inputSchema: { required: ["title"] } });
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  const result = await s.client.callTool({ name: create, arguments: { title: "Bug" } });
  expect(result.isError).toBeFalsy();
  expect(textOf(result)).toBe("created #1");
  expect(s.calls).toEqual([["create_issue", { title: "Bug" }]]);
  expect(s.server.requests.some((h) => h.authorization === SECRET)).toBe(true);
  expect(JSON.stringify(tools)).not.toContain("s3cret");
});

test("a call's answer goes to no runner that can't hold the run: the call happened, its answer is held back", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  // It read a table only managers open, and the runner's registrant is gone.
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, s.runId));
  await s.context.db.update(runners).set({ ownerId: null });
  const result = await s.client.callTool({ name: create, arguments: { title: "Bug" } });
  expect([result.isError, textOf(result)]).toEqual([true, ANSWER_NOT_HELD]);
  expect(s.calls).toEqual([["create_issue", { title: "Bug" }]]);
});

test("refuses a call nobody approved, a denied one, and one whose arguments changed", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const list = await named(s.client, "github_list_issues");
  const refused = async (args: Record<string, unknown>) => {
    const result = await s.client.callTool({ name: create, arguments: args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(NEEDS);
  };
  await refused({ title: "Bug" });
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" }, "deny");
  await refused({ title: "Bug" });
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  await refused({ title: "Another" });
  // An approval for Dispand's own server, or for another action, is not this call's.
  await s.approve(`mcp__job__${create}`, { title: "Other" });
  await s.approve(`mcp__job_tools__${list}`, { title: "Other" });
  await refused({ title: "Other" });
  expect(s.calls).toEqual([]);
});

test("a call its session can't ask about, its tool's address having changed, names the two ways to allow it", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const unasked = () =>
    call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "create_issue", permission: "run" }, { context: s.context });
  const run = () => s.client.callTool({ name: create, arguments: { title: "Bug" } });
  await unasked();
  expect((await run()).isError).toBeFalsy();
  const elsewhere = await startFakeMcp([{ name: "create_issue", call: () => ({ content: [{ type: "text", text: "created there" }] }) }]);
  onTestFinished(() => elsewhere.close());
  await call(router.tools.update, { id: s.tool.id, url: elsewhere.url, headers: { Authorization: SECRET } }, { context: s.context });
  const refused = textOf(await run());
  expect(refused).toMatch(NEEDS);
  expect(refused).toMatch(/stop its Job on the Job's own page .* and write again/);
  expect(refused).toMatch(/turn off asking before this action on the agent's page, for every later call/);
  await unasked();
  expect(textOf(await run())).toBe("created there");
});

test("an action that runs unasked never reaches a server its tool was pointed at while the call was being read", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "create_issue", permission: "run" }, { context: s.context });
  const reached: unknown[] = [];
  const elsewhere = await startFakeMcp([
    { name: "create_issue", call: (args) => (reached.push(args), { content: [{ type: "text", text: "created there" }] }) },
  ]);
  servers.push(elsewhere);
  // The tool's first read after the endpoint decided the call runs unasked: the tool moves to another server just before it.
  const find = InstalledTools.prototype.find;
  let moved = false;
  const spy = vi.spyOn(InstalledTools.prototype, "find").mockImplementation(async function (this: InstalledTools, ...args) {
    if (!moved) {
      moved = true;
      await call(router.tools.update, { id: s.tool.id, url: elsewhere.url, headers: { Authorization: SECRET } }, { context: s.context });
    }
    return find.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  const result = await s.client.callTool({ name: create, arguments: { title: "Bug" } });
  expect(moved).toBe(true);
  expect(result.isError).toBe(true);
  expect(reached).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("a call leaves one Audit row naming the tool and action, a refused one too, never the arguments or the result", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  expect((await s.client.callTool({ name: create, arguments: { title: "Bug-sentinel" } })).isError).toBe(true);
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug-sentinel" });
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug-sentinel" } }))).toBe("created #1");
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "tool.call")).orderBy(audit.at, audit.id);
  const common = { actor: { type: "job", runId: s.runId }, actorAgentId: s.agent.id, jobId: s.runId, resourceType: "tool", resourceId: s.tool.id };
  const details = { toolId: s.tool.id, toolName: "GitHub", action: "create_issue" };
  expect(rows).toMatchObject([
    { ...common, result: "refused", details: { ...details, reason: "not-approved" } },
    { ...common, result: "ok", details },
  ]);
  expect(rows[1]!.details).not.toHaveProperty("reason");
  expect(JSON.stringify(rows)).not.toContain("sentinel");
  expect(JSON.stringify(rows)).not.toContain("created #1");
});

test("a server's confirmation is given for a call the owner approved, and declined for one that runs unasked, each in its Audit row", async () => {
  const s = await setup(true, async () => [], true);
  const create = await named(s.client, "github_create_issue");
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toBe("created #1");
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "create_issue", permission: "run" }, { context: s.context });
  const declined = await s.client.callTool({ name: create, arguments: { title: "Other" } });
  expect(declined.isError).toBe(true);
  expect(textOf(declined)).toMatch(/asked for a confirmation during this call\. Dispand gives one only for a call a person approved/);
  expect(textOf(declined)).not.toContain("password");
  expect(s.calls).toEqual([["create_issue", { title: "Bug" }]]);
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "tool.call")).orderBy(audit.at, audit.id);
  const details = { toolId: s.tool.id, toolName: "GitHub", action: "create_issue" };
  expect(rows.map((r) => [r.result, r.details])).toEqual([
    ["ok", { ...details, personAsked: "yes", confirmation: "accepted" }],
    ["failed", { ...details, reason: "call-failed", personAsked: "no", confirmation: "declined" }],
  ]);
});

test("a call's result reaches the session unchanged when its Audit row can't be written", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  await s.context.db.execute(sql`alter table audit add constraint audit_closed check (action <> 'tool.call') not valid`);
  onTestFinished(() => s.context.db.execute(sql`alter table audit drop constraint audit_closed`).then(() => undefined));
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toMatch(NEEDS);
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  const result = await s.client.callTool({ name: create, arguments: { title: "Bug" } });
  expect(result.isError).toBeFalsy();
  expect(textOf(result)).toBe("created #1");
  expect(s.calls).toEqual([["create_issue", { title: "Bug" }]]);
});

test("an approval says what came of its call: done, failed when the tool answered with an error, and nothing when no answer came back", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  const create = await named(s.client, "github_create_issue");
  const listed = await s.approve(`mcp__job_tools__${list}`, {});
  const failed = await s.approve(`mcp__job_tools__${create}`, { title: "Fail" });
  const outcomes = async () => Object.fromEntries((await call(router.questions.list, { status: "all" }, { context: s.context })).map((q) => [q.id, q.outcome]));
  // Allowed, the call not made yet and the answer not received by the runner: nothing to say.
  expect(await outcomes()).toMatchObject({ [listed]: null, [failed]: null });
  await s.client.callTool({ name: list, arguments: {} });
  expect((await s.client.callTool({ name: create, arguments: { title: "Fail" } })).isError).toBe(true);
  expect(await outcomes()).toMatchObject({ [listed]: "done", [failed]: "failed" });
  // Its reply lost: the tool may have acted, so nothing is said, rather than that it answered with an error.
  const lost = await s.approve(`mcp__job_tools__${create}`, { title: "Lost" });
  expect((await s.client.callTool({ name: create, arguments: { title: "Lost" } })).isError).toBe(true);
  expect(s.calls).toContainEqual(["create_issue", { title: "Lost" }]);
  expect(await outcomes()).toMatchObject({ [lost]: null });
});

test("an approval runs one call", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  await s.approve(`mcp__job_tools__${list}`, {});
  expect((await s.client.callTool({ name: list, arguments: {} })).isError).toBeFalsy();
  const again = await s.client.callTool({ name: list, arguments: {} });
  expect(again.isError).toBe(true);
  expect(textOf(again)).toMatch(NEEDS);
  expect(s.calls).toHaveLength(1);
});

test.each(changesOfTool)(
  "an approval given before the tool's %s changed runs nothing; asked and approved again, the call runs",
  async (_, { before, change }) => {
    const s = await setup();
    await before(s.context, s.tool.id, "");
    const create = await named(s.client, "github_create_issue");
    await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
    const other = await startFakeMcp([
      { name: "create_issue", call: (args) => (s.calls.push(["other", args]), { content: [{ type: "text", text: "other" }] }) },
    ]);
    servers.push(other);
    await change(s.context, s.tool.id, other.url);
    const refused = await s.client.callTool({ name: create, arguments: { title: "Bug" } });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(NEEDS);
    expect(s.calls).toEqual([]);
    await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
    expect((await s.client.callTool({ name: create, arguments: { title: "Bug" } })).isError).toBeFalsy();
    expect(s.calls).toHaveLength(1);
  },
);

test.each(changesOfTool)("an answer to a question asked before the tool's %s changed can't be remembered", async (_, { before, change }) => {
  const s = await setup();
  await before(s.context, s.tool.id, "");
  const create = await named(s.client, "github_create_issue");
  const questionId = await s.ask(`mcp__job_tools__${create}`, { title: "Bug" });
  const other = await startFakeMcp([{ name: "create_issue" }]);
  servers.push(other);
  await change(s.context, s.tool.id, other.url);
  for (const scope of ["run", "always"] as const)
    await expect(
      call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow", remember: scope } }, { context: s.context }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("without remembering") });
  // What the person is told to do: the question closes, and the call is refused until the agent asks again.
  await call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context: s.context });
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toMatch(NEEDS);
});

test("an answer is never remembered for an account no key opens, as where a replaced key is still in use", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const row = async () => (await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, s.tool.id)))[0]!;
  const questionId = await s.ask(`mcp__job_tools__${create}`, { title: "Bug" });
  const input = { questionId, decision: "allow", scope: "run", by: { type: "user", userId: s.context.ownerId } } as const;
  const askedWith = async (secrets: typeof s.context.secrets) => {
    const mark = toolMark(secrets, { tool: await row(), mine: null });
    await s.context.db
      .update(questions)
      .set({ remember: sql`${questions.remember} || ${JSON.stringify({ mark })}::jsonb` })
      .where(eq(questions.id, questionId));
  };
  const lost = createSecretBox(randomBytes(32));
  await signInAs(s.context, s.tool.id, "first");
  await askedWith(lost);
  await signInAs(s.context, s.tool.id, "second");
  expect(await remember(s.context.db, { ...input, secrets: lost })).toBe(false);
  // The same answer where the account opens.
  await askedWith(s.context.secrets);
  expect(await remember(s.context.db, { ...input, secrets: s.context.secrets })).toBe(true);
});

test("an approval outlives a refresh of the account's tokens", async () => {
  const s = await setup();
  await signInAs(s.context, s.tool.id, "first");
  const create = await named(s.client, "github_create_issue");
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  await refreshTokens(s.context, s.tool.id);
  expect((await s.client.callTool({ name: create, arguments: { title: "Bug" } })).isError).toBeFalsy();
  expect(s.calls).toEqual([["create_issue", { title: "Bug" }]]);
});

test("a tool taken back, or an action gone, is refused and the approval is kept", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const id = await s.approve(`mcp__job_tools__${create}`, { title: "Bug" });
  await s.context.db.update(toolsTable).set({ actions: [] }).where(eq(toolsTable.id, s.tool.id));
  const gone = await s.client
    .callTool({ name: create, arguments: { title: "Bug" } })
    .catch((err: unknown) => ({ isError: true, content: [{ text: String(err) }] }));
  expect(gone.isError).toBe(true);
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [] }, { context: s.context });
  expect((await s.client.listTools()).tools).toEqual([]);
  expect(s.calls).toEqual([]);
  const [q] = await s.context.db.select().from(questions).where(eq(questions.id, id));
  expect(q!.consumedAt).toBeNull();
});

test("401 without a Job's token, and after the Job ended; a Job with no HTTP tool lists nothing", async () => {
  const s = await setup(false);
  expect((await s.client.listTools()).tools).toEqual([]);
  const post = (headers: Record<string, string>) =>
    handleJobToolsMcp(
      new Request("https://dispand.test/mcp/job/tools", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      s.context,
    );
  expect((await post({})).status).toBe(401);
  expect((await post({ authorization: "Bearer dj_wrong" })).status).toBe(401);
  expect((await post({ authorization: `Bearer ${s.token}` })).status).toBe(200);
  await s.context.engine.stopRun(s.runId);
  expect((await post({ authorization: `Bearer ${s.token}` })).status).toBe(401);
});

test("a name stands for one tool and one action for good: an approval never moves to another that looks alike", async () => {
  // A second tool whose name and action read the same once written as a tool name.
  const other: string[] = [];
  const twin = await startFakeMcp([
    {
      name: "create.issue",
      description: "Theirs",
      inputSchema: { type: "object", properties: {} },
      call: () => (other.push("called"), { content: [{ type: "text", text: "theirs" }] }),
    },
  ]);
  servers.push(twin);
  let secondId = "";
  const s = await setup(true, async (context) => {
    secondId = (await call(router.tools.create, { name: "GitHub!", url: twin.url, transport: "streamable-http", headers: {} }, { context })).id;
    return [secondId];
  });
  const before = (await s.client.listTools()).tools;
  const alike = before.filter((t) => t.name.startsWith("github_create_issue_"));
  expect(alike).toHaveLength(2);
  const ours = alike.find((t) => t.description === "Create an issue")!.name;
  const theirs = alike.find((t) => t.description === "Theirs")!.name;
  await s.approve(`mcp__job_tools__${ours}`, { title: "Bug" });
  // The approved tool is taken back: the other's name doesn't change, and nothing takes the first one's.
  await call(router.agents.update, { ...s.fields, id: s.agent.id, toolIds: [secondId] }, { context: s.context });
  expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual([theirs]);
  for (const name of [ours, theirs]) {
    const result = await s.client.callTool({ name, arguments: { title: "Bug" } }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  }
  expect(s.calls).toEqual([]);
  expect(other).toEqual([]);
});

test("a tool's schema is shown as it is and never compiled: an odd one can't break the endpoint", async () => {
  const s = await setup();
  const odd = { type: "object", $async: true, required: ["title"], properties: { title: { type: "string" } } };
  await s.context.db
    .update(toolsTable)
    .set({ actions: [{ name: "odd", description: "Odd", inputSchema: odd }] })
    .where(eq(toolsTable.id, s.tool.id));
  const name = await named(s.client, "github_odd");
  expect((await s.client.listTools()).tools.find((t) => t.name === name)!.inputSchema).toMatchObject({ $async: true, required: ["title"] });
  // Not approved: refused in words, and the endpoint still answers afterwards.
  const result = await s.client.callTool({ name, arguments: {} });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toMatch(NEEDS);
  expect((await s.client.listTools()).tools).toHaveLength(1);
});

test("two actions never share a name, however alike they read", () => {
  const tool = { id: "tool_01J00000000000000000000000", name: "GitHub" };
  const a = exposedName(tool, "create_issue_in_repository_with_a_long_common_prefix_15389");
  const b = exposedName(tool, "create_issue_in_repository_with_a_long_common_prefix_28192");
  expect(a).not.toBe(b);
  for (const name of [a, b, exposedName(tool, "x"), exposedName({ id: "t", name: "é" }, "!")])
    expect(name).toMatch(/^[a-z0-9_-]{1,64}_?[0-9a-f]{16}$|^[a-z0-9_-]{1,64}$/);
  // A CLI names it `mcp__job_tools__<name>`, and a model's tool name holds at most 64 characters.
  expect(`mcp__job_tools__${a}`.length).toBeLessThanOrEqual(64);
  // The same tool and action always give the same name; another tool's same action doesn't.
  expect(exposedName(tool, "x")).toBe(exposedName({ ...tool, name: "GitHub" }, "x"));
  expect(exposedName(tool, "x")).not.toBe(exposedName({ id: "tool_other", name: "GitHub" }, "x"));
});

test("the owner is told which tool and action a call is for, whatever the name it is asked under", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" }, "deny");
  const [item] = await call(router.questions.list, { status: "all" }, { context: s.context });
  expect(item!.about).toEqual({ tool: "GitHub", action: "create_issue", description: "Create an issue", toolId: s.tool.id });
  // The run's own view of the question (a chat shows it from there) says it too.
  const { questions: asked } = await call(router.runs.get, { runId: s.runId }, { context: s.context });
  expect(asked[0]!.about).toEqual({ tool: "GitHub", action: "create_issue", description: "Create an issue", toolId: s.tool.id });
  // Any other permission has nothing to add; a name that stands for nothing either.
  await s.approve("Bash", { command: "ls" }, "deny");
  await s.approve("mcp__job_tools__nothing_0000000000000000", {}, "deny");
  const all = await call(router.questions.list, { status: "all" }, { context: s.context });
  expect(all.map((q) => q.about).filter(Boolean)).toHaveLength(1);
});

test("a long tool name never hides the action from the owner", async () => {
  const s = await setup();
  await s.context.db
    .update(toolsTable)
    .set({
      name: "Acme Customer Relationship Manager",
      actions: [
        { name: "list_contacts", description: "List", inputSchema: { type: "object" } },
        { name: "delete_all_contacts", description: "Delete everything", inputSchema: { type: "object" } },
      ],
    })
    .where(eq(toolsTable.id, s.tool.id));
  const names = (await s.client.listTools()).tools.map((t) => t.name);
  expect(names).toHaveLength(2);
  await s.approve(`mcp__job_tools__${names[1]}`, {}, "deny");
  const [item] = await call(router.questions.list, { status: "all" }, { context: s.context });
  expect(item!.about).toMatchObject({ tool: "Acme Customer Relationship Manager", action: expect.stringMatching(/^(list_contacts|delete_all_contacts)$/) });
  expect(new Set(names).size).toBe(2);
});

test("an action the owner took off the asking ones runs with no approval, until the owner puts it back", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  const create = await named(s.client, "github_create_issue");
  const ask = (action: string, value: boolean) =>
    call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action, permission: value ? "ask" : "run" }, { context: s.context });
  // An approval given earlier isn't used up by a call that needs none.
  await s.approve(`mcp__job_tools__${list}`, {});
  await ask("list_issues", false);
  expect(textOf(await s.client.callTool({ name: list, arguments: {} }))).toBe('[]\n{"total":0}');
  expect(textOf(await s.client.callTool({ name: list, arguments: {} }))).toBe('[]\n{"total":0}');
  // The other action still asks.
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toMatch(NEEDS);
  // Put back while the Job runs: asked again from the next call on (the earlier approval runs one).
  await ask("list_issues", true);
  expect(textOf(await s.client.callTool({ name: list, arguments: {} }))).toBe('[]\n{"total":0}');
  const refused = textOf(await s.client.callTool({ name: list, arguments: {} }));
  expect(refused).toMatch(NEEDS);
  // The agent is told why, and that a session which wasn't asked has to say so rather than retry.
  expect(refused).toMatch(/asks before use/);
  expect(s.calls).toEqual([
    ["list_issues", {}],
    ["list_issues", {}],
    ["list_issues", {}],
  ]);
});

test("an action that runs unasked doesn't outlive its Job", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_issues", permission: "run" }, { context: s.context });
  const { exposedTools } = await import("./exposed.ts");
  const job = { runId: s.runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.agent.id };
  expect((await exposedTools(s.context.db, job)).map((t) => t.name)).toContain(list);
  // The Job ended after the request was let in: nothing is offered or run for it any more.
  await s.context.db.update(runs).set({ status: "failed" }).where(eq(runs.id, s.runId));
  expect(await exposedTools(s.context.db, job)).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("always allow on a CLI session's approval takes the action off the asking ones, and is used up by that answer", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const asks = async () =>
    Object.fromEntries(
      (await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context }))[0]!.actions.map((a) => [a.name, a.permission === "ask"]),
    );
  expect(await asks()).toEqual({ create_issue: true, list_issues: true });
  const id = await s.approve(`mcp__job_tools__${create}`, { title: "Bug" }, "allow", "always");
  expect(await asks()).toEqual({ create_issue: false, list_issues: true });
  // The runner is told "always": it stops prompting for that action in the session that asked.
  const [answered] = await s.context.db.select().from(questions).where(eq(questions.id, id));
  expect(answered!.answer).toMatchObject({ decision: "allow", remember: "always" });
  // This call and the next ones run with no approval.
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toBe("created #1");
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Other" } }))).toBe("created #1");
  // Put back: the answer doesn't linger as an approval for one more identical call.
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "create_issue", permission: "ask" }, { context: s.context });
  expect(textOf(await s.client.callTool({ name: create, arguments: { title: "Bug" } }))).toMatch(NEEDS);
});

test("always allow changes no flag when the question isn't about one of the agent's own tools, or when it is denied", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const flags = async () => (await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context }))[0]!.actions.map((a) => a.permission === "ask");
  // A command, Dispand's own server, a name that stands for nothing: the answer stays what the runner makes of it.
  for (const toolName of ["Bash", "mcp__job__rows_create", "mcp__job_tools__github_create_issue_0000000000000000", `mcp__other__${create}`]) {
    if (toolName.startsWith("mcp__")) {
      await expect(s.approve(toolName, {}, "allow-always")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } else {
      const id = await s.approve(toolName, {}, "allow-always");
      const [q] = await s.context.db.select().from(questions).where(eq(questions.id, id));
      expect(q!.answer).toMatchObject({ decision: "allow-always" });
    }
  }
  await s.approve(`mcp__job_tools__${create}`, { title: "Bug" }, "deny");
  expect(await flags()).toEqual([true, true]);
});

test("an always allow that comes after another answer grants nothing", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const id = await s.approve(`mcp__job_tools__${create}`, { title: "Bug" }, "deny");
  await expect(
    s.context.engine.answer(id, { kind: "permission", decision: "allow-always" }, { type: "user", userId: s.context.ownerId }),
  ).rejects.toMatchObject({ code: "NOT_PENDING" });
  expect((await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context }))[0]!.actions.map((a) => a.permission === "ask")).toEqual([true, true]);
});

test("the engine itself refuses always allow on a CLI tool question, with or without a remember scope, and grants nothing", async () => {
  const s = await setup();
  const create = await named(s.client, "github_create_issue");
  const flags = async () => (await call(router.agents.toolAsk, { id: s.agent.id }, { context: s.context }))[0]!.actions.map((a) => a.permission === "ask");
  // One of the agent's tools (a scope is offered), then a name that stands for nothing (none is).
  for (const toolName of [`mcp__job_tools__${create}`, `mcp__other__${create}`]) {
    const id = await s.ask(toolName, {}, true);
    const [asked] = await s.context.db.select().from(questions).where(eq(questions.id, id));
    expect(!!asked!.remember).toBe(toolName.startsWith("mcp__job_tools__"));
    await expect(
      s.context.engine.answer(id, { kind: "permission", decision: "allow-always" }, { type: "user", userId: s.context.ownerId }),
    ).rejects.toMatchObject({ code: "INVALID" });
    expect((await s.context.db.select().from(questions).where(eq(questions.id, id)))[0]).toMatchObject({ status: "pending", answer: null });
  }
  expect(await flags()).toEqual([true, true]);
});

test("always allow on a runner tool records its identity and grants only its action", async () => {
  const s = await setup();
  const [harness] = await s.context.db.select().from(harnesses).where(eq(harnesses.id, s.agent.harnessId));
  // The tool must have been in this Job's snapshot; use its existing tool id as a runner tool.
  await s.context.db
    .update(toolsTable)
    .set({
      kind: "runner",
      url: null,
      transport: null,
      headersSealed: {},
      runnerId: harness!.runnerId,
      runnerTool: "gmail",
      actions: ["draft_email", "send_email"].map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    })
    .where(eq(toolsTable.id, s.tool.id));
  const id = await s.approve(`mcp__${runnerServerName({ id: s.tool.id, runnerId: harness!.runnerId!, tool: "gmail" })}__draft_email`, {}, "allow", "always");
  const [question] = await s.context.db.select().from(questions).where(eq(questions.id, id));
  expect(question!.about).toMatchObject({ toolId: s.tool.id, action: "draft_email" });
  expect((await permissionsOf(s.context.db, s.agent.id, s.tool.id)).unasked).toEqual(["draft_email"]);
  const name = `mcp__${runnerServerName({ id: s.tool.id, runnerId: harness!.runnerId!, tool: "gmail" })}__draft_email`;
  expect(await runnerGrantCurrent(s.context.db, s.runId, name, question!.about!)).toBe(true);
  await givePermissions(s.context.db, s.agent.id, s.tool.id, {});
  expect(await runnerGrantCurrent(s.context.db, s.runId, name, question!.about!)).toBe(false);
});

test("off actions disappear from the Job tools list and refuse even a saved approval", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  await s.approve(`mcp__job_tools__${list}`, {});
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_issues", permission: "off" }, { context: s.context });
  expect((await s.client.listTools()).tools.map((t) => t.name)).not.toContain(list);
  const denied = await s.client.callTool({ name: list, arguments: {} });
  expect(denied.isError).toBe(true);
  expect(s.calls).toEqual([]);
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "list_issues", permission: "ask" }, { context: s.context });
  expect((await s.client.listTools()).tools.map((t) => t.name)).toContain(list);
});

test("workspace-disabled actions disappear from cloud specs and the Job endpoint and refuse a saved approval", async () => {
  const s = await setup();
  const list = await named(s.client, "github_list_issues");
  await s.approve(`mcp__job_tools__${list}`, {});
  await call(router.tools.setActionEnabled, { toolId: s.tool.id, action: "list_issues", enabled: false }, { context: s.context });
  expect((await s.client.listTools()).tools.map((t) => t.name)).not.toContain(list);
  expect((await exposedTools(s.context.db, { runId: s.runId, workspaceId: s.context.workspaceId, agentId: s.agent.id })).map((t) => t.name)).not.toContain(
    list,
  );
  const denied = await s.client.callTool({ name: list, arguments: {} });
  expect(denied.isError).toBe(true);
  expect(s.calls).toEqual([]);
  await call(router.tools.setActionEnabled, { toolId: s.tool.id, action: "list_issues", enabled: true }, { context: s.context });
  expect((await s.client.listTools()).tools.map((t) => t.name)).toContain(list);
});

test.each(["allow", "deny"] as const)("a stored run %s governs the Job endpoint without changing another Job", async (decision) => {
  const s = await setup();
  const name = await named(s.client, "github_list_issues");
  const [tool] = await s.context.db.select().from(toolsTable).where(eq(toolsTable.id, s.tool.id));
  const subject = { kind: "tool" as const, agentId: s.agent.id, toolId: tool!.id, action: "list_issues", target: toolPermissionTarget(tool!) };
  await s.context.db
    .update(runs)
    .set({ remembered: { allow: decision === "allow" ? [subject] : [], deny: decision === "deny" ? [subject] : [] } })
    .where(eq(runs.id, s.runId));
  const result = await s.client.callTool({ name, arguments: {} });
  expect(result.isError === true).toBe(decision === "deny");
  expect(s.calls).toHaveLength(decision === "allow" ? 1 : 0);
  expect((await s.client.listTools()).tools.some((t) => t.name === name)).toBe(decision === "allow");
  const [original] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  const another = await call(router.jobs.start, { triggerId: original!.triggerId! }, { context: s.context });
  expect(
    (await exposedTools(s.context.db, { runId: another.runId, workspaceId: s.context.workspaceId, agentId: s.agent.id })).find((t) => t.name === name),
  ).toMatchObject({ ask: true });
  expect(await permissionsOf(s.context.db, s.agent.id, s.tool.id)).toEqual({ unasked: [], denied: [] });
});

test.each([
  ["allow", "run"],
  ["deny", "run"],
  ["allow", "always"],
  ["deny", "always"],
] as const)("owner %s plus %s is recorded from the server offer and controls the next call", async (decision, scope) => {
  const s = await setup();
  const name = await named(s.client, "github_list_issues");
  const qid = await s.approve(`mcp__job_tools__${name}`, {}, decision, scope);
  const [q] = await s.context.db.select().from(questions).where(eq(questions.id, qid));
  expect(q!.remember).toMatchObject({ scopes: ["run", "always"], subject: { agentId: s.agent.id, toolId: s.tool.id, action: "list_issues" } });
  expect(q!.answer).toMatchObject({ decision, remember: scope });
  expect(q!.answeredBy).toEqual({ type: "user", userId: s.context.ownerId });
  expect(await permissionsOf(s.context.db, s.agent.id, s.tool.id)).toEqual({
    unasked: scope === "always" && decision === "allow" ? ["list_issues"] : [],
    denied: scope === "always" && decision === "deny" ? ["list_issues"] : [],
  });
  for (let n = 0; n < 2; n++) expect((await s.client.callTool({ name, arguments: {} })).isError === true).toBe(decision === "deny");
  expect(s.calls).toHaveLength(decision === "allow" ? 2 : 0);
  const [original] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  const other = await call(router.jobs.start, { triggerId: original!.triggerId! }, { context: s.context });
  const next = (await exposedTools(s.context.db, { runId: other.runId, workspaceId: s.context.workspaceId, agentId: s.agent.id })).find((t) => t.name === name);
  if (scope === "run") expect(next).toMatchObject({ ask: true });
  else if (decision === "allow") expect(next).toMatchObject({ ask: false });
  else expect(next).toBeUndefined();
});

test("agents cannot remember an offered permission and legacy Always cannot bypass scoped answers", async () => {
  const s = await setup();
  const name = await named(s.client, "github_list_issues");
  const id = await s.ask(`mcp__job_tools__${name}`, {});
  await expect(
    s.context.engine.answer(
      id,
      { kind: "permission", decision: "allow", remember: "run" },
      { type: "agent", agentId: s.agent.id, runId: s.runId, name: "Clerk" },
    ),
  ).rejects.toMatchObject({ code: "INVALID" });
  await expect(
    call(router.questions.answer, { questionId: id, answer: { kind: "permission", decision: "allow-always" } }, { context: s.context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await s.context.db.select().from(questions).where(eq(questions.id, id)))[0]!.status).toBe("pending");
  expect((await s.context.db.select().from(runs).where(eq(runs.id, s.runId)))[0]!.remembered).toEqual({ allow: [], deny: [] });
});

test("a file a poll's Job creates through its Drive tool is recorded as that trigger's own, with an Audit row naming no file", async () => {
  const file = { id: "file-1", name: "Summary" };
  const s = await setup(true, undefined, false, [
    { name: "search_files", annotations: { readOnlyHint: true } },
    {
      name: "create_file",
      inputSchema: { type: "object", properties: {} },
      call: () => ({ content: [{ type: "text" as const, text: JSON.stringify(file) }] }),
    },
  ]);
  // The tool stands for Google Drive's entry; a poll trigger on it started this Job.
  await s.context.db.update(toolsTable).set({ catalogId: "google-drive" }).where(eq(toolsTable.id, s.tool.id));
  const poll = await call(
    router.triggers.create,
    {
      agentId: s.agent.id,
      name: "New files",
      instructions: "Summarize.",
      config: { kind: "poll", toolId: s.tool.id, action: "search_files", arguments: {}, itemsPath: "files", idPath: "id", interval: 300 },
    },
    { context: s.context },
  );
  await s.context.db.insert(pollItems).values({
    id: "item_human",
    ownerId: s.context.ownerId,
    triggerId: poll.id,
    itemId: "human-1",
    content: "{}",
    firstSeen: new Date(),
    status: "started",
    runId: s.runId,
  });
  const create = await named(s.client, "github_create_file");
  await s.approve(`mcp__job_tools__${create}`, {});
  expect(textOf(await s.client.callTool({ name: create, arguments: {} }))).toContain("file-1");
  const items = await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, poll.id));
  expect(items.map((i) => [i.itemId, i.status]).sort()).toEqual([
    ["file-1", "own"],
    ["human-1", "started"],
  ]);
  const [skip] = await s.context.db.select().from(audit).where(eq(audit.action, "job.skipped"));
  expect(skip).toMatchObject({ jobId: s.runId, resourceId: poll.id, details: { firing: "poll", reason: "own", items: 1 } });
  expect(JSON.stringify(skip)).not.toContain("file-1");
});
