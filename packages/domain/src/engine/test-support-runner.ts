// Test support: a runner on a real WebSocket to the test context's hub, scripted by its test. The
// hub and the engine are real; the runner records the session frames it takes, can cut its
// connection when a frame of a chosen type comes (before reading it), and runs a script's CLI.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import { type HarnessEvent, parseServerMessage, PROTOCOL_VERSION, type RunnerToServer, type ServerToRunner } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { questions, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { pair } from "../runners/pairing.ts";
import { launchedStep, ownerContext, pendingQuestion } from "../runners/test-support.ts";
import { upgradeRunner } from "../runners/upgrade.ts";

/** A frame that goes to a session: its start, a chat message, an answer. */
export type SessionFrame = Extract<ServerToRunner, { type: "session.start" | "session.send" | "session.answer" }>;

/** What crosses a socket and the database takes longer on PostgreSQL than the default wait. */
export const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });

/** What every connection of one test's runner shares: its event seqs (which keep growing), and the session frames it took. */
type Machine = { seq: number; took: SessionFrame[] };

/** One connection of the scripted runner. */
export class ScriptedRunner {
  readonly ws: WebSocket;
  /** Set to cut the connection when a session frame of this type comes, before the runner reads it. */
  cut: { type: SessionFrame["type"] } | undefined;
  /** Set once its `cut` ended the connection. */
  wasCut = false;
  /** Called with each session frame taken: a script's CLI. */
  onTaken: ((msg: SessionFrame) => void) | undefined;
  readonly closed: Promise<void>;

  constructor(
    url: string,
    token: string,
    private readonly machine: Machine,
    liveSessions: string[],
  ) {
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) } });
    onTestFinished(() => this.ws.terminate());
    // A refused upgrade fails the test's wait for the runner online, not the process.
    this.ws.on("error", () => {});
    this.closed = new Promise((resolve) => this.ws.once("close", () => resolve()));
    this.ws.on("open", () =>
      this.send({
        type: "hello",
        runnerVersion: "0.0.0-test",
        clis: { claude: "2.1.248", codex: { version: "0.166.0", signedIn: true } },
        tools: [],
        liveSessions,
        lastSeq: 0,
      }),
    );
    this.ws.on("message", (data) => {
      // ws hands a message, text or binary, as one Buffer.
      const msg = parseServerMessage((data as Buffer).toString());
      if (msg.type !== "session.start" && msg.type !== "session.send" && msg.type !== "session.answer") return;
      if (this.cut?.type === msg.type) {
        this.wasCut = true;
        return this.ws.terminate();
      }
      this.machine.took.push(msg);
      this.onTaken?.(msg);
    });
  }

  emit(sessionId: string, event: HarnessEvent) {
    this.send({ type: "event", seq: ++this.machine.seq, sessionId, event });
  }

  private send(msg: RunnerToServer) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

/** A Job on a Claude Code harness of a paired runner, its session started and taken; the scripted runner connected. */
export async function startedJob() {
  const context = await ownerContext();
  const server = createServer((_req, res) => res.end("ok"));
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`;
  const { pairingCode } = await call(router.runners.create, { name: "Workstation" }, { context });
  const { runnerId, token } = await pair(context.db, pairingCode);
  const machine: Machine = { seq: 0, took: [] };
  let runner = new ScriptedRunner(url, token, machine, []);
  await waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Agent", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { name: "Go", agentId: agent.id, instructions: "Do it", config: { kind: "manual", placement: "button" } },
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
   * A new connection of the runner, reporting `liveSessions`; the last one is cut first if still open.
   * `setUp` scripts it before it says hello: its catch-up may send at once.
   */
  const reconnect = async (liveSessions: string[], setUp?: (runner: ScriptedRunner) => void) => {
    runner.ws.terminate();
    await runner.closed;
    await waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
    const next = new ScriptedRunner(url, token, machine, liveSessions);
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
  return { context, machine, runId, runnerId, sessionId, stepId: step.id, row, reconnect, allow, question, runner: () => runner };
}
