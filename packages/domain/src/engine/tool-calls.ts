import { and, desc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, stepRuns, toolEffects } from "../db/schema.ts";
import { logError } from "../log.ts";
import { stored } from "../messages/index.ts";
import { askAboutEffect } from "../tools/effect-settling.ts";
import { uncertainCalls } from "../tools/effects.ts";
import type { ToolExecutor } from "../tools/executor.ts";
import { heldRefusal } from "../workspace/gate.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { TOOL_DONE, TOOL_NOBODY, TOOL_RESTARTED } from "./errors.ts";
import { toolValues } from "./next-actions.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { defOf } from "./step-rows.ts";
import { type Out, questionView, type RunRow, type StepRow, stepView } from "./views.ts";

/** What Tool step calls call on the engine, looked up when called. */
type Host = {
  advance(runId: string): Promise<void>;
  complete(tx: Tx, step: StepRow, outputs: Record<string, string>, out: Out[]): Promise<boolean>;
  fail(tx: Tx, step: StepRow, error: string, out: Out[]): Promise<void>;
  runTx(runId: string, work: (tx: Tx) => Promise<void>): Promise<void>;
  publish(out: Out[]): void;
  syncWaiting(tx: Tx, stepId: string, runId: string, out: Out[]): Promise<void>;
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
  /** Each Tool step's call under way here, until it is written: a drain waits for them. */
  private readonly running = new Set<Promise<unknown>>();
  /** Set by `drain`: no Tool step's call starts any more in this process. */
  private draining = false;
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
    if (node?.type !== "tool" || this.draining) return;
    // Under way from here: a drain that begins during its admission or its claim waits for it, and no call starts then.
    let letGo!: () => void;
    const claiming = new Promise<void>((resolve) => (letGo = resolve));
    this.running.add(claiming);
    try {
      // Asked before the claim, so the process that calls the tool is the one the gate admitted.
      if (this.gate && !(await this.admits("tool", step))) return;
      if (this.draining) return;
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
      // Per attempt: a retry started while a superseded attempt's call is still out is tracked as its own (`attempt`).
      const key = `tool:${claimed.id}@${claimed.startedAt?.getTime()}`;
      const signal = AbortSignal.any([this.stopping, cut.signal]);
      const call = this.track(key, async () => {
        const result = await this.toolSteps.run(run, node, values, signal, claimed.id).catch((err: unknown) => {
          logError("tool step failed", err, { ref: claimed.id });
          return { ok: false as const, error: stored("engine.fail.toolFailed") };
        });
        if (signal.aborted) return;
        const uncertain = !result.ok && "uncertain" in result ? result.uncertain : undefined;
        const changed = !result.ok && "changed" in result && !!result.changed;
        const settled: Out[] = [];
        let done = false;
        await this.host.runTx(run.id, async (tx) => {
          // Taken over meanwhile (recovered elsewhere, waiting on a person, or started again): this late result changes nothing.
          if (!(await this.attempt(tx, claimed))) return;
          if (result.ok) done = await this.host.complete(tx, claimed, result.outputs, settled);
          // Its answer lost: neither done again nor taken as done, the step waits for a person to say what came of it.
          else if (!uncertain || (await this.waitFor(tx, claimed, uncertain, settled, changed)) === "nobody")
            await this.host.fail(tx, claimed, uncertain ? TOOL_NOBODY : result.error, settled);
        });
        this.host.publish(settled);
        if (done) await this.host.advance(run.id);
      })
        // Its result met a hold: the step stays running, and fails as cut once the workspace is released (`failInterruptedTools`).
        .catch((err: unknown) => void (heldRefusal(err) ?? logError("tool step failed", err, { ref: claimed.id })))
        .finally(() => {
          if (this.toolCalls.get(claimed.id) === cut) this.toolCalls.delete(claimed.id);
        });
      this.running.add(call);
      void call.finally(() => this.running.delete(call));
      this.keep(call);
    } finally {
      this.running.delete(claiming);
      letGo();
    }
  }

  /**
   * Server shutdown (`Engine.drain`): no Tool step's call starts any more (a ready one stays pending, for `recover` after the
   * restart); settles once those under way here are written.
   */
  async drain(): Promise<void> {
    this.draining = true;
    while (this.running.size) await Promise.allSettled([...this.running]);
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
      if (def.steps.find((s) => s.id === step.nodeId)?.type !== "tool" || [...this.inFlight].some((k) => k.startsWith(`tool:${step.id}@`))) continue;
      // Its call may still be under way in another process: the gate admits only those whose caller is gone.
      if (this.gate && !(await this.admits("failTool", step))) continue;
      const out: Out[] = [];
      await this.host.runTx(runId, async (tx) => {
        // Still the attempt this pass found: another pass may have recovered it meanwhile, and a retry begun, which is not its.
        if (!(await this.attempt(tx, step))) return;
        // What its last record says of its call (`tool_effects`; with the attempt held, none newer can start): carried out, its
        // answer lost with the process; or unknown, which a person settles; or nothing of this attempt's (it never went out,
        // changes nothing, or an earlier attempt's record, settled), as before.
        const [effect] = await tx
          .select()
          .from(toolEffects)
          .where(eq(toolEffects.stepRunId, step.id))
          .orderBy(desc(toolEffects.startedAt))
          .limit(1)
          .for("update");
        if (effect?.state === "calling") await uncertainCalls(tx, eq(toolEffects.id, effect.id));
        if (effect?.state === "calling" || effect?.state === "uncertain") {
          if ((await this.waitFor(tx, step, effect.id, out)) === "nobody") await this.host.fail(tx, step, TOOL_NOBODY, out);
        } else await this.host.fail(tx, step, effect?.state === "done" ? TOOL_DONE : TOOL_RESTARTED, out);
      });
      this.host.publish(out);
    }
  }

  /**
   * A Tool step whose call's outcome is unknown (`tool_effects`), in its run's transaction: a person is asked on the step, which
   * waits for their answer (`Engine.toolSettled` moves it on). `gone` when the step is no longer this attempt's (another
   * process took it over): left alone. `nobody` when nobody can be asked, it was settled meanwhile, or its run ended (a
   * branch failed beside it: nothing would run it again): it fails, its call still uncertain on the Job page. `changed`: its call
   * made again was refused, as its tool goes elsewhere or as another account now: they aren't offered to make it again.
   */
  private async waitFor(tx: Tx, step: StepRow, effectId: string, out: Out[], changed = false): Promise<"waits" | "nobody" | "gone"> {
    if (!(await this.attempt(tx, step))) return "gone";
    const [run] = await tx.select({ status: runs.status }).from(runs).where(eq(runs.id, step.runId));
    if (!run || !ACTIVE_RUN.includes(run.status)) return "nobody";
    const [row] = await tx
      .select()
      .from(toolEffects)
      .where(and(eq(toolEffects.id, effectId), eq(toolEffects.state, "uncertain")))
      .for("update");
    const asked = row && (await askAboutEffect(tx, row, changed));
    // Nobody to ask: settled as not made again, which its Job page's line says.
    if (asked && "declined" in asked) out.push({ type: "effects", runId: step.runId });
    if (!asked || !("question" in asked)) return "nobody";
    out.push({ type: "question", question: questionView(asked.question) }, { type: "effects", runId: step.runId });
    await this.host.syncWaiting(tx, step.id, step.runId, out);
    return "waits";
  }

  /** Whether the step is still running the attempt `step` claimed (its `startedAt`, set at each claim), locked for its run's transaction. */
  private async attempt(tx: Tx, step: StepRow): Promise<boolean> {
    const [row] = await tx
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "running"), step.startedAt ? eq(stepRuns.startedAt, step.startedAt) : undefined))
      .for("update");
    return !!row;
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
