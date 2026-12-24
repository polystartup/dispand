import type { MessageFile } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import type { InterruptOutcome } from "./harness.ts";

const counts = meter("engine");

/**
 * What the engine is about to do on a step's place: start or resume its session (`launch`,
 * `resume`), do what a slot was handed for (`handOver`), take a slot for held work (`wake`), send
 * its answers and chat messages (`flush`, `answer`, `message`), narrow its session's permissions
 * (`narrow`), decide on it as its runner reports (`reconcile`), call its Tool step's tool (`tool`),
 * or fail a Tool step left running (`failTool`).
 */
export type PlaceWork = "launch" | "resume" | "handOver" | "wake" | "flush" | "answer" | "message" | "narrow" | "reconcile" | "tool" | "failTool";

/**
 * What a process is about to do on a cloud session (`CloudRunner`): one of its entries, or its
 * recovery going on with the session.
 */
export type CloudWork = "start" | "send" | "steer" | "answer" | "interrupt" | "stop" | "resumeQueued" | "recover";

/** The step whose place it is: its session, once it has one (a Tool step has none). */
export type Place = { stepId: string; sessionId: string | null };

/**
 * Asked before the engine works on a step's place: the runner connection its session is on, its
 * cloud session, its Tool step's call. A process that embeds Dispand beside others sharing its
 * database admits the work where it holds the place and refuses it elsewhere. A refusal writes
 * nothing: what the work would have sent stays owed in its rows, for the place's holder to send
 * (a refused narrowing stores the session's permissions, which the holder sends at its next delivery).
 * Without a gate the engine asks nothing, so every place is its own and each path runs as it
 * would with no gate at all.
 */
export interface PlaceGate {
  admits(work: PlaceWork, place: Place): boolean | Promise<boolean>;
  /**
   * Whether this process may do `work` on cloud session `sessionId` now: it drives it, or may take
   * it over. Asked at every `CloudRunner` entry, for each session its recovery finds, and
   * before each try at ending a session that failed (as `recover`).
   */
  drives(work: CloudWork, sessionId: string): boolean | Promise<boolean>;
  /**
   * What a refused interrupt, steer or stop is carried to: the process that drives the session runs
   * the same entry there, and this returns its answer.
   */
  carry: {
    interrupt(sessionId: string, turnId: string): Promise<InterruptOutcome>;
    steer(sessionId: string, turnId: string, requestId: string, text: string, files: MessageFile[]): Promise<boolean>;
    stop(sessionId: string): Promise<boolean>;
  };
}

/** Whether `gate` admits `work` on the step's place, counting a refusal: the engine's and its parts' `admits`. */
export async function admitted(gate: PlaceGate, work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
  if (await gate.admits(work, { stepId: step.id, sessionId: step.sessionId })) return true;
  counts.counter("dispand.engine.gate_refusals").add(1, { "dispand.gate.work": work });
  return false;
}
