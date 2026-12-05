import type { StepRow } from "./views.ts";

// A step's statuses by what they let it do. A leaf module: the engine's modules that build queries from these when
// they load import them from here, so no import cycle can leave them undefined.
type StepStatus = StepRow["status"];
export const ACTIVE_STEP: StepStatus[] = ["running", "waiting"];
export const OPEN_STEP: StepStatus[] = ["pending", "running", "waiting"];
