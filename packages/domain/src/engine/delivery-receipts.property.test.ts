import { call } from "@orpc/server";
import { type HarnessEvent, ReceivedInputs, type ServerToRunner, SESSION_NOT_RUNNING } from "@dispand/runner-protocol";
import fc from "fast-check";
import { and, eq, isNull } from "drizzle-orm";
import { expect, test } from "vitest";
import { messages } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { CliHarnessAdapter } from "./cli-harness.ts";
import { Engine } from "./engine.ts";

// Random sends, cuts, copies, reconnects and runner restarts between the real engine and CLI adapter
// and a runner taking inputs by its own rule (`ReceivedInputs`), over a link held in memory. What the
// runner's CLI is given is the evidence, never rows: each message once per session it runs, in order;
// every message given in the end; a lost session's resume gives again what the lost one was given.

type Numbered = Extract<ServerToRunner, { n: number }>;
type Action = "message" | "frame" | "event" | "copy" | "cut" | "reconnect" | "restart" | "settle";

/** The runner's side of one session's life on it: what its CLI was given, in order, by text. */
type Life = { given: string[] };

/** A runner on a link held in memory: one connection at a time, its frames and events in flight in order. */
class MemoryRunner {
  online = true;
  private inputs = new ReceivedInputs();
  /** On the current connection: what the runner holds, as its hello and the writes since say (`RunnerHub.sendInput`). */
  private held = new Map<string, number>();
  private readonly toRunner: Numbered[] = [];
  /** Events not handled by the server yet: kept across a cut (the runner's backlog), lost in a restart. */
  private readonly toServer: [string, HarnessEvent][] = [];
  private seq = 0;
  private readonly toldNotRunning = new Set<string>();
  private turns = 0;
  /** The current connection's catch-up (`reconnect`) while it runs: its id, the sessions it decided, and what waits for the others. */
  private catchUp: { connection: string; decided: Set<string>; waiting: Map<string, { done: Promise<void>; settle(): void }> } | undefined;
  private connections = 0;
  /** The current connection's id, which a start is pinned to (`RunnerHub.readyConnection`). */
  private connection = "conn_0";
  readonly lives: Life[] = [];
  private life: Life | undefined;

  readonly hub: Pick<RunnerHub, "isOnline" | "readyConnection" | "draining" | "send" | "sendInput" | "inputOnItsWay" | "decided" | "decide"> = {
    isOnline: () => this.online,
    draining: async () => null,
    readyConnection: () => (this.online ? this.connection : null),
    send: async () => (this.online ? "conn" : false),
    sendInput: async (_runnerId, msg, on) => {
      if (!this.online) return "offline";
      if (on !== undefined && on !== this.connection) return "moved";
      const id = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
      const held = this.held.get(id);
      if (held !== undefined && msg.n <= held) return "carried";
      if (msg.type !== "session.start" && held !== undefined && msg.n !== held + 1) return "gap";
      if (msg.type !== "session.start" && this.catchUp && !this.catchUp.decided.has(id)) return "undecided";
      if (msg.type === "session.start") this.catchUp?.decided.add(id);
      if (msg.type === "session.start" || held !== undefined) this.held.set(id, msg.n);
      this.toRunner.push(msg);
      return "written";
    },
    inputOnItsWay: (_runnerId, id, n) => this.online && (this.held.get(id) ?? 0) >= n,
    // As the hub's: while the catch-up runs, a session it hasn't decided (or started) waits for its decision or the catch-up's end.
    decided: (_runnerId, id) => {
      const catchUp = this.catchUp;
      if (!this.online || !catchUp || catchUp.decided.has(id)) return null;
      let waiter = catchUp.waiting.get(id);
      if (!waiter) {
        let settle!: () => void;
        waiter = { done: new Promise<void>((resolve) => (settle = resolve)), settle: () => settle() };
        catchUp.waiting.set(id, waiter);
      }
      return waiter.done;
    },
    decide: (_runnerId, connection, id) => {
      if (this.catchUp?.connection !== connection) return;
      this.catchUp.decided.add(id);
      this.catchUp.waiting.get(id)?.settle();
    },
  };

  /** The engine it reports to, set once made (the engine's adapter holds this runner's hub). */
  engine!: Engine;

  constructor(private readonly runnerId: string) {}

  /** The runner takes the next frame in flight, as its CLI would. */
  takeFrame() {
    const msg = this.toRunner.shift();
    if (!msg) return;
    const id = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
    const taken = this.inputs.take(id, msg.n, msg.type === "session.start");
    if (taken === "gap") throw new Error(`a gap on the wire: ${msg.n}`);
    // A session it doesn't hold: "not running", once per connection, as the runner says it (`Sessions.notRunning`).
    if (taken === "unheld" && !this.toldNotRunning.has(id)) {
      this.toldNotRunning.add(id);
      this.toServer.push([id, SESSION_NOT_RUNNING]);
    }
    if (taken !== "take") return;
    this.toServer.push([id, { type: "received", n: msg.n }]);
    if (msg.type === "session.start") {
      this.life = { given: [msg.start.prompt] };
      this.lives.push(this.life);
      this.toServer.push([id, { type: "cli-session", cliSessionId: "cli-1" }]);
    } else if (msg.type === "session.send") this.life!.given.push(msg.text);
    // Each input its own turn: one id per turn, whatever order the events are handled in.
    const turnId = `t${++this.turns}`;
    this.toServer.push([id, { type: "turn-start", turnId, interruptible: true }], [id, { type: "turn-end", turnId }]);
  }

  copyFrame() {
    if (this.toRunner[0]) this.toRunner.unshift(this.toRunner[0]);
  }

  /** The server handles the next event in flight. */
  async handleEvent() {
    const next = this.toServer.shift();
    if (next) await this.engine.onHarnessEvent(next[0], next[1], { runnerId: this.runnerId, seq: ++this.seq });
  }

  /** The connection dies: what was in flight to the runner is lost. */
  cut() {
    this.online = false;
    this.toRunner.length = 0;
  }

  /** The runner's process restarts: it holds no session, and its unacked receipts are gone with it. */
  restart() {
    this.cut();
    this.inputs = new ReceivedInputs();
    this.life = undefined;
    this.toServer.length = 0;
  }

  /** A new connection: its hello, the events before it handled, then the catch-up. */
  async reconnect() {
    this.cut();
    while (this.toServer.length) await this.handleEvent();
    const listed = this.inputs.listed();
    this.held = new Map(listed.map((s) => [s.id, s.received]));
    this.toldNotRunning.clear();
    this.online = true;
    this.connection = `conn_${++this.connections}`;
    const catchUp = {
      connection: this.connection,
      decided: new Set<string>(),
      waiting: new Map<string, { done: Promise<void>; settle(): void }>(),
    };
    this.catchUp = catchUp;
    try {
      await this.engine.reconcile(this.runnerId, listed, catchUp.connection);
    } finally {
      this.catchUp = undefined;
      for (const waiter of catchUp.waiting.values()) waiter.settle();
    }
  }

  /** The session the runner runs now, if any. */
  get live(): Life | undefined {
    return this.life;
  }

  get quiet(): boolean {
    return this.online && !this.toRunner.length && !this.toServer.length;
  }
}

async function chat() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Agent", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { name: "Chat", agentId: agent.id, instructions: "", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const runner = new MemoryRunner(runnerId);
  const engine = new Engine(
    context.db,
    new CliHarnessAdapter(context.db, runner.hub as RunnerHub, context.secrets),
    undefined,
    undefined,
    undefined,
    context.secrets,
  );
  runner.engine = engine;
  return { context, engine, runner, trigger };
}

const actions = fc.array(
  fc.constantFrom<Action>("message", "message", "frame", "frame", "frame", "event", "event", "event", "copy", "cut", "reconnect", "restart", "settle"),
  {
    minLength: 5,
    maxLength: 40,
  },
);

test(
  "each message is given once per session the runner runs, all of them in the end, and a lost session's again to its resume",
  { timeout: 300_000 },
  async () => {
    await fc.assert(
      fc.asyncProperty(actions, async (script) => {
        const { context, engine, runner, trigger } = await chat();
        try {
          const runId = await engine.startJob(trigger.id, context.ownerId);
          await engine.idle();
          let sent = 0;
          const words = () => Array.from({ length: sent }, (_, i) => `m${i + 1}`);
          // A message is given to a session as itself, or in its start's prompt as the owner's words.
          const gave = (life: Life, word: string) =>
            life.given.filter((g) => g === word || g.includes(`The owner wrote: ${word}\n`) || g.endsWith(`The owner wrote: ${word}`)).length;
          /** The link holds until everything in flight has landed. */
          const settle = async () => {
            // What the engine still has under way goes out first: quiet means nothing left anywhere.
            await engine.idle();
            for (let rounds = 0; !runner.quiet && rounds < 200; rounds++) {
              if (!runner.online) await runner.reconnect();
              runner.takeFrame();
              await runner.handleEvent();
              await engine.idle();
            }
            expect(runner.quiet).toBe(true);
            // Caught up, live or not (an idle chat whose runner restarted stays so until its next input): every message the
            // script sent has reached a session, received; nothing is left owed for a later input to carry.
            const owedNow = await context.db
              .select({ text: messages.text })
              .from(messages)
              .where(and(eq(messages.runId, runId), eq(messages.role, "user"), isNull(messages.deliveredAt)));
            expect(owedNow, "inputs owed once the link is quiet").toEqual([]);
            for (const word of words())
              expect(
                runner.lives.some((life) => gave(life, word) === 1),
                `${word} never given`,
              ).toBe(true);
            // And the live session has what any lost one was given, in its resume's prompt or after its start (a start the
            // server never saw received goes again as it was, and what followed it goes again after it).
            const live = runner.live;
            if (live)
              for (const life of runner.lives)
                if (life !== live) for (const word of words()) if (gave(life, word)) expect(gave(live, word), `${word} not given again after the loss`).toBe(1);
          };
          for (const action of script) {
            if (action === "message") await engine.sendChat(runId, `m${++sent}`);
            else if (action === "frame") runner.takeFrame();
            else if (action === "event") await runner.handleEvent();
            else if (action === "copy") runner.copyFrame();
            else if (action === "cut") runner.cut();
            else if (action === "reconnect") await runner.reconnect();
            else if (action === "settle") await settle();
            else runner.restart();
            await engine.idle();
          }
          // The link holds: what the script sent lands, or nothing is owed with no session live.
          await settle();
          // Then a last message: a session runs in the end (an idle chat lost with its runner comes back at its next
          // input), and it holds what every earlier one was given.
          await engine.sendChat(runId, `m${++sent}`);
          await settle();
          expect(runner.live, "no session runs in the end").toBeDefined();
          for (const life of runner.lives) for (const word of words()) expect(gave(life, word), `${word} given twice to one session`).toBeLessThanOrEqual(1);
          for (const word of words())
            expect(
              runner.lives.some((life) => gave(life, word) === 1),
              `${word} never given`,
            ).toBe(true);
          const owed = await context.db
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.runId, runId), eq(messages.role, "user")));
          expect(owed).toHaveLength(sent);
        } finally {
          await engine.stop();
        }
      }),
      // Lost twice, the second session a fresh start the server never saw received; and an idle chat lost with its runner,
      // recovered by its next message's "not running".
      {
        numRuns: 60,
        examples: [
          [["message", "frame", "frame", "restart", "reconnect", "frame", "message", "restart", "message"]],
          [["frame", "reconnect", "restart", "reconnect", "message", "message", "message", "message"]],
          // A restart with a message taken and its receipt not handled, then a drain: a replacement must be live.
          [["message", "settle", "message", "frame", "restart", "settle"]],
        ],
      },
    );
  },
);
