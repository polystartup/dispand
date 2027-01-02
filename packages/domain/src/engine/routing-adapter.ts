import type { Answer, CheckRanMessage, CheckRunMessage, Grant, HoldReason } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { stepRuns, type MessageFile } from "../db/schema.ts";
import {
  type AgentAnswerer,
  CLOUD_SOURCE,
  type CliHarness,
  type CloudHarness,
  type Harness,
  type HarnessAdapter,
  type InputRow,
  type InterruptOutcome,
  isCloud,
  type Renumber,
  type StartParams,
} from "./harness.ts";
import type { Tooling } from "./tooling.ts";

/** Hands each session to its harness's adapter: cloud sessions to the in-process runner, CLI ones to the hub. */
export class RoutingAdapter implements HarnessAdapter {
  constructor(
    private readonly db: Db,
    private readonly cli: HarnessAdapter<CliHarness>,
    private readonly cloud: HarnessAdapter<CloudHarness>,
  ) {}

  // Called at once, not after a read: the engine calls it in its session's write turn (`Delivery.inTurn`).
  start(harness: Harness, start: StartParams, grant?: Grant, renumber?: Renumber): Promise<string | boolean | null> {
    return isCloud(harness) ? this.cloud.start(harness, start) : this.cli.start(harness, start, grant, renumber);
  }

  runCheck(runnerId: string, msg: CheckRunMessage): Promise<CheckRanMessage> {
    return this.cli.runCheck ? this.cli.runCheck(runnerId, msg) : Promise.reject(new Error("no runner adapter"));
  }

  stopCheck(runnerId: string, requestId: string): Promise<boolean> {
    return this.cli.stopCheck ? this.cli.stopCheck(runnerId, requestId) : Promise.resolve(false);
  }

  disconnect(runnerId: string): void {
    this.cli.disconnect?.(runnerId);
  }

  runnerOnline(runnerId: string): boolean {
    return this.cli.runnerOnline?.(runnerId) ?? true;
  }

  runnerDraining(runnerId: string): Promise<boolean> {
    return this.cli.runnerDraining?.(runnerId) ?? Promise.resolve(false);
  }

  async narrowPermissions(sessionId: string, db: Db = this.db, read?: Tooling, send?: boolean, on?: string | null): Promise<boolean> {
    return (await this.adapterOf(sessionId)).narrowPermissions?.(sessionId, db, read, send, on) ?? true;
  }

  async connectionFor(sessionId: string): Promise<string | null> {
    return (await this.adapterOf(sessionId)).connectionFor?.(sessionId) ?? null;
  }

  async send(sessionId: string, text: string, files?: MessageFile[], input?: InputRow): Promise<boolean> {
    return (await this.adapterOf(sessionId)).send(sessionId, text, files, input);
  }

  async steer(sessionId: string, turnId: string, requestId: string, text: string, files?: MessageFile[]): Promise<boolean> {
    const adapter = await this.adapterOf(sessionId);
    return adapter.steer
      ? adapter.steer(sessionId, turnId, requestId, text, files)
      : adapter.send(sessionId, text, files, { table: "messages", id: requestId });
  }

  async answer(sessionId: string, questionId: string, answer: Answer, by?: AgentAnswerer, input?: InputRow): Promise<boolean> {
    return (await this.adapterOf(sessionId)).answer(sessionId, questionId, answer, by, input);
  }

  async onItsWay(sessionId: string, n: number): Promise<boolean> {
    return (await this.adapterOf(sessionId)).onItsWay?.(sessionId, n) ?? false;
  }

  undecided(source: string, sessionId: string): Promise<void> | null {
    return source === CLOUD_SOURCE ? null : (this.cli.undecided?.(source, sessionId) ?? null);
  }

  decide(source: string, connection: string, sessionId: string): void {
    if (source !== CLOUD_SOURCE) this.cli.decide?.(source, connection, sessionId);
  }

  stop(sessionId: string, source: string): Promise<boolean> {
    return (source === CLOUD_SOURCE ? this.cloud : this.cli).stop(sessionId, source);
  }

  /** Only a runner's sessions are held so: a cloud session's turn stops before its next call (`Engine.reserveCall`). */
  holdSession(sessionId: string, source: string, reason: HoldReason): Promise<boolean> {
    return source === CLOUD_SOURCE ? Promise.resolve(false) : (this.cli.holdSession?.(sessionId, source, reason) ?? Promise.resolve(false));
  }

  /** Only a runner's sessions report helpers. */
  stopHelper(sessionId: string, source: string, helperId: string): Promise<boolean> {
    return source === CLOUD_SOURCE ? Promise.resolve(false) : (this.cli.stopHelper?.(sessionId, source, helperId) ?? Promise.resolve(false));
  }

  async interrupt(sessionId: string, turnId: string): Promise<InterruptOutcome> {
    return (await this.adapterOf(sessionId)).interrupt?.(sessionId, turnId) ?? "failed";
  }

  private async adapterOf(
    sessionId: string,
  ): Promise<Pick<HarnessAdapter, "send" | "steer" | "answer" | "narrowPermissions" | "connectionFor" | "interrupt" | "onItsWay">> {
    const [row] = await this.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    return row?.runnerId === CLOUD_SOURCE ? this.cloud : this.cli;
  }
}
