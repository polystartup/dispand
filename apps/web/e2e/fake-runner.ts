import {
  type HarnessEvent,
  MIN_CLAUDE,
  parseServerMessage,
  PROTOCOL_VERSION,
  ReceivedInputs,
  type RunnerToServer,
  type ServerToRunner,
} from "@dispand/runner-protocol";
import { expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";

type Message = Exclude<ServerToRunner, { type: "ack" }>;
type Hello = Extract<RunnerToServer, { type: "hello" }>;

/**
 * A runner for tests: pairs like the real one, says `hello`, then lets a test script what it
 * sends (`emit`) and read what the server asks of it (`next`, `waitFor`).
 *
 *     const runner = await FakeRunner.pair(page, "Workstation");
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
  static async request(page: Page, name = "fake-box"): Promise<{ code: string; secret: string }> {
    const secret = randomBytes(32).toString("base64url");
    const res = await page.request.post("/runner/pair", { data: { secret, machine: { name, os: "linux 6.8.0", arch: "x64", version: "0.0.0-test" } } });
    if (res.status() !== 201) throw new Error(`pairing request failed: HTTP ${res.status()}`);
    return { code: ((await res.json()) as { code: string }).code, secret };
  }

  /** A runner named `name`, requested, approved by the page's signed-in manager and collected, then connected. */
  static async pair(page: Page, name: string, clis: Hello["clis"] = { claude: MIN_CLAUDE }, tools: string[] = []): Promise<FakeRunner> {
    const { code, secret } = await FakeRunner.request(page);
    const approved = await page.request.post("/api/rpc/runners/approvePairing", { headers: { "x-csrf-token": "orpc" }, data: { json: { code, name } } });
    if (!approved.ok()) throw new Error(`approval failed: HTTP ${approved.status()}`);
    return FakeRunner.collect(page, secret, clis, tools);
  }

  /** Collects an approved request with its secret, connects and sends `hello`. */
  static async collect(page: Page, secret: string, clis: Hello["clis"] = { claude: MIN_CLAUDE }, tools: string[] = []): Promise<FakeRunner> {
    const server = new URL(page.url()).origin;
    // the test's own app, from the page it opened (a Semgrep SSRF false positive)
    // nosemgrep
    const res = await fetch(new URL("/runner/pair-collect", server), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret }),
    });
    if (res.status !== 200) throw new Error(`pairing failed: HTTP ${res.status}`);
    const { runnerId, token } = (await res.json()) as { runnerId: string; token: string };
    const runner = new FakeRunner(runnerId, token, server, { type: "hello", runnerVersion: "0.0.0-test", clis, tools, sessions: [], lastSeq: 0 });
    await new Promise<void>((resolve, reject) => {
      runner.ws.once("open", () => resolve());
      runner.ws.once("error", reject);
    });
    // Creating a CLI harness needs the report persisted by hello.
    await expect
      .poll(async () => {
        const response = await page.request.post("/api/rpc/runners/list", { headers: { "x-csrf-token": "orpc" }, data: {} });
        const { json } = (await response.json()) as { json: { id: string; status: string }[] };
        return json.find((row) => row.id === runnerId)?.status;
      })
      .toBe("online");
    return runner;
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

  /** Answers a server request, or asks one (an enrollment's confirmation, `subscription.enroll`). */
  reply(msg: Extract<RunnerToServer, { type: "tool.discovered" | "clis.replied" | "subscription.enroll" }>): void {
    this.send(msg);
  }

  close(): void {
    this.ws.terminate();
  }

  private send(msg: RunnerToServer): void {
    this.ws.send(JSON.stringify(msg));
  }
}
