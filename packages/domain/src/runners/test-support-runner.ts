// Test support: a runner on a real WebSocket to the test context's hub, scripted by its test. The
// hub and the engine are real; the runner takes a session's numbered inputs by the runner's own rule
// (`ReceivedInputs`, protocol 43), can cut its connection when a frame of a chosen type comes (before
// reading it, or before its receipt goes), hold its receipts, and run a script's CLI.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import {
  type HarnessEvent,
  parseServerMessage,
  PROTOCOL_VERSION,
  ReceivedInputs,
  type RunnerToServer,
  type ServerToRunner,
  SESSION_NOT_RUNNING,
  type SubscriptionStatus,
} from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { agentConsults, agents, agentSkills, questions, skillPackages, stepRuns, subscriptionEnrollments, tools } from "../db/schema.ts";
import { runnerServerName } from "../engine/tooling.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, ownerContext, pairRunner, pendingQuestion } from "./test-support.ts";
import { upgradeRunner } from "./upgrade.ts";

export type Numbered = Extract<ServerToRunner, { n: number }>;

/** What crosses a socket and the database takes longer on PostgreSQL than the default wait. */
export const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });

type Permissions = Extract<ServerToRunner, { type: "session.permissions" }>;

/**
 * What every runner connection of one test shares: its event seqs (which keep growing), every numbered frame it got, what
 * each session took, every permissions update, and the subscriptions it reports signed in.
 */
type Machine = {
  seq: number;
  seen: Numbered[];
  took: Numbered[];
  frames: ServerToRunner["type"][];
  permissions: Permissions[];
  subscriptions?: SubscriptionStatus[];
  /** What its next hellos say besides: its CLIs, and the seq of the last event it brings back (none by default). */
  clis?: Extract<RunnerToServer, { type: "hello" }>["clis"];
  lastSeq?: number;
};

/** One connection of the scripted runner. */
export class ScriptedRunner {
  readonly ws: WebSocket;
  readonly inputs = new ReceivedInputs();
  /** Set to cut the connection at the next numbered frame of this type: `before` it is read, or `receipt` once taken, before its receipt goes. */
  cut: { type: Numbered["type"]; at: "before" | "receipt" } | undefined;
  /** Set once its `cut` ended the connection. */
  wasCut = false;
  /** While set, receipts wait (`release`): taken, said later. */
  holding = false;
  /** Set to reply "not running" to an input of a session it doesn't hold, once per session on this connection, as a runner does. */
  replyNotRunning = false;
  private readonly toldNotRunning = new Set<string>();
  private readonly held: (() => void)[] = [];
  readonly closed: Promise<void>;

  constructor(
    url: string,
    token: string,
    private readonly machine: Machine,
    held: { id: string; received: number }[],
  ) {
    for (const { id, received } of held) this.inputs.take(id, received, true);
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) } });
    onTestFinished(() => this.ws.terminate());
    // A refused upgrade fails the test's wait for the runner online, not the process.
    this.ws.on("error", () => {});
    this.closed = new Promise((resolve) => this.ws.once("close", () => resolve()));
    this.ws.on("open", () =>
      this.send({
        type: "hello",
        runnerVersion: "0.0.0-test",
        clis: {
          claude: "2.1.248",
          codex: { version: "0.166.0", signedIn: true },
          ...(machine.subscriptions ? { subscriptions: machine.subscriptions } : {}),
          ...machine.clis,
        },
        tools: [],
        sessions: this.inputs.listed(),
        lastSeq: machine.lastSeq ?? 0,
      }),
    );
    this.ws.on("message", (data) => {
      // ws hands a message, text or binary, as one Buffer.
      const msg = parseServerMessage((data as Buffer).toString());
      this.machine.frames.push(msg.type);
      if (msg.type === "session.permissions") this.machine.permissions.push(msg);
      if (!("n" in msg)) return;
      this.machine.seen.push(msg);
      if (this.cut?.type === msg.type && this.cut.at === "before") return this.terminate();
      const sessionId = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
      const taken = this.inputs.take(sessionId, msg.n, msg.type === "session.start");
      if (taken === "gap") return this.ws.close(4003, "input gap");
      if (taken === "unheld" && this.replyNotRunning && !this.toldNotRunning.has(sessionId)) {
        this.toldNotRunning.add(sessionId);
        this.emit(sessionId, SESSION_NOT_RUNNING);
      }
      if (taken !== "take") return;
      this.machine.took.push(msg);
      if (this.cut?.type === msg.type) return this.terminate();
      const receipt = () => this.emit(sessionId, { type: "received", n: msg.n });
      if (this.holding) this.held.push(receipt);
      else receipt();
      this.onTaken?.(msg);
    });
  }

  /** Called with each input taken, once receipted (or held): a script's CLI. */
  onTaken: ((msg: Numbered) => void) | undefined;

  /** Its cut: the connection ends, no close handshake. */
  private terminate() {
    this.wasCut = true;
    this.ws.terminate();
  }

  /** Says the receipts held so far, in order. */
  release() {
    this.holding = false;
    for (const receipt of this.held.splice(0)) receipt();
  }

  emit(sessionId: string, event: HarnessEvent) {
    this.send({ type: "event", seq: ++this.machine.seq, sessionId, event });
  }

  private send(msg: RunnerToServer) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

/**
 * A Job on a harness of a paired runner (Claude Code, or a Codex chat), its session started and taken;
 * the runner script connected. Its agent may consult another (`expert`), listed when the Job starts.
 * `personal`: the owner enrolled her subscription of that CLI on the runner, which has no workspace key, and the Job runs on it.
 * With `tool`, its agent has a runner tool (`tool_mail`, served as `server`): the actions `run` lets run unasked, and
 * those `ask` asks about.
 */
export async function startedJob({
  kind = "claude-code",
  chat = false,
  personal = false,
  tool,
  skill,
}: { kind?: "claude-code" | "codex"; chat?: boolean; personal?: boolean; tool?: { run: string[]; ask?: string[] }; skill?: boolean | "community" } = {}) {
  const context = await ownerContext();
  const server = createServer((_req, res) => res.end("ok"));
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`;
  const { runnerId, token } = await pairRunner(context, "Workstation");
  const identity = `sha256:${"a".repeat(64)}`;
  const machine: Machine = {
    seq: 0,
    seen: [],
    took: [],
    frames: [],
    permissions: [],
    ...(personal ? { subscriptions: [{ harness: kind, identity, signInNeeded: false }] } : {}),
  };
  let runner = new ScriptedRunner(url, token, machine, []);
  await waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind, permissionMode: "default" }, { context });
  if (personal)
    await context.db
      .insert(subscriptionEnrollments)
      .values({ id: "enr_1", workspaceId: context.workspaceId, runnerId, userId: context.ownerId, harness: kind, identity });
  if (tool) {
    const actions = [...tool.run, ...(tool.ask ?? [])].map((name) => ({ name, description: "", inputSchema: {} }));
    // Listed already: the runner's catch-up asks it for nothing.
    await context.db.insert(tools).values({
      id: "tool_mail",
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: "Mail",
      kind: "runner",
      runnerId,
      runnerTool: "mail",
      actions,
      refreshedAt: new Date(),
    });
  }
  const agent = await call(
    router.agents.create,
    { name: "Agent", harnessId: harness.id, systemPrompt: "", ...(tool ? { toolIds: ["tool_mail"] } : {}) },
    { context },
  );
  // A skill package of its agent's, in its Job's snapshot (`skillpkg_1`): an ordinary one, or a community one that steers its Jobs.
  if (skill) {
    await context.db.insert(skillPackages).values({
      id: "skillpkg_1",
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: "review-code",
      description: "Reviews.",
      community: skill === "community",
    });
    await context.db.insert(agentSkills).values({ agentId: agent.id, packageId: "skillpkg_1" });
  }
  for (const action of tool?.run ?? [])
    await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_mail", action, permission: "run" }, { context });
  const expert = await call(router.agents.create, { name: "Expert", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, agent.id));
  await context.db.insert(agentConsults).values({ agentId: agent.id, consultedId: expert.id });
  const trigger = await call(
    router.triggers.create,
    { name: "Go", agentId: agent.id, instructions: "Do it", config: { kind: "manual", placement: chat ? "chat" : "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const step = await launchedStep(context.db, runId);
  await waitFor(() => expect(machine.took.map((m) => m.type)).toEqual(["session.start"]));
  const sessionId = step.sessionId;
  const row = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.id, step.id)))[0]!;
  await waitFor(async () => expect((await row()).startDeliveredAt).not.toBeNull());
  runner.emit(sessionId, { type: "cli-session", cliSessionId: "cli-1" });
  /**
   * A new connection of the runner, holding what `held` says; the last one is cut first if still open.
   * `setUp` scripts it before it says hello: its catch-up may send at once.
   */
  const reconnect = async (held: { id: string; received: number }[], setUp?: (runner: ScriptedRunner) => void) => {
    runner.ws.terminate();
    await runner.closed;
    await waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
    const next = new ScriptedRunner(url, token, machine, held);
    runner = next;
    setUp?.(next);
    // Online, or ended by its own cut (its catch-up may have sent what the cut waits for): nothing else counts.
    await waitFor(() => expect(context.hub.isOnline(runnerId) || next.wasCut).toBe(true));
    return next;
  };
  /** The session asks for permission; the owner allows it. */
  let asked = 0;
  const allow = async () => {
    runner.emit(sessionId, {
      type: "question",
      questionId: `q-${++asked}`,
      payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false },
    });
    const q = await pendingQuestion(context.engine, runId);
    await context.engine.answer(q.id, { kind: "permission", decision: "allow" }, { type: "user", userId: context.ownerId });
    return q.id;
  };
  const question = async (id: string) => (await context.db.select().from(questions).where(eq(questions.id, id)))[0]!;
  /**
   * A consult of `expert` the session asked, answered (`text`): recorded as its Job's answer would be, then sent
   * (`Engine.deliver`, as its place's holder) unless `send` is false.
   */
  const consulted = async (text = "Yes, go ahead.", send = true) => {
    const id = `q_consult_${++asked}`;
    await context.db.insert(questions).values({
      id,
      runId,
      stepRunId: step.id,
      sessionId,
      runnerQuestionId: `rq-${asked}`,
      placement: "notifications",
      kind: "consult",
      status: "answered",
      payload: { kind: "consult", agentId: expert.id, question: "Go ahead?" },
      answer: { kind: "consult", outcome: "answered", text },
      answeredAt: new Date(),
      answeredBy: { type: "agent", agentId: expert.id, runId: "run_expert", name: "Expert" },
    });
    if (send) await context.engine.deliver(step.id);
    return id;
  };
  /** The consult right is taken back. */
  const revoke = () => context.db.delete(agentConsults).where(eq(agentConsults.agentId, agent.id));
  return {
    context,
    machine,
    runId,
    runnerId,
    agentId: agent.id,
    triggerId: trigger.id,
    server: runnerServerName({ id: "tool_mail", runnerId, tool: "mail" }),
    sessionId,
    stepId: step.id,
    row,
    reconnect,
    allow,
    question,
    consulted,
    revoke,
    runner: () => runner,
  };
}
