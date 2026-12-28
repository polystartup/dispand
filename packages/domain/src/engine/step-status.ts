import type { StepRow } from "./views.ts";

// A step's statuses by what they let it do. A leaf module: the engine's modules that build queries from these when
// they load import them from here, so no import cycle can leave them undefined.
type StepStatus = StepRow["status"];
export const ACTIVE_STEP: StepStatus[] = ["running", "waiting"];
export const OPEN_STEP: StepStatus[] = ["pending", "running", "waiting"];

/**
 * Whether the step's session may get answers and chat messages now: it holds a slot (or has no
 * harness to charge). Every path that sends them to a session it may not have reached goes
 * through here; what may not go stays undelivered, sent when the step is handed a slot (`handOver`).
 */
export function holdsSlot(step: Pick<StepRow, "working" | "harnessId">): boolean {
  return step.working || !step.harnessId;
}

/** A session's turn under way: running on its slot, nothing handed to it still to do. All of a run that has ended that goes on (`closeEnded`). */
export function turnUnderWay(step: StepRow): boolean {
  return step.status === "running" && !!step.sessionId && holdsSlot(step) && !step.pendingAction;
}

/** Whether a limit holds the step (`spending/holds.ts`): a budget, or its limit per Job. */
export const heldAtLimit = (step: StepRow) => step.pendingAction?.paused === "budget" || step.pendingAction?.paused === "jobLimit";

/**
 * A CLI session being ended, whose step resumes its transcript once it has: held at a limit (`holdCli`), or switching
 * to a steered start (`steerSession`). A replacement session has an id of its own, so only these wait for themselves.
 */
export const endingHeld = (step: StepRow) => !!step.sessionId && step.resumeAfterSession?.sessionId === step.sessionId && !step.resumeAfterSession.ended;

/** A session told to end between its turns, or while it waits, to move its workspace (`Engine.endAtRest`): unlike the others of `endingHeld`, no limit holds its step, which has no slot. */
export const endingAtRest = (step: StepRow) => endingHeld(step) && !step.pendingAction && !step.working;

/** Once it has: the step stays as it was, between turns or waiting, with no session. What it is owed next starts one, which resumes its transcript. */
export const atRest = (step: StepRow) =>
  !!step.sessionId &&
  step.resumeAfterSession?.sessionId === step.sessionId &&
  step.resumeAfterSession.ended &&
  !step.pendingAction &&
  !step.working &&
  (step.status === "waiting" || (!!step.start?.interactive && step.turnStatus === "idle"));
