import {
  attachmentPath,
  isAttachmentPath,
  mcpActionName,
  parseRule,
  type Answer,
  type Grant,
  type HarnessEvent,
  type HoldReason,
  type ServerToRunner,
  type SessionFile,
  type SessionStart,
} from "@dispand/runner-protocol";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { DataEvents } from "../data/events.ts";
import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { agents, messages, plugins, questions, runs, stepRuns, type MessageFile } from "../db/schema.ts";
import { inRunScope, inScope, SYSTEM } from "../db/scope.ts";
import { usedOnRunner } from "../skills/runner-access.ts";
import { MAX_SESSION_SKILLS, runnerServers, sessionTooling } from "./tooling.ts";
import { runnerForRun } from "./session-harness.ts";
import { ACTIVE_STEP } from "./step-status.ts";
import { exposedName } from "../platform/exposed.ts";
import { jobTokenOf } from "../platform/token.ts";
import { jobMemoryFiles } from "../memory/read.ts";
import { logError } from "../log.ts";
import type { NumberedInput, RunnerHub } from "../runners/hub.ts";
import { Engine } from "./engine.ts";
import { attributed } from "./answers.ts";
import { CloudRunner, combineToolCallers, noTools, type ToolCaller } from "../cloud/runner.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import type { ClientHarness, ModelClient } from "../cloud/model-client.ts";
import type { SecretBox } from "../secrets.ts";
import { connectorToolExecutor, InstalledTools } from "../tools/executor.ts";
import { discoverUnlisted } from "../tools/store.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import { type AgentAnswerer, type CliHarness, type HarnessAdapter, type InputRow, type InterruptOutcome, type Renumber, type StartParams } from "./harness.ts";
import { newId } from "../ids.ts";
import { RoutingAdapter } from "./routing-adapter.ts";
import type { PlaceGate } from "./places.ts";
import { oneLine } from "../text.ts";
import type { Gate } from "../spending/reservations.ts";

/**
 * A chat message to a CLI session with its files: each at a path Dispand makes in the run folder
 * (`attachmentPath`), which the text names, the original name only as words beside it. A path
 * that isn't `isAttachmentPath` (one a CLI reads as configuration) is refused here, before any
 * runner is told: the runner refuses it again.
 */
export function chatFiles(text: string, files: MessageFile[]): { text: string; files?: SessionFile[] } {
  if (files.length === 0) return { text };
  const sent = files.map((f) => ({ attachmentId: f.id, path: attachmentPath(f.id, f.name) }));
  if (sent.some((f) => !isAttachmentPath(f.path))) throw new Error("an attachment's path isn't one a session may get");
  const lines = sent.map((f, i) => `- ${f.path} (attached as “${oneLine(files[i]!.name)}”)`);
  return { text: `${text}\n\nFiles attached to this message, copied into your working folder (paths relative to it):\n${lines.join("\n")}`, files: sent };
}

/** The frame a start message fits in, and what is left spare in it. */
const MAX_FRAME_BYTES = 1024 * 1024;
const FRAME_MARGIN_BYTES = 32 * 1024;

/**
 * CLI harnesses: sessions run on a runner, reached through the hub. A session's start, chat messages
 * and answers are numbered here (protocol 43): each at its first write, in the order written. The
 * engine writes them one at a time per session (`Engine.inTurn`), so the wire carries them in number
 * order. A number stays its row's while it isn't received: a write asked for again goes under it. The
 * session's receipt (`received`, `Engine.apply`) is what marks them delivered.
 */
export class CliHarnessAdapter implements HarnessAdapter<CliHarness> {
  private readonly interrupts = new Map<string, { runnerId: string; sessionId: string; turnId: string; finish: (outcome: InterruptOutcome) => void }>();
  constructor(
    private readonly db: Db,
    private readonly hub: RunnerHub,
    /** Opens a Job's token for its sessions' starts; without one, sessions get no Job server. */
    private readonly secrets?: SecretBox,
  ) {}

  /** The token of the Job the session works for, read at each start (a resume gets it too): it is never kept with the step. */
  private async jobToken(sessionId: string): Promise<string | null> {
    if (!this.secrets) return null;
    const [run] = await this.db
      .select({ id: runs.id, tokenSealed: runs.tokenSealed })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(eq(stepRuns.sessionId, sessionId), eq(runs.source, "agent"), inArray(runs.status, ["running", "waiting"])));
    return run ? jobTokenOf(this.secrets, run) : null;
  }

  /**
   * The session's agent's skill packages and runner tools (`tooling.ts`), read at each start
   * like the token: a resume carries them as they are then. HTTP tools never travel: their
   * address and headers stay on the server. Only a tool of the harness's own runner is sent.
   */
  private async tooling(
    sessionId: string,
    runnerId: string,
    db: Db = this.db,
    kind?: string,
  ): Promise<Pick<SessionStart, "skills" | "mcpServers" | "nativePlugins"> & { unasked: string[] }> {
    const tooling = await sessionTooling(db, sessionId);
    kind ??= (await db.select({ harness: stepRuns.harness }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]?.harness?.kind;
    // Only the packages this runner is served (`usedOnRunner`): one it would be refused, as when
    // the agent moved to a harness elsewhere since the Job was created, would fail the start.
    const skills: typeof tooling.skills = [];
    for (const skill of tooling.skills) {
      if (skills.length < MAX_SESSION_SKILLS && (await usedOnRunner(db, runnerId, skill.packageId))) skills.push(skill);
    }
    return {
      skills,
      ...(tooling.nativePlugins.length ? { nativePlugins: tooling.nativePlugins } : {}),
      // With each, the actions the agent lets run unasked: the runner doesn't prompt for these
      // (per-agent grants only in Jobs; run-only grants also in workflow sessions).
      mcpServers: runnerServers(tooling, runnerId).map((t) => {
        const grants = tooling.jobId ? t.unasked : (t.runUnasked ?? []);
        const unasked = t.actions
          .filter(
            (a) =>
              grants.includes(a.name) &&
              a.name.length <= 200 &&
              t.actions.filter((other) => mcpActionName(other.name, kind) === mcpActionName(a.name, kind)).every((other) => grants.includes(other.name)),
          )
          .map((a) => a.name)
          .slice(0, 500);
        const own = { ...(t.denied.length ? { denied: t.denied } : {}), ...(unasked.length ? { unasked } : {}) };
        return t.plugin ? { name: t.server, type: "plugin" as const, ...t.plugin, ...own } : { name: t.server, type: "runner" as const, tool: t.tool, ...own };
      }),
      // The actions the agent lets run unasked, under the names the tools endpoint lists them:
      // the CLI doesn't prompt for these. As many as the protocol carries; it prompts for the
      // rest, and the endpoint, which decides alone, runs them all the same.
      unasked: tooling.httpTools
        .flatMap((tool) => tool.actions.filter((a) => tool.unasked.includes(a.name)).map((a) => exposedName(tool, a.name)))
        .sort()
        .slice(0, 500),
    };
  }

  /**
   * The number the session's start goes under: its current one while it was never received, unless
   * `renumber` asks for a new one. A new one retires, in its transaction, every input of the session
   * that was never received (none goes again under its number: a resume carries it, or it is owed
   * again), then `renumber` records what the start carries. Null when the step has no such session,
   * when a start that isn't renumbered was received, or when the session's start is no longer the one
   * `renumber` expects (another resume numbered it since: a resume is numbered once).
   */
  private numberStart(sessionId: string, renumber?: Renumber): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      const [step] = await tx
        .select({ id: stepRuns.id, numbered: stepRuns.inputsNumbered, start: stepRuns.startInput, received: stepRuns.startDeliveredAt })
        .from(stepRuns)
        // Only while its step runs: a start decided before a stop never goes after it.
        .where(and(eq(stepRuns.sessionId, sessionId), inArray(stepRuns.status, ACTIVE_STEP)))
        .for("update");
      if (!step) return null;
      // Received since its sender read it (a retry of it): nothing goes again.
      if (!renumber && step.start !== null) return step.received ? null : step.start;
      if (renumber && step.start !== renumber.expect) return null;
      const n = step.numbered + 1;
      const numbered = <T extends typeof messages | typeof questions>(table: T) =>
        and(isNull(table.deliveredAt), or(isNotNull(table.input), isNotNull(table.carriedIn)));
      await tx
        .update(messages)
        .set({ input: null, carriedIn: null })
        .where(and(eq(messages.stepRunId, step.id), numbered(messages)));
      await tx
        .update(questions)
        .set({ input: null, carriedIn: null })
        .where(and(eq(questions.sessionId, sessionId), numbered(questions)));
      await tx.update(stepRuns).set({ inputsNumbered: n, startInput: n, startDeliveredAt: null, carryFrom: null }).where(eq(stepRuns.id, step.id));
      await renumber?.carried(tx, n);
      return n;
    });
  }

  /**
   * The number a chat message or an answer goes under: its own once given, else the session's next.
   * Null when the session's start has none yet (the input goes after its start), the row isn't the
   * session's, or it no longer needs one: received, or carried by a start (a resume numbered after the
   * send read it). Null too when a resume of the session is owed (`carry_from`: its start decides
   * what goes after it), or when an answer's `orphaned` changed since its sender read it (a resume owes
   * it as words now). The number is the decision to send: the first path to number a row sends it.
   */
  private numberInput(sessionId: string, input: InputRow): Promise<number | null> {
    const table = input.table === "messages" ? messages : questions;
    return this.db.transaction(async (tx) => {
      // Locked: a session reopened meanwhile (new session, counters reset) waits, or is found gone.
      const [step] = await tx
        .select({ id: stepRuns.id, start: stepRuns.startInput, carryFrom: stepRuns.carryFrom })
        .from(stepRuns)
        // Only while its step runs: an input on its way when the Job was stopped never goes after the stop.
        .where(and(eq(stepRuns.sessionId, sessionId), inArray(stepRuns.status, ACTIVE_STEP)))
        .for("update");
      if (!step || step.start === null || step.carryFrom !== null) return null;
      const own = table === messages ? eq(messages.stepRunId, step.id) : eq(questions.sessionId, sessionId);
      const [row] = await tx
        .select({
          input: table.input,
          carriedIn: table.carriedIn,
          deliveredAt: table.deliveredAt,
          orphaned: input.table === "questions" ? questions.orphaned : sql<null>`null`,
        })
        .from(table)
        .where(and(eq(table.id, input.id), own));
      // In a resume's prompt (it goes with that start, never as itself too), or received already.
      if (!row || row.carriedIn !== null || row.deliveredAt) return null;
      if (input.table === "questions" && row.orphaned !== input.orphaned) return null;
      if (row.input !== null) return row.input;
      const [given] = await tx
        .update(stepRuns)
        .set({ inputsNumbered: sql`${stepRuns.inputsNumbered} + 1` })
        .where(eq(stepRuns.id, step.id))
        .returning({ n: stepRuns.inputsNumbered });
      // By its table's name: what writes runs, triggers or fires is read off the code (`trigger-locks.test.ts`).
      if (input.table === "messages") await tx.update(messages).set({ input: given!.n }).where(eq(messages.id, input.id));
      else await tx.update(questions).set({ input: given!.n }).where(eq(questions.id, input.id));
      return given!.n;
    });
  }

  /** Writes a numbered chat message or answer (in its session's turn, `Engine.inTurn`): true once it is on the runner's connection. */
  private async numbered(sessionId: string, input: InputRow | undefined, frame: (n: number) => NumberedInput): Promise<boolean> {
    const runnerId = await this.runnerOf(sessionId);
    // Numbered at its first send: nothing is, while its runner is away. Every engine path names the row.
    if (!input || !this.hub.isOnline(runnerId)) return false;
    const n = await this.numberInput(sessionId, input);
    if (!n) return false;
    const written = await this.hub.sendInput(runnerId, frame(n));
    return written === "written" || written === "carried";
  }

  async onItsWay(sessionId: string, n: number): Promise<boolean> {
    return this.hub.inputOnItsWay(await this.runnerOf(sessionId), sessionId, n);
  }

  undecided(runnerId: string, sessionId: string): Promise<void> | null {
    return this.hub.decided(runnerId, sessionId);
  }

  decide(runnerId: string, connection: string, sessionId: string): void {
    this.hub.decide(runnerId, connection, sessionId);
  }

  /** In its session's turn (`Engine.inTurn`): after the inputs written before it, before those written after. */
  async start(harness: CliHarness, params: StartParams, grant?: Grant, renumber?: Renumber): Promise<boolean | null> {
    const { runKey, jobMemory, ...start } = params;
    const jobToken = await this.jobToken(params.sessionId);
    const [stored] = jobToken
      ? await this.db
          .select({ rules: agents.cliRules, remembered: runs.remembered, agentId: agents.id })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .innerJoin(agents, and(eq(agents.id, runs.agentId), eq(agents.workspaceId, runs.workspaceId)))
          .where(eq(stepRuns.sessionId, params.sessionId))
      : [];
    const nativeRules = (stored?.rules ?? []).filter((rule) => rule.cli === harness.kind && parseRule(harness.kind, rule.rule) !== null);
    const forRun = (decision: "allow" | "deny") =>
      (stored?.remembered[decision] ?? []).flatMap((s) =>
        s.kind === "cli" && s.agentId === stored?.agentId && s.cli === harness.kind && parseRule(harness.kind, s.rule) ? [s.rule] : [],
      );
    const rules = {
      allow: [...new Set([...forRun("allow"), ...nativeRules.filter((r) => r.decision === "allow").map((r) => r.rule)])].slice(0, 200),
      deny: [...new Set([...forRun("deny"), ...nativeRules.filter((r) => r.decision === "deny").map((r) => r.rule)])],
    };
    if (rules.deny.length > 200) throw new Error("Too many native denial rules for one session");
    const { unasked, ...tooling } = await this.tooling(params.sessionId, harness.runnerId, this.db, harness.kind);
    // What this start names, kept on the step for the run view: ids and names only.
    const ids = (tooling.nativePlugins ?? []).map((p) => p.pluginId);
    const named = ids.length ? await this.db.select({ pluginId: plugins.id, name: plugins.name }).from(plugins).where(inArray(plugins.id, ids)) : [];
    const msg: NumberedInput = {
      type: "session.start",
      n: 0,
      start: {
        ...start,
        harness: harness.kind,
        cwd: { mode: "per-run", runKey },
        permissionMode: harness.permissionMode,
        ...(harness.model ? { model: harness.model } : {}),
        ...(grant ? { grant } : {}),
        ...tooling,
        ...(jobToken ? { jobToken, ...(unasked.length ? { unasked } : {}), ...(rules.allow.length || rules.deny.length ? { rules } : {}) } : {}),
        // The harness's kind and permission mode go together: the procedures only store matching ones.
      } as SessionStart,
    };
    // A Job's memory as files, filled within what the rest of the start leaves of the frame.
    if (jobMemory && msg.type === "session.start") {
      const memory = jobMemoryFiles(jobMemory, MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(msg)) - FRAME_MARGIN_BYTES);
      if (memory.length) msg.start.memory = memory;
    }
    // Numbered once built, right before it goes (none while its runner is away): a start that failed before has no number.
    if (!this.hub.isOnline(harness.runnerId)) return false;
    const n = await this.numberStart(params.sessionId, renumber);
    if (n === null) return null;
    msg.n = n;
    const written = await this.hub.sendInput(harness.runnerId, msg);
    const sent = written === "written" || written === "carried";
    // Only a start the runner got: a failed one leaves the last delivered list.
    if (sent)
      await this.db
        .update(stepRuns)
        .set({ nativePlugins: named.sort((a, b) => a.name.localeCompare(b.name)) })
        .where(eq(stepRuns.sessionId, params.sessionId))
        .catch((err: unknown) => logError("step native plugins not saved", err));
    return sent;
  }

  async narrowPermissions(sessionId: string, db: Db = this.db): Promise<boolean> {
    const runnerId = await this.runnerOf(sessionId);
    const { mcpServers } = await this.tooling(sessionId, runnerId, db);
    return this.deliver(runnerId, {
      type: "session.permissions",
      sessionId,
      servers: mcpServers.flatMap((ref) =>
        ref.type !== "http" ? [{ name: ref.name, unasked: ref.unasked ?? [], ...(ref.denied?.length ? { denied: ref.denied } : {}) }] : [],
      ),
    });
  }

  send(sessionId: string, text: string, files: MessageFile[] = [], input?: InputRow): Promise<boolean> {
    return this.numbered(sessionId, input, (n) => ({ type: "session.send", sessionId, n, ...chatFiles(text, files) }));
  }

  steer(sessionId: string, turnId: string, requestId: string, text: string, files: MessageFile[] = []): Promise<boolean> {
    return this.numbered(sessionId, { table: "messages", id: requestId }, (n) => ({
      type: "session.send",
      sessionId,
      n,
      ...chatFiles(text, files),
      steer: { turnId, requestId },
    }));
  }

  answer(sessionId: string, questionId: string, answer: Answer, by?: AgentAnswerer, input?: InputRow): Promise<boolean> {
    // The protocol's answer has no answerer: an agent's says it in its own words.
    return this.numbered(sessionId, input, (n) => ({ type: "session.answer", sessionId, n, questionId, answer: by ? attributed(answer, by.name) : answer }));
  }

  stop(sessionId: string, runnerId: string): Promise<boolean> {
    return this.deliver(runnerId, { type: "session.stop", sessionId });
  }

  holdSession(sessionId: string, runnerId: string, reason: HoldReason): Promise<boolean> {
    return this.deliver(runnerId, { type: "session.interrupt", sessionId, hold: reason });
  }

  async interrupt(sessionId: string, turnId: string): Promise<InterruptOutcome> {
    const runnerId = await this.runnerOf(sessionId);
    const requestId = newId("int");
    return new Promise<InterruptOutcome>((resolve) => {
      const timer = setTimeout(() => finish("failed"), 10_000);
      const finish = (outcome: InterruptOutcome) => {
        clearTimeout(timer);
        this.interrupts.delete(requestId);
        resolve(outcome);
      };
      this.interrupts.set(requestId, { runnerId, sessionId, turnId, finish });
      void this.deliver(runnerId, { type: "session.interrupt", sessionId, turnId, requestId }).then(
        (sent) => {
          if (!sent) finish("failed");
        },
        () => finish("failed"),
      );
    });
  }

  acknowledge(runnerId: string, sessionId: string, event: HarnessEvent): void {
    if (event.type !== "interrupt-result") return;
    const pending = this.interrupts.get(event.requestId);
    if (pending?.runnerId === runnerId && pending.sessionId === sessionId && pending.turnId === event.turnId) pending.finish(event.outcome);
  }

  private async deliver(runnerId: string, msg: Exclude<ServerToRunner, { n: number }>): Promise<boolean> {
    return !!(await this.hub.send(runnerId, msg));
  }

  private async runnerOf(sessionId: string): Promise<string> {
    const [row] = await this.db
      .select({ runnerId: stepRuns.runnerId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(eq(stepRuns.sessionId, sessionId), runnerForRun(this.db, stepRuns.runnerId)));
    if (!row?.runnerId) throw new Error("unknown session");
    return row.runnerId;
  }
}

/**
 * What an engine calls besides runners: installed tools (through `connector`, Tool steps run), cloud agents' tools and model clients;
 * `files`, where attachments are kept (a cloud Job reads its chat files and keeps its tools' files there);
 * `gate`, asked before work on a step's place (`PlaceGate`); `connection`, the cloud runner's
 * (`CloudRunner.connection`), which its calls reserve on.
 */
export type EngineDeps = {
  connector?: ToolConnector;
  tools?: ToolCaller;
  client?: (h: ClientHarness) => ModelClient;
  files?: FileStore;
  gate?: PlaceGate;
  connection?: string;
};

/**
 * An engine over the hub's runners and the in-process cloud runner: their events go to it, each
 * runner is reconciled once caught up, and cloud sessions on `recover()`. Tool steps call
 * installed tools through `deps.connector` (none: they fail).
 */
export function createEngine(db: Db, hub: RunnerHub, secrets: SecretBox, dataEvents: DataEvents, deps: EngineDeps = {}): Engine {
  const installed = deps.connector ? new InstalledTools(db, secrets, deps.connector) : undefined;
  // A cloud session's tools: the caller's (Dispand's own, in the app) and its agent's HTTP tools, called through the connector.
  const tools = installed ? combineToolCallers(deps.tools ?? noTools, installedToolCaller(db, installed, deps.files)) : (deps.tools ?? noTools);
  // A cloud session's turns and events run in its run's scope, whoever woke the session (`inRunScope`).
  const inSessionRun = async <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const [step] = await inScope(SYSTEM, () => db.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId)));
    return step ? inRunScope(db, step.runId, work) : work();
  };
  const cloud: CloudRunner = new CloudRunner(db, secrets, {
    tools,
    claimTurn: (sessionId): Promise<boolean> => inSessionRun(sessionId, () => engine.claimCloudTurn(sessionId)),
    reserve: (sessionId, call): Promise<Gate> => inSessionRun(sessionId, () => engine.reserveCall(sessionId, call, cloud.connection)),
    ...(deps.gate ? { gate: deps.gate } : {}),
    ...(deps.client ? { client: deps.client } : {}),
    ...(deps.files ? { files: deps.files } : {}),
    ...(deps.connection ? { connection: deps.connection } : {}),
  });
  const cli = new CliHarnessAdapter(db, hub, secrets);
  const engine: Engine = new Engine(
    db,
    new RoutingAdapter(db, cli, cloud),
    cloud,
    dataEvents,
    installed ? connectorToolExecutor(installed) : undefined,
    secrets,
    deps.gate,
  );
  hub.onEvent((runnerId, sessionId, event, seq) => {
    cli.acknowledge(runnerId, sessionId, event);
    return engine.onHarnessEvent(sessionId, event, { runnerId, seq });
  });
  hub.onCaughtUp(async (runnerId, sessions, connection) => {
    await engine.reconcile(runnerId, sessions, connection);
    // Not awaited: its replies come through this connection's receive loop, which waits on this handler.
    void discoverUnlisted(db, hub, engine, runnerId).catch((err: unknown) => logError("runner tools not listed on connect", err, { runnerId }));
  });
  cloud.onEvent((sessionId, event, seq) => inSessionRun(sessionId, () => engine.onCloudEvent(sessionId, event, seq)));
  return engine;
}
