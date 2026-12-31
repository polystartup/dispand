import {
  type HarnessEvent,
  MIN_CLAUDE,
  PAIR_CONFIRM_PROTOCOL,
  parseServerMessage,
  PROTOCOL_VERSION,
  ReceivedInputs,
  type RunnerToServer,
  type ServerToRunner,
} from "@dispand/runner-protocol";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";

export type Message = Exclude<ServerToRunner, { type: "ack" }>;
type Hello = Extract<RunnerToServer, { type: "hello" }>;

/** The app a fake runner pairs with: its origin, and a POST there as its signed-in manager (with their cookies). */
export type Api = {
  origin: string;
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; json(): Promise<unknown> }>;
};

/**
 * A runner for tests: pairs like the real one, says `hello`, then lets a test script what it
 * sends (`emit`) and read what the server asks of it (`next`, `waitFor`).
 *
 *     const runner = await FakeRunner.pair(api, "Workstation");
 *     const { start } = await runner.waitFor("session.start");
 *     runner.emit(start.sessionId, { type: "text", delta: "Hello" });
 *     runner.emit(start.sessionId, { type: "question", questionId: "q1", payload: { kind: "choice", questions: [...] } });
 *     const { answer } = await runner.waitFor("session.answer");
 *
 * Events get seq 1, 2, ... and are not resent: a test that reconnects uses a new instance. A
 * session's numbered inputs (its start, messages, answers) are taken as a runner takes them
 * (`ReceivedInputs`): each receipted once, a copy dropped.
 */
export class FakeRunner {
  /** Everything received so far, in order, acks excluded. */
  readonly received: Message[] = [];
  private seq = 0;
  private cursor = 0;
  private waiters: (() => void)[] = [];
  private readonly ws: WebSocket;
  private readonly inputs = new ReceivedInputs();

  private constructor(
    readonly runnerId: string,
    readonly token: string,
    server: string,
    hello: Hello,
  ) {
    const url = new URL("/runner/ws", server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) },
    });
    this.ws.on("open", () => this.send(hello));
    this.ws.on("message", (data) => {
      const msg = parseServerMessage((data as Buffer).toString());
      if (msg.type === "ack") return;
      if (msg.type === "models.request") {
        this.send({
          type: "models.replied",
          requestId: msg.requestId,
          models: msg.harness === "codex" ? [{ id: "test-codex", label: "Test Codex" }] : [{ id: "sonnet", label: "Sonnet" }],
        });
        return;
      }
      if (msg.type === "commands.request") {
        this.send({ type: "commands.replied", requestId: msg.requestId, commands: [] });
        return;
      }
      if ("n" in msg) {
        const sessionId = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
        const taken = this.inputs.take(sessionId, msg.n, msg.type === "session.start");
        if (taken === "duplicate" || taken === "gap") return;
        if (taken === "take") this.emit(sessionId, { type: "received", n: msg.n });
      }
      this.received.push(msg);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  /** Asks to pair a machine, as `dispand-runner pair` does: the code a manager approves, and the secret that collects it. */
  static async request(api: Api, name = "fake-box"): Promise<{ code: string; secret: string }> {
    const secret = randomBytes(32).toString("base64url");
    const res = await api.post("/runner/pair", { secret, machine: { name, os: "linux 6.8.0", arch: "x64", version: "0.0.0-test" } });
    if (res.status !== 201) throw new Error(`pairing request failed: HTTP ${res.status}`);
    return { code: ((await res.json()) as { code: string }).code, secret };
  }

  /** A runner named `name`, requested, approved by the API's signed-in manager and collected, then connected. */
  static async pair(api: Api, name: string, clis: Hello["clis"] = { claude: MIN_CLAUDE }, tools: string[] = []): Promise<FakeRunner> {
    const { code, secret } = await FakeRunner.request(api);
    const approved = await api.post("/api/rpc/runners/approvePairing", { json: { code, name } }, { "x-csrf-token": "orpc" });
    if (approved.status < 200 || approved.status > 299) throw new Error(`approval failed: HTTP ${approved.status}`);
    return FakeRunner.collect(api, secret, clis, tools);
  }

  /**
   * Collects an approved request with its secret as `dispand-runner pair` does, confirming the approval it is
   * shown, then connects, sends `hello` and waits until the app lists it online.
   */
  static async collect(api: Api, secret: string, clis: Hello["clis"] = { claude: MIN_CLAUDE }, tools: string[] = []): Promise<FakeRunner> {
    const collect = (answer?: { runnerId: string; accept: boolean }) =>
      // the app the caller named (a Semgrep SSRF false positive)
      // nosemgrep
      fetch(new URL("/runner/pair-collect", api.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, protocol: PAIR_CONFIRM_PROTOCOL, answer }),
      });
    const shown = await collect();
    if (shown.status !== 200) throw new Error(`pairing failed: HTTP ${shown.status}`);
    const res = await collect({ runnerId: ((await shown.json()) as { runnerId: string }).runnerId, accept: true });
    if (res.status !== 200) throw new Error(`pairing failed: HTTP ${res.status}`);
    const { runnerId, token } = (await res.json()) as { runnerId: string; token: string };
    const runner = new FakeRunner(runnerId, token, api.origin, { type: "hello", runnerVersion: "0.0.0-test", clis, tools, sessions: [], lastSeq: 0 });
    await new Promise<void>((resolve, reject) => {
      runner.ws.once("open", () => resolve());
      runner.ws.once("error", reject);
    });
    // Creating a CLI harness needs the report persisted by hello.
    for (const deadline = Date.now() + 15_000; ;) {
      const listed = await api.post("/api/rpc/runners/list", {}, { "x-csrf-token": "orpc" });
      const { json } = (await listed.json()) as { json: { id: string; status: string }[] };
      if (json.find((row) => row.id === runnerId)?.status === "online") return runner;
      if (Date.now() > deadline) throw new Error("FakeRunner: the app never listed the runner online");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Sends a session event, numbered in order. */
  emit(sessionId: string, event: HarnessEvent): void {
    this.seq += 1;
    this.send({ type: "event", seq: this.seq, sessionId, event });
  }

  /** The next message not yet taken by `next` or `waitFor`. */
  async next(timeoutMs = 10_000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    while (this.cursor >= this.received.length) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("FakeRunner: timed out waiting for a message");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.received[this.cursor++]!;
  }

  /** Takes messages until one of this type arrives and returns it (the ones before it are skipped). */
  async waitFor<T extends Message["type"]>(type: T, timeoutMs = 10_000): Promise<Extract<Message, { type: T }>> {
    for (;;) {
      const msg = await this.next(timeoutMs);
      if (msg.type === type) return msg as Extract<Message, { type: T }>;
    }
  }

  /** Answers a server request, asks one (an enrollment's confirmation, `subscription.enroll`), or reports a plan's limits. */
  reply(msg: Extract<RunnerToServer, { type: "tool.discovered" | "clis.replied" | "subscription.enroll" | "plan.limits" }>): void {
    this.send(msg);
  }

  close(): void {
    this.ws.terminate();
  }

  private send(msg: RunnerToServer): void {
    this.ws.send(JSON.stringify(msg));
  }
}
