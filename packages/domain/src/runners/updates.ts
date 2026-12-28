import { emitLog } from "../telemetry/index.ts";

const outcome = (runnerId: string, result: string) =>
  emitLog("runners", result === "failed" ? "warn" : "info", "runner update", { "dispand.runner.id": runnerId, "dispand.result": result });

type State = { buildId: string; seen: number; started?: number; delivered?: boolean; failed: boolean };

export type UpdateStatus = "unavailable" | "current" | "available" | "updating" | "failed";

/**
 * Where runners' update states are kept: in this process by default (`RunnerUpdates`). Its callers
 * await each answer, so a process sharing one database with others can keep them there instead.
 */
export interface UpdateStates {
  buildId: string | undefined;
  poll(runnerId: string, buildId: string, failed: boolean): boolean | Promise<boolean>;
  status(runnerId: string): UpdateStatus | Promise<UpdateStatus>;
  request(runnerId: string): boolean | Promise<boolean>;
}

/** Update control v1, independent of the session protocol so incompatible runners can update. */
/** How long an update may take before it counts as failed: the runner drains first (up to 8 minutes), then installs and restarts. */
export const UPDATE_MS = 11 * 60_000;

export class RunnerUpdates implements UpdateStates {
  buildId: string | undefined;
  private readonly states = new Map<string, State>();

  poll(runnerId: string, buildId: string, failed: boolean): boolean {
    const previous = this.states.get(runnerId);
    const state: State = { ...previous, buildId, seen: Date.now(), failed: failed || previous?.failed || false };
    if (buildId === this.buildId) {
      if (previous?.started) outcome(runnerId, "completed");
      state.failed = false;
      delete state.started;
      delete state.delivered;
    }
    if (failed && previous?.started && !previous.failed) outcome(runnerId, "failed");
    this.states.set(runnerId, state);
    if (!state.started || state.delivered || Date.now() - state.started >= UPDATE_MS) return false;
    state.failed = false;
    state.delivered = true;
    outcome(runnerId, "delivered");
    return true;
  }

  status(runnerId: string): UpdateStatus {
    const s = this.states.get(runnerId);
    if (!this.buildId || !s) return "unavailable";
    if (s.started && Date.now() - s.started < UPDATE_MS && !s.failed) return "updating";
    if (s.started && !s.failed) {
      s.failed = true;
      outcome(runnerId, "failed");
    }
    if (Date.now() - s.seen > 30_000) return s.started ? "failed" : "unavailable";
    if (s.buildId === this.buildId) return "current";
    return s.failed || s.started ? "failed" : "available";
  }

  request(runnerId: string): boolean {
    const status = this.status(runnerId);
    if (status !== "available" && status !== "failed") return false;
    const s = this.states.get(runnerId)!;
    if (Date.now() - s.seen > 30_000) return false;
    s.started = Date.now();
    s.delivered = false;
    s.failed = false;
    outcome(runnerId, "requested");
    return true;
  }
}
