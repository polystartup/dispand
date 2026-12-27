import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { call } from "@orpc/server";
import { router } from "@dispand/domain";
import { JOB_SERVER_NAME, type QuestionPayload, type SessionStart } from "@dispand/runner-protocol";
import { expect, onTestFinished, test } from "vitest";
import { givePermissions } from "../../../packages/domain/src/agents/test-support.ts";
import { questions } from "../../../packages/domain/src/db/schema.ts";
import { sentence } from "../../../packages/domain/src/messages/index.ts";
import { handleJobToolsMcp } from "../../../packages/domain/src/platform/tools-mcp.ts";
import { startedJob, waitFor } from "../../../packages/domain/src/runners/test-support-runner.ts";
import { createMcpConnector } from "../../../packages/domain/src/tools/mcp.ts";
import { finishToolAuthorization } from "../../../packages/domain/src/tools/oauth.ts";
import { startFakeAuthServer } from "../../../packages/domain/src/tools/test-auth-server.ts";
import { type FakeAction, startFakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { toolPolicy } from "./tool-policy.ts";

// When a live CLI chat asks before it uses a person's private account: what its start lets run unasked, by the runner's own
// policy (`toolPolicy`), against what the server's endpoint (`/mcp/job/tools`) allows at the call.

const NOTE = /^You haven't allowed this agent to use your Mail account yet\./;

/** A tool "Mail" of private accounts on an agent that runs its `echo` unasked, and that agent's chats on a runner. */
async function setup() {
  const s = await startedJob({ chat: true });
  const context = { ...s.context, tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const as = await startFakeAuthServer({ metadataDocuments: true });
  onTestFinished(as.close);
  const actions: FakeAction[] = [{ name: "echo", annotations: { readOnlyHint: true }, call: () => ({ content: [{ type: "text", text: "echoed" }] }) }];
  const mcp = await startFakeMcp(actions, "streamable-http", { oauth: { authorizationServer: as.url, accepts: (t: string) => as.accepts(t) } });
  onTestFinished(mcp.close);
  const mail = { name: "Mail", url: mcp.url, transport: "streamable-http" as const, headers: {}, auth: "oauth" as const, signInMode: "private" as const };
  const { id } = await call(router.tools.create, mail, { context });
  const connect = async () => {
    const { url } = await call(router.tools.authorize, { id }, { context });
    const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
    expect(await finishToolAuthorization(context, context.ownerId, back.searchParams)).toEqual({ toolId: id, ok: true });
  };
  const disconnect = () => call(router.tools.disconnectMine, { id }, { context });
  // Its manager lists its actions with their own account, then has none.
  await connect();
  await call(router.tools.refresh, { id }, { context });
  await disconnect();
  const { harnessId, name } = await call(router.agents.get, { id: s.agentId }, { context });
  await call(router.agents.update, { id: s.agentId, name, harnessId, systemPrompt: "", toolIds: [id] }, { context });
  await givePermissions(context.db, s.agentId, id, { unasked: ["echo"], denied: [], chosen: true });
  const remove = () => call(router.tools.removeAllowedAgent, { id, agentId: s.agentId }, { context });

  const starts = () => s.machine.took.flatMap((m) => (m.type === "session.start" ? [m.start] : []));
  const turn = (sessionId: string) => {
    s.runner().emit(sessionId, { type: "turn-start", turnId: "t", interruptible: true });
    s.runner().emit(sessionId, { type: "text", delta: "Done." });
    s.runner().emit(sessionId, { type: "turn-end", turnId: "t" });
  };
  /** A session started, as the CLI holds it: its policy, made once from its start. */
  const session = (start: SessionStart) => {
    const policy = toolPolicy(start, { harness: "claude-code", jobServer: JOB_SERVER_NAME, unasked: start.unasked ?? [], bypass: false, forbidden: [] });
    return {
      id: start.sessionId,
      /** The model calls the tool: whether its person was asked, with which note, and what the call gave. They allow it. */
      async use() {
        const client = new Client({ name: "cli", version: "1.0.0" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL("https://dispand.test/mcp/job/tools"), {
            requestInit: { headers: { authorization: `Bearer ${start.jobToken}` } },
            fetch: (input, init) => handleJobToolsMcp(new Request(input, init), context),
          }),
        );
        const { name } = (await client.listTools()).tools[0]!;
        const toolName = `mcp__job_tools__${name}`;
        let note: string | undefined;
        let asked = false;
        const ask = async (payload: QuestionPayload) => {
          asked = true;
          // a test-only question id, no secret (a Semgrep false positive)
          // nosemgrep
          const questionId = `rq_${Math.random()}`;
          s.runner().emit(start.sessionId, { type: "question", questionId, payload });
          const q = await waitFor(async () => {
            const found = (await context.db.select().from(questions)).find((row) => row.runnerQuestionId === questionId);
            expect(found).toBeDefined();
            return found!;
          });
          note = q.about?.note && sentence(q.about.note);
          const answer = { kind: "permission" as const, decision: "allow" as const };
          await call(router.questions.answer, { questionId: q.id, answer }, { context });
          return answer;
        };
        expect(await policy.decide({ name: toolName, input: {} }, ask)).toEqual({ allow: true });
        const result = await client.callTool({ name, arguments: {} });
        await client.close();
        return { asked, note, text: (result.content as { text: string }[])[0]!.text };
      },
    };
  };
  const chat = async () => {
    const n = starts().length;
    const { runId } = await call(router.jobs.start, { triggerId: s.triggerId }, { context });
    await waitFor(() => expect(starts()).toHaveLength(n + 1));
    const first = session(starts()[n]!);
    let current = first.id;
    /** Its person's next message: the session it goes to, a new one or the same (null). */
    const say = async (text: string) => {
      const [before, sent] = [starts().length, s.machine.took.length];
      turn(current);
      await waitFor(async () => {
        const step = (await call(router.runs.get, { runId }, { context })).steps.find((st) => st.turnStatus === "idle");
        expect(step).toBeDefined();
      });
      await call(router.runs.sendChat, { runId, text }, { context });
      await waitFor(() => expect(s.machine.took.slice(sent).some((m) => m.type === "session.start" || m.type === "session.send")).toBe(true));
      const next = starts()[before];
      if (!next) return null;
      current = next.sessionId;
      return session(next);
    };
    return { runId, first, say };
  };
  /** A chat whose agent its person has allowed: its session runs `echo` without asking. */
  const allowedChat = async () => {
    await connect();
    expect((await (await chat()).first.use()).text).toContain("echoed");
    const c = await chat();
    expect(await c.first.use()).toMatchObject({ asked: false, text: expect.stringContaining("echoed") as string });
    return c;
  };
  return { ...s, turn, context, connect, disconnect, remove, chat, allowedChat };
}

test("a chat begun before its person connects asks them in the same session once they have", async () => {
  const s = await setup();
  const { first, say } = await s.chat();
  expect(await first.use()).toMatchObject({ asked: true, note: undefined, text: expect.stringContaining("needs your own sign-in") as string });
  await s.connect();
  expect(await first.use()).toMatchObject({ asked: true, note: expect.stringMatching(NOTE) as string, text: expect.stringContaining("echoed") as string });
  expect(await say("Again")).toBeNull();
});

test("a live chat of an agent its person removed starts a new session at their next message, which asks", async () => {
  const s = await setup();
  const { first, say } = await s.allowedChat();
  await s.remove();
  // The session under way can't ask: the call is refused, and says what makes one that can.
  const { asked, text } = await first.use();
  expect(asked).toBe(false);
  expect(text).toMatch(/needs the owner's approval/);
  expect(text).toMatch(/write again in this conversation/);
  expect(text).not.toMatch(/turn off asking/);
  const next = await say("Go on");
  expect(next?.id).not.toBe(first.id);
  expect(await next!.use()).toMatchObject({ asked: true, note: expect.stringMatching(NOTE) as string, text: expect.stringContaining("echoed") as string });
  // Once only: that session goes on.
  expect(await say("And again")).toBeNull();
});

test.each(["again", "after a disconnection"])("a live chat of a person who connects %s starts a new session at their next message, which asks", async (how) => {
  const s = await setup();
  const { first, say } = await s.allowedChat();
  if (how !== "again") await s.disconnect();
  await s.connect();
  expect(await first.use()).toMatchObject({ asked: false, text: expect.stringMatching(/write again in this conversation/) as string });
  const next = await say("Go on");
  expect(next?.id).not.toBe(first.id);
  expect(await next!.use()).toMatchObject({ asked: true, note: expect.stringMatching(NOTE) as string, text: expect.stringContaining("echoed") as string });
});

test("a live chat with no use of that account keeps its session", async () => {
  const s = await setup();
  // Begun before the agent had the tool: its session holds none.
  const { runId, sessionId } = s;
  await s.allowedChat();
  await s.remove();
  await s.connect();
  s.turn(sessionId);
  await waitFor(async () => expect(await s.row()).toMatchObject({ turnStatus: "idle" }));
  await call(router.runs.sendChat, { runId, text: "Hello" }, { context: s.context });
  await waitFor(() => expect(s.machine.took.at(-1)).toMatchObject({ type: "session.send", sessionId }));
});
