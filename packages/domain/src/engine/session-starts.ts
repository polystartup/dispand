import { type AskTarget, type Grant, TEXT } from "@dispand/runner-protocol";
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { consultRights, type ConsultEntry } from "../agents/consults.ts";
import { escalationRights } from "../agents/escalations.ts";
import type { AuditDetails } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import { openToRun } from "../data/table-access.ts";
import { loadTableSchemas } from "../data/tables.ts";
import type { Db, Tx } from "../db/client.ts";
import type { PendingAction } from "../db/jsonb.ts";
import { agents, harnesses, messages, questions, type QueueClass, runs, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { stored } from "../messages/index.ts";
import { issueGrant, type Paused } from "../runners/grants.ts";
import { budgetHolds } from "../spending/holds.ts";
import { annotate, inJobTrace, meter, recordError, tracer, withJob } from "../telemetry/index.ts";
import { loadToolSchemas } from "../tools/executor.ts";
import { deriveExpectedOutputs } from "../workflows/derive.ts";
import { dataSources, type WorkflowDef, type WorkflowNode } from "../workflows/model.ts";
import { toolIdsOf } from "../workflows/tool-steps.ts";
import { earlierConversation, RECAP_END, recapPrompt, RESUME_PROMPT, resumePrompt, withRecap } from "./answers.ts";
import { wokenFromWait } from "./waits.ts";
import { withWarnings } from "./may-have-run.ts";
import type { Delivery } from "./delivery.ts";
import { STATE_UNREADABLE, STEERED_ON_CLI } from "./errors.ts";
import { CLOUD_SOURCE, type Harness, type HarnessAdapter, isCloud, type Renumber, type StartParams } from "./harness.ts";
import { lostScope, withMemory } from "./job-reads.ts";
import { valuesFor } from "./next-actions.ts";
import { admitted, type PlaceGate, type PlaceWork } from "./places.ts";
import { startProblem } from "./problems.ts";
import { othersValues, renderPrompt } from "./prompt-data.ts";
import { rootGoing } from "./roots.ts";
import { sessionHarness } from "./session-harness.ts";
import type { Waiting } from "../models/resolve.ts";
import { next, refusedOf, take, type Refused } from "./slots.ts";
import { openAgent, runReader } from "../triggers/access.ts";
import { sessionTakesSteering, steersSession } from "./steering.ts";
import { steerByCommunity } from "./tooling.ts";
import { deliveredTranscript, resumeOwned, undeliveredMessages } from "./step-rows.ts";
import { NOTES_PROPOSE_NAME } from "./job-def.ts";
import { ACTIVE_STEP, holdsSlot } from "./step-status.ts";
import { isRunBound, type Out, type RunRow, type StepRow, stepView } from "./views.ts";

const traces = tracer("engine");
const counts = meter("engine");

/** What session starts call on the engine and its parts, looked up when called. */
type Host = {
  hold(tx: Tx, stepId: string, action: PendingAction, out: Out[]): Promise<void>;
  holdNow(stepId: string, action: PendingAction): Promise<void>;
  ask(stepId: string): void;
  publish(out: Out[]): void;
  fail(tx: Tx, step: StepRow, error: string, out: Out[]): Promise<void>;
  failNow(step: StepRow, error: string): Promise<void>;
  /** Whether `harness` and its runner serve the step's run now; not, the step is failed and its session told to end. */
  stillServed(step: StepRow, harness: { id: string; runnerId?: string } | null): Promise<boolean>;
  runTx(runId: string, work: (tx: Tx) => Promise<void>): Promise<void>;
  pausePersonal(stepId: string, action: PendingAction, reason: Paused): Promise<void>;
  auditPersonal(tx: Tx, stepId: string, action: "job.grantIssued", details: AuditDetails): Promise<void>;
};

/** What the engine shares with its session starts: its database, harness adapter and gate, its `keep`, and its step sender. */
type Shared = {
  db: Db;
  adapter: HarnessAdapter;
  gate: PlaceGate | undefined;
  keep: (work: Promise<void>) => void;
  delivery: Delivery;
};

/**
 * The agents `entries` names that `agentId` may still consult (`consultRights`), as `ask` lists them, with their names and
 * descriptions as they are now. `sameSide`: a session that can't run steered (`sessionTakesSteering`), which gets
 * no answer from the other side of `configure`.
 */
async function agentTargets(
  db: Db,
  entries: ConsultEntry[],
  run: { id: string; ownerId: string | null },
  agentId: string,
  sameSide: boolean,
): Promise<AskTarget[]> {
  const then = new Set(entries.map((e) => e.agentId));
  return (await consultRights(db, agentId, undefined, sameSide, openAgent(runReader(db, run))))
    .filter((a) => then.has(a.id))
    .map(({ id, name, description }) => ({ kind: "agent", id, name, description }));
}

/** The people `entries` names that `agentId` may still ask (`escalationRights`), as `ask` lists them, with their names and profiles as they are now. */
async function escalationTargets(db: Db, entries: { userId: string }[], agentId: string): Promise<AskTarget[]> {
  const then = new Set(entries.map((e) => e.userId));
  return (await escalationRights(db, agentId))
    .filter((p) => then.has(p.id))
    .map(({ id, name, description }) => ({ kind: "person", id, name, description: description ?? "" }));
}

/**
 * A step's session starts: its first (`startSession`, `openSession`), and every start sent again (`launch`,
 * `launchHere`, `startAgain`), each decided in its session's write turn (`Delivery.inTurn`) on its step read again
 * there (`still`), its scope checked right before it goes (`refusedForScope`), and written to the harness without
 * waiting for it to arrive (`dispatch`).
 */
export class SessionStarts {
  private readonly db: Db;
  /** The engine's harness adapter: the same instance, so a test's spy on it sees the starts. */
  private readonly adapter: HarnessAdapter;
  /** Asked before work on a step's place (`PlaceGate`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;
  /** The engine's `keep`: `stop()` waits for what it keeps. */
  private readonly keep: (work: Promise<void>) => void;
  /** The engine's step sender, whose write turn (`inTurn`) every start goes through. */
  private readonly delivery: Delivery;

  constructor(
    { db, adapter, gate, keep, delivery }: Shared,
    private readonly host: Host,
  ) {
    this.db = db;
    this.adapter = adapter;
    this.gate = gate;
    this.keep = keep;
    this.delivery = delivery;
  }

  /** Whether the gate admits `work` on the step's place, counting a refusal (`admitted`). Called only when there is a gate. */
  private admits(work: PlaceWork, step: { id: string; sessionId: string | null }): Promise<boolean> {
    return admitted(this.gate!, work, step);
  }

  /** Whether the install refuses an organization now, read at each use (`refusedOf`). */
  private get refused(): Refused {
    return refusedOf(this.db);
  }

  /** A step's session, started in its own span (inside the Job's, for a Job). */
  startSession(run: RunRow, def: WorkflowDef, steps: StepRow[], node: WorkflowNode, step: StepRow): Promise<void> {
    const traced = () =>
      traces.startActiveSpan(
        "engine.session.start",
        { attributes: { "dispand.run.id": run.id, "dispand.step.id": step.id, "dispand.node.id": node.id } },
        async (span) => {
          try {
            await this.openSession(run, def, steps, node, step);
          } catch (err) {
            recordError(span, errorKind(err));
            throw err;
          } finally {
            span.end();
          }
        },
      );
    return run.source === "agent" ? inJobTrace(run, () => withJob(run.id, traced)) : traced();
  }

  private async openSession(run: RunRow, def: WorkflowDef, steps: StepRow[], node: WorkflowNode, step: StepRow) {
    // Queued: it starts when it is handed a slot (`slots.ts`), not before.
    if (step.queuedAt) return;
    const resolved = await sessionHarness(this.db, run, node, step, (runnerId) => this.adapter.runnerOnline?.(runnerId) ?? true);
    if ("problem" in resolved) return this.host.failNow(step, resolved.problem);
    if ("waiting" in resolved) return this.wait(run, step, resolved);
    const { systemPrompt, h, harness, runnerRow, placement, matched } = resolved;
    const values = valuesFor(def, steps, node.id, step.iteration);
    const prompt = renderPrompt(node.prompt ?? "", values, othersValues(def, run.source === "agent", node.id));
    // A chat started again without its transcript (gone, or its harness changed), or a Job's step woken from a wait with its
    // transcript gone (`freshAfterWake`), is told the conversation so far: a session's own transcript is the only history it reads.
    const retold = node.kind === "trigger" || (!!step.startedAt && (await wokenFromWait(this.db, step.id)));
    const owed = retold && step.startedAt ? await undeliveredMessages(this.db, step.id) : [];
    // A runner's start carries the messages it answers: they keep their room in its prompt.
    const asked = isCloud(harness) ? 0 : 2 + resumePrompt("", [], withRecap(owed), [], true).prompt.length;
    const room = TEXT - prompt.length - 2 - RECAP_END - asked;
    const earlier = retold ? earlierConversation(await deliveredTranscript(this.db, step.id), room) : "";
    const told = [prompt, earlier].filter(Boolean).join("\n\n");
    // A cloud session takes it as history when a message is owed, else goes on with the turn its last session was lost in.
    const seedCloudChat = isCloud(harness) && owed.length > 0;
    const initialPrompt = isCloud(harness) && earlier && !seedCloudChat ? `${told}\n\n${RESUME_PROMPT}` : told;
    // What its outputs are for is said by the tables they go to: those alone are read, and told only if the run may be told of them.
    const fed = def.steps.flatMap((s) =>
      s.type === "data" && dataSources(s).some(({ source }) => source.type === "output" && source.nodeId === node.id) ? [s.tableId] : [],
    );
    const schemas = await loadTableSchemas(this.db, run.workspaceId, fed);
    const open = await openToRun(
      this.db,
      run,
      schemas.map((t) => t.id),
    );
    const start: StartParams = {
      sessionId: newId("ses"),
      // One folder per session: the run and the step (a resume reuses its own).
      runKey: step.startedAt ? `${run.id}-${step.id}-${newId("ses")}` : `${run.id}-${step.id}`,
      // A Job's memory joins it when the start is sent (`launch`).
      systemPrompt,
      prompt: seedCloudChat ? "" : initialPrompt,
      ...(seedCloudChat && initialPrompt ? { initialContext: initialPrompt } : {}),
      // A Job's step has no queue to drain after its start: what it is owed goes in the start, even with nothing to recap.
      ...(!isCloud(harness) && (earlier || (node.kind !== "trigger" && owed.length)) ? { recap: true as const } : {}),
      expectedOutputs:
        deriveExpectedOutputs(
          def,
          schemas.filter((t) => open.includes(t.id)),
          await loadToolSchemas(this.db, run.workspaceId, toolIdsOf(def)),
        )[node.id] ?? [],
      interactive: node.kind === "trigger",
      ...(run.snapshot?.only ? { restricted: true as const } : {}),
      ...(run.snapshot?.only?.includes(NOTES_PROPOSE_NAME) ? { asksNobody: true as const } : {}),
    };
    // A Job's session may ask the agents of its snapshot that its agent still has (each call is
    // checked again, `consultProblem`); a workflow's agent step, or a restricted Job, has no `ask`.
    const job = run.snapshot && !run.snapshot.only ? run.snapshot : null;
    const steerable = await sessionTakesSteering(this.db, harness);
    const consults = job ? await agentTargets(this.db, job.consults ?? [], run, run.agentId!, !steerable) : [];
    // And the people of its snapshot it may still ask (each ask is routed again, `firstHop`).
    const people = job ? await escalationTargets(this.db, job.escalations ?? [], run.agentId!) : [];
    // A runner session lists as many as the protocol carries (sorted by name), and offers only those.
    const targets = isCloud(harness) ? [...consults, ...people] : [...consults.slice(0, 50), ...people.slice(0, 50)];
    if (targets.length) start.askTargets = targets;
    const [modes] = job
      ? await this.db
          .select({ consult: agents.consultMode, escalate: agents.escalateMode, prefer: agents.preferAgents })
          .from(agents)
          .where(eq(agents.id, run.agentId!))
      : [];
    // With escalation on, a question with nobody named reaches a person (`firstHop`): `ask` is offered even with nobody listed.
    if (modes && modes.escalate !== "disabled") start.escalate = true;
    if (modes?.prefer && modes.consult !== "disabled" && modes.escalate !== "disabled") start.preferAgents = true;
    // A fresh start goes to its harness's runner as it is now, not to one a former session left on
    // the row (its harness moved since, `runners.move`), which may be revoked.
    if (await this.refusedForScope(step, isCloud(harness) ? step.runnerId : harness.runnerId)) return;
    // A person waits on a manual run; the other starts are new work.
    const cls: QueueClass = run.trigger.type === "manual" ? "person" : "new";
    const held: Out[] = [];
    const [started, queued] = await this.db.transaction(async (tx) => {
      // The step's row first, then its harness's (`slots.ts`): a step no longer pending, or that another start queued meanwhile, takes nothing.
      const [open] = await tx
        .select({ id: stepRuns.id, placement: stepRuns.placement, matched: stepRuns.matched })
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending"), isNull(stepRuns.queuedAt)))
        .for("update");
      if (!open) return [];
      // Its credential is chosen once, when it is authorized, queued or not (`runners/grants.ts`).
      // Its rule's choice too, once, with the credential it says (a placement left by another read goes with it): a start
      // that read no pin and finds one now goes no further (`models/resolve.ts`).
      if (matched) {
        if (open.matched) return [];
        // Its harness too, before `rootGoing`: a hold on a runner's login is read from the harness the step will run on.
        await tx.update(stepRuns).set({ matched, placement, harnessId: h.id }).where(eq(stepRuns.id, step.id));
      } else if (!open.placement) await tx.update(stepRuns).set({ placement, harnessId: h.id }).where(eq(stepRuns.id, step.id));
      // Its root paused at a checkpoint: it starts once the root goes on (`goOn`).
      if (!(await rootGoing(tx, run.id, this.refused, step.id))) {
        await this.host.hold(tx, step.id, { kind: "start" }, held);
        return [];
      }
      const life = {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: { type: "job", runId: run.id },
        agentId: run.agentId,
        jobId: run.id,
        resource: { type: "job", id: run.id },
      } as const;
      if ((await take(tx, { id: step.id, harnessId: h.id }, cls, this.refused)) === "queued") {
        if (run.source === "agent") await recordAudit(tx, { ...life, action: "job.queued", details: { harnessId: h.id, harnessName: h.name } });
        return [undefined, (await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id)))[0]];
      }
      const begun = await tx
        .update(stepRuns)
        .set({
          status: "running",
          sessionId: start.sessionId,
          harness,
          runnerId: isCloud(harness) ? CLOUD_SOURCE : harness.runnerId,
          start,
          startedAt: new Date(),
          pendingAction: null,
          // Before its memory is read (`launch`): a sharing that lands between counts as one after it began.
          ...(node.kind === "trigger" ? { shareVersion: sql`(select ${runs.shareVersion} from ${runs} where ${runs.id} = ${run.id})` } : {}),
        })
        .where(eq(stepRuns.id, step.id))
        .returning();
      if (run.source === "agent") {
        await recordAudit(tx, {
          ...life,
          action: "job.started",
          details: { harnessId: h.id, harnessName: h.name, ...(runnerRow ? { runnerId: runnerRow.id, runnerName: runnerRow.name } : {}) },
        });
      }
      return begun;
    });
    this.host.publish(held);
    if (queued) this.host.publish([{ type: "step", step: stepView(queued) }]);
    if (!started) return;
    annotate({ "dispand.harness.kind": harness.kind, "dispand.session.id": start.sessionId });
    this.host.publish([{ type: "step", step: stepView(started) }]);
    // Chat messages sent while it was queued go once the start is written (an unwritten one is
    // resent with them by the runner's reconcile).
    await this.launch(harness, start, started, start.interactive ? async () => this.host.ask(started.id) : undefined);
  }

  /**
   * A rule step whose every connection is taken queues on them all (`slots.ts`): the first of their harnesses to
   * free a slot with its connection still available hands it, pinned. Their harnesses serve their queues right away,
   * in their order, for a slot freed since the match. Its start goes once handed, as a queued start's does.
   */
  private async wait(run: RunRow, step: StepRow, { waiting: candidates, wake }: { waiting: Waiting[]; wake: string[] }) {
    const cls: QueueClass = run.trigger.type === "manual" ? "person" : "new";
    const [first] = candidates as [Waiting];
    const handed = await this.db.transaction(async (tx) => {
      const [open] = await tx
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.status, "pending"), isNull(stepRuns.matched), isNull(stepRuns.queuedAt), eq(stepRuns.working, false)))
        .for("update");
      if (!open) return [];
      await tx
        .update(stepRuns)
        // No placement left from an earlier hold: a candidate handed a slot writes its own (`availableNow`).
        .set({ harnessId: first.harnessId, candidates, placement: null, queuedAt: new Date(), queueClass: cls, pendingAction: { kind: "start" } })
        .where(eq(stepRuns.id, step.id));
      if (run.source === "agent") {
        const [h] = await tx.select({ name: harnesses.name }).from(harnesses).where(eq(harnesses.id, first.harnessId));
        await recordAudit(tx, {
          workspaceId: run.workspaceId,
          ownerId: run.ownerId,
          actor: { type: "job", runId: run.id },
          agentId: run.agentId,
          jobId: run.id,
          resource: { type: "job", id: run.id },
          action: "job.queued",
          details: { harnessId: first.harnessId, harnessName: h?.name ?? "" },
        });
      }
      const ids: string[] = [];
      // In id order: two such waits never take each other's harness locks the other way round.
      for (const harnessId of [...wake].sort((a, b) => a.localeCompare(b))) ids.push(...(await next(tx, harnessId, this.refused)));
      return ids;
    });
    const [queued] = await this.db.select().from(stepRuns).where(eq(stepRuns.id, step.id));
    if (queued) this.host.publish([{ type: "step", step: stepView(queued) }]);
    if (!handed.length) return;
    const rows = await this.db.select({ id: stepRuns.id, runId: stepRuns.runId }).from(stepRuns).where(inArray(stepRuns.id, handed));
    this.host.publish(rows.map((r) => ({ type: "slot" as const, runId: r.runId, stepId: r.id })));
  }

  /**
   * Hands a session start to the harness, with a Job's memory as it is now (`withMemory`): every start, first
   * or sent again, goes this way. Decided in the session's write turn (`inTurn`), on its step read again there
   * (`still`): nothing goes if the step ended, moved to another session, or had a start written or numbered
   * since `step` was read (that start already did what was decided), or was held since. A cloud start settles
   * once written (or found not to go); a runner's once queued in its turn. `asked`: its caller asked the gate
   * for it (`handOver`).
   */
  async launch(harness: Harness, start: StartParams, step: StepRow, written?: () => Promise<void>, asked = false) {
    if (!asked && this.gate && !(await this.admits("launch", step))) return;
    let handed!: () => void;
    const decided = new Promise<void>((resolve) => (handed = resolve));
    // What its caller checked may have changed while it waited for its turn: checked again there.
    const turn = this.delivery.inTurn(start.sessionId, async () => {
      const now = await this.still(step);
      // Held since it was read (its root paused, its slot given back: `reconcile`): it goes once handed a slot.
      if (!now || now.pendingAction || !holdsSlot(now)) return;
      // Its root paused at a checkpoint: the slot goes back, the start waits on.
      if (!(await rootGoing(this.db, now.runId, this.refused, now.id))) return this.host.holdNow(now.id, { kind: "start" });
      if (await this.refusedForScope(now)) return;
      await this.launchHere(harness, start, now, { written, handed });
    });
    // A cloud start is awaited: at boot, its record lands before the cloud runner's recovery reads. A runner's
    // until it is decided and handed to its adapter, never for its write: a runner that stops reading would hold
    // its caller (the scheduler's tick among them) up to the write deadline. A failure before then rejects there.
    if (isCloud(harness)) return turn;
    this.keep(turn.catch(() => undefined));
    await Promise.race([decided, turn]);
  }

  /**
   * `launch` in the session's write turn, on `step` as read there; a resume's start (`renumber`) comes from
   * `resumeHere`. Its grant is issued here, after every check: one per start that goes.
   */
  async launchHere(
    harness: Harness,
    start: StartParams,
    step: StepRow,
    { written, renumber, handed }: { written?: (() => Promise<void>) | undefined; renumber?: Renumber | undefined; handed?: (() => void) | undefined } = {},
  ) {
    // A conversation told again goes with the messages owed, as one turn: read here, where a start that waited (its
    // runner away) goes too. One numbered already is built again from what it carried (`startAgain`).
    if (!renumber && start.recap && step.startInput === null) {
      const owed = await undeliveredMessages(this.db, step.id);
      const asked = withRecap(owed);
      const built = resumePrompt(recapPrompt(start.prompt, asked.length > 0, owed[0]), [], asked, [], true);
      const ids = built.messages.map((m) => m.id);
      start = { ...start, prompt: built.prompt, ...(built.files.length ? { files: built.files } : {}) };
      if (ids.length) {
        const carry = this.carrying(step, [], ids, ids[0]!);
        const after = written;
        renumber = carry.renumber;
        written = async () => {
          await carry.recorded();
          await after?.();
        };
      }
    }
    // A runner session's start numbered and never received: on its runner's connection already, nothing more
    // (no grant, no write; its receipt is on its way); otherwise it goes again under its number, as it was.
    let again = false;
    if (!renumber && step.startInput !== null && !step.startDeliveredAt) {
      if (await this.adapter.onItsWay?.(step.sessionId!, step.startInput)) return;
      start = await this.startAgain(step);
      again = true;
    }
    // Every start and resume comes here. A steered Job's runner session starts steered (protocol 46), the strictest the
    // runner has, and its step says so: only such a session receives anything once the Job is steered (`owesSteeredStart`).
    // An older runner would read the steering text (its transcript, or a conversation told again) outside a steered start:
    // the step fails instead (`sessionTakesSteering`). A start sent again goes as it was numbered:
    // the runner may already run it (its receipt lost), so only a number's first send says what its session is; one that
    // went unsteered and meets a steered Job is ended and resumed steered (`owesSteeredStart`).
    // A community skill its session gets, or a community plugin granted natively, is outside text: marked before anything
    // starts, on a cloud harness too. A start sent again as it was numbered reads both anew: one numbered unsteered never
    // carries any.
    if ((await steerByCommunity(this.db, step.runId, step.nodeId)) && again && !start.steered) return await this.host.failNow(step, STEERED_ON_CLI);
    const steers = !again && !isCloud(harness) && (await steersSession(this.db, step.runId));
    if (steers) {
      if (!(await sessionTakesSteering(this.db, harness))) return await this.host.failNow(step, STEERED_ON_CLI);
      start = { ...start, steered: true };
      await this.db
        .update(stepRuns)
        .set({ start: sql`${stepRuns.start} || '{"steered":true}'::jsonb` })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, start.sessionId)));
    } else if (!again && !isCloud(harness) && start.steered) {
      // A resume of one steered before its agent kept its own settings again: a fresh start, as that choice says.
      const { steered: _steered, ...unsteered } = start;
      start = unsteered;
      await this.db
        .update(stepRuns)
        .set({ start: sql`${stepRuns.start} - 'steered'` })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, start.sessionId)));
    }
    // `recap` is the stored start's, never the runner's, which refuses what it doesn't know.
    const { recap: _recap, ...going } = start;
    const sent = await withMemory(this.db, harness, step, going);
    // A snapshot no writer makes (a bug, a migration) fails the step rather than run on a guess.
    if (!sent) return await this.host.failNow(step, STATE_UNREADABLE);
    // Stopped while its memory was read: it never starts. A stop committed after this read is sent
    // after the start, on the same connection.
    const [now] = await this.db.select({ status: stepRuns.status, placement: stepRuns.placement }).from(stepRuns).where(eq(stepRuns.id, step.id));
    if (!now || !ACTIVE_STEP.includes(now.status)) return;
    // A Private harness or runner serves only its owner's own work, read again at each start and resume (`runners/serves.ts`).
    if (!(await this.host.stillServed(step, harness))) return;
    const wait: PendingAction = { kind: step.startDeliveredAt ? "resume" : "start" };
    // The last check before a CLI's turn, whichever path starts it: past the limit on the subscription it runs on, it waits.
    if (!isCloud(harness) && (await budgetHolds(this.db, step.id, undefined, true)) === "planLimit") return await this.host.holdNow(step.id, wait);
    // A personal action gets a grant of its own for this start, after its checks; or it pauses.
    const issued =
      now.placement?.kind === "personal"
        ? await issueGrant(this.db, step.id, (tx, grant) =>
            this.host.auditPersonal(tx, step.id, "job.grantIssued", {
              grantId: grant.id,
              enrollmentId: grant.enrollmentId,
              ...(step.runnerId ? { runnerId: step.runnerId } : {}),
            }),
          )
        : null;
    if (issued && "paused" in issued) {
      await this.host.pausePersonal(step.id, wait, issued.paused);
      return;
    }
    await this.dispatch(harness, sent, step, issued?.grant, { written, renumber, handed });
  }

  /**
   * Records what a start's prompt carries: with its number when its adapter gives one (`renumber`; its receipt then
   * delivers them), else once it is written (`recorded`: a cloud session took them). `owedIn`: the owed input a
   * personal worker starts for (`workerSpent`).
   */
  carrying(step: StepRow, answers: string[], owed: string[], owedIn: string | null): { renumber: Renumber; recorded: () => Promise<void> } {
    const sessionId = step.sessionId!;
    const lostBefore = this.delivery.lostCount(sessionId);
    const startedFor = async (db: Db | Tx, where: SQL | undefined) => {
      if (step.placement?.kind !== "personal") return;
      await db.update(stepRuns).set({ workerStartedFor: owedIn }).where(where);
    };
    return {
      renumber: {
        expect: step.startInput,
        carried: async (tx, n) => {
          if (answers.length) await tx.update(questions).set({ carriedIn: n }).where(inArray(questions.id, answers));
          if (owed.length) await tx.update(messages).set({ carriedIn: n }).where(inArray(messages.id, owed));
          // Codex's admitted input, standing for the start's turn: its turn's start marks it delivered (the receipt, all it carries).
          if (owed.length && step.harness?.kind === "codex") await tx.update(stepRuns).set({ codexInputId: owed[0]! }).where(eq(stepRuns.id, step.id));
          await tx
            .update(stepRuns)
            .set({ pendingAction: null })
            .where(and(eq(stepRuns.id, step.id), resumeOwned()));
          await startedFor(tx, eq(stepRuns.id, step.id));
        },
      },
      recorded: async () => {
        await this.delivery.delivered(questions, answers, sessionId, lostBefore);
        await this.delivery.delivered(messages, owed, sessionId, lostBefore);
        // A session its adapter doesn't number (`carried` never runs): recorded once written. Never over a numbered
        // one's, which a message sent since the frame left may have cleared.
        await startedFor(this.db, and(eq(stepRuns.id, step.id), isNull(stepRuns.startInput)));
      },
    };
  }

  /**
   * The step read again in its session's write turn, to decide a start on: while it still runs that session,
   * active, with the start `listed` was read with (neither written nor numbered since).
   */
  async still(listed: StepRow): Promise<StepRow | undefined> {
    const [now] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.id, listed.id), eq(stepRuns.sessionId, listed.sessionId!), inArray(stepRuns.status, ACTIVE_STEP)));
    const same = now?.startInput === listed.startInput && now.startDeliveredAt?.getTime() === listed.startDeliveredAt?.getTime();
    return same ? now : undefined;
  }

  /**
   * Writes a start as it is to the harness, in the session's write turn (`launchHere`), without waiting for it
   * to arrive. Once written, the step records it in that turn (and `written` runs), and the session's sender is
   * asked: what waited for the start goes after it. Unwritten, the runner's next reconcile sends it again. A
   * failure fails the step, never its caller.
   */
  private async dispatch(
    harness: Harness,
    start: StartParams,
    step: StepRow,
    grant: Grant | undefined,
    { written, renumber, handed }: { written?: (() => Promise<void>) | undefined; renumber?: Renumber | undefined; handed?: (() => void) | undefined },
  ): Promise<void> {
    // How the start ended, once it has: delivered, waiting for its runner, refused, or failed.
    const outcome = (result: string) => counts.counter("dispand.sessions.started").add(1, { "dispand.harness.kind": harness.kind, "dispand.result": result });
    // Out of the protocol's bounds, the runner would refuse it and every reconcile would resend it.
    const problem = isCloud(harness) ? null : startProblem(harness, start);
    if (problem) {
      outcome("refused");
      const out: Out[] = [];
      const failed = this.host
        .runTx(step.runId, (tx) => this.host.fail(tx, step, problem, out))
        .then(() => this.host.publish(out))
        .catch((err: unknown) => logError("session start failed", err, { ref: step.id }));
      this.keep(failed);
      return;
    }
    try {
      const starting = this.adapter.start(harness, start, grant, renumber);
      handed?.();
      const on = await starting;
      // Not to go at all (its step stopped, or another resume numbered its session since), or not written.
      if (on === null) return outcome("stopped");
      if (!on) return outcome("offline");
      // With the connection it went on: a cloud session reported on a later one without it was lost (`reconcile`).
      // Delivered now unless its adapter numbered it (a runner's, protocol 43): then its receipt says so. A cloud
      // resume is, with its record, the one a slot was handed for, if one was: a hand-over reading after it finds
      // it done (a runner's start clears it as it is numbered, `Renumber.carried`).
      await this.db
        .update(stepRuns)
        .set({
          startDeliveredAt: sql`case when ${stepRuns.startInput} is null then now() else ${stepRuns.startDeliveredAt} end`,
          startConnection: typeof on === "string" ? on : null,
          ...(renumber
            ? { pendingAction: sql`case when ${stepRuns.startInput} is null and ${resumeOwned()} then null else ${stepRuns.pendingAction} end` }
            : {}),
        })
        .where(and(eq(stepRuns.id, step.id), eq(stepRuns.sessionId, start.sessionId)));
      await written?.();
      this.host.ask(step.id);
      // Last: a failure above is counted once, as failed.
      outcome("ok");
    } catch (err) {
      outcome("failed");
      logError("session start failed", err, { ref: step.id });
      await this.host.failNow(step, stored("engine.fail.sessionNotStarted"));
    }
  }

  /**
   * Rights shrink at once: a Job told of a row's change never gets it once its agent may no
   * longer read that table, nor a Job told of a poll's item once its agent lost the tool or the
   * action stopped being pollable, however long its start waited (a runner offline, a resume).
   * Called right before each start of its session is sent; fails the step and says so when it must not go.
   */
  /** `runnerId`: the runner it goes to, by default the one on its row. */
  async refusedForScope(step: StepRow, runnerId = step.runnerId): Promise<boolean> {
    const problem = await lostScope(this.db, step.runId, runnerId);
    if (!problem) return false;
    await this.host.failNow(step, problem);
    return true;
  }

  /**
   * A runner session's start (protocol 43) that was never received, as it goes again under its number:
   * built anew from rows, as every send is. A resume's prompt carries again what it carried
   * (`carried_in`), each answer checked again, and resumes the CLI session. A start that resumes no
   * CLI session gets a fresh folder: the runner may have made the first before the connection went.
   */
  private async startAgain(step: StepRow): Promise<StartParams> {
    const n = step.startInput!;
    const sessionId = step.sessionId!;
    const answers = (
      await this.db
        .select()
        .from(questions)
        .where(and(eq(questions.sessionId, sessionId), eq(questions.carriedIn, n)))
        .orderBy(asc(questions.answeredAt))
        .for("update")
    ).filter(isRunBound);
    const carried = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.stepRunId, step.id), eq(messages.carriedIn, n)))
      .orderBy(asc(messages.position));
    let start: StartParams = step.start!;
    if (step.cliSessionId || answers.length || carried.length || n > 1 || start.recap) {
      const waiting = (
        await this.db
          .select()
          .from(questions)
          .where(and(eq(questions.sessionId, sessionId), eq(questions.status, "pending"), eq(questions.orphaned, true)))
      ).filter(isRunBound);
      // Only a runner's numbered start comes here: it carries the same files again.
      const built = resumePrompt(
        step.cliSessionId
          ? null
          : start.recap
            ? recapPrompt(start.prompt, answers.length + carried.length > 0, (await undeliveredMessages(this.db, step.id))[0])
            : start.prompt,
        await withWarnings(this.db, step.id, await Promise.all(answers.map((q) => this.delivery.checkedAnswer(q)))),
        carried,
        waiting,
        true,
      );
      // What a check made longer since no longer fits: owed again, to follow the start.
      // What no longer fits is owed again, as `resumeHere`'s overflow is, while this start is still not received.
      await this.delivery.oweAgain(
        { id: step.id, sessionId },
        built.laterAnswers.map((q) => q.id),
        built.laterMessages.map((m) => m.id),
        n,
      );
      start = {
        ...start,
        prompt: built.prompt,
        ...(built.files.length ? { files: built.files } : {}),
        ...(step.cliSessionId ? { resumeCliSessionId: step.cliSessionId } : {}),
      };
    }
    if (start.resumeCliSessionId) return start;
    const runKey = `${step.runId}-${step.id}-${Date.now().toString(36)}`;
    await this.db
      .update(stepRuns)
      .set({ start: { ...step.start!, runKey } })
      .where(eq(stepRuns.id, step.id));
    return { ...start, runKey };
  }
}
