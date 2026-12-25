import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, stepRuns } from "../db/schema.ts";
import { logError } from "../log.ts";
import { stored } from "../messages/index.ts";
import type { ToolExecutor } from "../tools/executor.ts";
import { heldRefusal } from "../workspace/gate.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { TOOL_RESTARTED } from "./errors.ts";
import { toolValues } from "./next-actions.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { defOf } from "./step-rows.ts";
import { type Out, type RunRow, type StepRow, stepView } from "./views.ts";

/** What Tool step calls call on the engine, looked up when called. */
type Host = {
  advance(runId: string): Promise<void>;
  complete(tx: Tx, step: StepRow, outputs: Record<string, string>, out: Out[]): Promise<boolean>;
  fail(tx: Tx, step: StepRow, error: string, out: Out[]): Promise<void>;
  failNow(step: StepRow, error: string): Promise<void>;
  runTx(runId: string, work: (tx: Tx) => Promise<void>): Promise<void>;
  publish(out: Out[]): void;
};

/** What the engine shares with its Tool step calls: its database, gate and tool executor, its `stop()` signal, and its `keep`. */
type Shared = {
  db: Db;
  gate: PlaceGate | undefined;
  toolSteps: ToolExecutor;
  stopping: AbortSignal;
  keep: (work: Promise<void>) => void;
};

/**
 * A run's Tool step calls: each started without being awaited (`startTool`), cut when its step
 * stops (`cut`) or the engine does (`stopping`), and those a restart left running failed
 * (`failInterruptedTools`).
 */
export class ToolCalls {
  /** Tool calls under way (`tool:`): never two at once. */
  private readonly inFlight = new Set<string>();
  /** The Tool step calls under way, by step id: `stopRun` cuts its run's. */
  private readonly toolCalls = new Map<string, AbortController>();
  private readonly db: Db;
  /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;
  /** Runs Tool steps (`connectorToolExecutor`); without one, they fail. */
  private readonly toolSteps: ToolExecutor;
  /** Aborted by the engine's `stop()`: tool calls under way are cut, and their steps left for `recover` to fail. */
  private readonly stopping: AbortSignal;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;

  constructor(
    { db, gate, toolSteps, stopping, keep }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.gate = gate;
    this.toolSteps = toolSteps;
    this.stopping = stopping;
    this.keep = keep;
  }

  /** Whether the gate admits `work` on the step's place, counting a refusal (`admitted`). Called only when there is a gate. */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** The step's Tool call under way, cut: it must not act after its step stopped. */
  cut(stepId: string): void {
    this.toolCalls.get(stepId)?.abort();
  }

  /**
   * Starts a ready Tool step: claimed (pending → running, so a retried or concurrent advance calls
   * nothing), then its call goes out without being awaited, so nothing that advances the run waits
   * on a tool. Once it settles the step completes (and the run goes on) or fails with the run. A
   * call cut by `stop()` writes nothing: the next start's `recover` fails the step.
   */
  async startTool(run: RunRow, def: WorkflowDef, steps: StepRow[], step: StepRow, out: Out[]) {
    const node = def.steps.find((s) => s.id === step.nodeId);
    if (node?.type !== "tool") return;
    // Asked before the claim, so the process that calls the tool is the one the gate admitted.
    if (this.gate && !(await this.admits("tool", step))) return;
    const [claimed] = await this.db
      .update(stepRuns)
      .set({ status: "running", startedAt: new Date(), pendingAction: null })
      .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending")))
      .returning();
    if (!claimed) return;
    out.push({ type: "step", step: stepView(claimed) });
    const values = toolValues(def, steps, step.nodeId, step.iteration);
    // Cut by `stop()` (the process ends) or by `stopRun` (this run only).
    const cut = new AbortController();
    this.toolCalls.set(claimed.id, cut);
    const signal = AbortSignal.any([this.stopping, cut.signal]);
    const call = this.track(`tool:${claimed.id}`, async () => {
      const result = await this.toolSteps.run(run.workspaceId, node, values, signal).catch((err: unknown) => {
        logError("tool step failed", err, { ref: claimed.id });
        return { ok: false as const, error: stored("engine.fail.toolFailed") };
      });
      if (signal.aborted) return;
      const settled: Out[] = [];
      await this.host.runTx(run.id, async (tx) => {
        if (result.ok) await this.host.complete(tx, claimed, result.outputs, settled);
        else await this.host.fail(tx, claimed, result.error, settled);
      });
      this.host.publish(settled);
      if (result.ok) await this.host.advance(run.id);
    })
      // Its result met a hold: the step stays running, and fails as cut once the workspace is released (`failInterruptedTools`).
      .catch((err: unknown) => void (heldRefusal(err) ?? logError("tool step failed", err, { ref: claimed.id })))
      .finally(() => this.toolCalls.delete(claimed.id));
    this.keep(call);
  }

  /** The run's Tool steps left running with no call under way in this process (nor, with a gate, elsewhere): each fails (with the run). */
  async failInterruptedTools(runId: string) {
    const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!run) return;
    const def = await defOf(run, this.db);
    const running = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.status, "running")));
    for (const step of running) {
      if (def.steps.find((s) => s.id === step.nodeId)?.type !== "tool" || this.inFlight.has(`tool:${step.id}`)) continue;
      // Its call may still be under way in another process: the gate admits only those whose caller is gone.
      if (this.gate && !(await this.admits("failTool", step))) continue;
      await this.host.failNow(step, TOOL_RESTARTED);
    }
  }

  /** Runs `work` unless the same delivery is already under way. */
  private async track(key: string, work: () => Promise<void>): Promise<void> {
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      await work();
    } finally {
      this.inFlight.delete(key);
    }
  }
}
