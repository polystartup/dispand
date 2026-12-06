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
