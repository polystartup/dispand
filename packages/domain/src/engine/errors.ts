import { type message, type Message, stored } from "../messages/index.ts";

/** Why a Tool step that was calling its tool when Dispand stopped fails (it is never called again). */
export const TOOL_RESTARTED = stored("engine.fail.toolRestarted");
/** A Tool step's call carried out, its answer lost when Dispand restarted. */
export const TOOL_DONE = stored("engine.fail.toolDone");
/** A Tool step's call whose outcome is unknown, with nobody to ask: it isn't made again. */
export const TOOL_NOBODY = stored("engine.fail.toolNobody");
/** A person said a Tool step's call whose answer was lost happened: it has no outputs to give. */
export const TOOL_HAPPENED = stored("engine.fail.toolHappened");
/** A person chose not to make a Tool step's call whose answer was lost again. */
export const TOOL_DECLINED = stored("engine.fail.toolDeclined");

/** Why the steps of a run stopped by hand failed, and the run with them. */
export const STOPPED = stored("engine.fail.stopped");
/** The same, of one the owner who moves its workspace stopped (`organization.stopAtWork`). */
export const STOPPED_BY_MOVE = stored("engine.fail.stoppedByMove");
/** The same once that move was cancelled, or its hold released (`readying.moveCancelled`). */
export const STOPPED_FOR_CANCELLED_MOVE = stored("engine.fail.stoppedForCancelledMove");
/** What a run stopped by hand says, rather than one that failed by itself (no column does). */
export const BY_HAND = [STOPPED, STOPPED_BY_MOVE, STOPPED_FOR_CANCELLED_MOVE];
export const stoppedByHand = (run: { error: string | null }) => run.error !== null && BY_HAND.includes(run.error);

/** Why a step fails when its agent's runner was revoked. */
export const RUNNER_REVOKED = stored("engine.fail.runnerRevoked");

/** Why a step of a run that has ended closes: nothing hands it a slot again, so it can't go on (`Engine.closeEnded`). */
export const RUN_ENDED = stored("engine.fail.runEnded");

/** Why a step fails when what the engine stored for it (its pending action, its Job's snapshot) doesn't parse. */
export const STATE_UNREADABLE = stored("engine.fail.stateUnreadable");

/** Why a steered Job's session isn't started on a CLI harness (`engine/steering.ts`): it can't run steered yet. */
export const STEERED_ON_CLI = stored("engine.fail.steeredOnCli");

export class EngineError extends Error {
  override name = "EngineError";
  /** What the page translates, when its text reaches a person (`message()`). */
  readonly data: Message;
  constructor(
    readonly code: "NOT_FOUND" | "INVALID" | "CLOSED" | "NOT_PENDING" | "STOPPED" | "FORBIDDEN",
    detail: ReturnType<typeof message>,
  ) {
    super(detail.message);
    this.data = detail.data;
  }
}

/** A keyed engine error's options, passed on as a procedure's error: `new ORPCError(code, passOn(err))`. */
export const passOn = (err: EngineError) => ({ message: err.message, data: err.data });
