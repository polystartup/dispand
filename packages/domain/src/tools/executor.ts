import { githubFloor } from "../git/floors.ts";
import { heldRefusal } from "../workspace/gate.ts";
import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tools as toolsTable } from "../db/schema.ts";
import { logError } from "../log.ts";
import { meter, recordError, tracer } from "../telemetry/index.ts";

const traces = tracer("tools");
const counts = meter("tools");
import { SecretError, type SecretBox } from "../secrets.ts";
import type { ToolStep } from "../workflows/model.ts";
import type { ToolSchema } from "../workflows/tool-steps.ts";
import { whileOpen } from "../workspace/open-calls.ts";
import { coerceArguments, toolErrorText, toolOutputs, type ArgValue } from "./arguments.ts";
import { stored } from "../messages/index.ts";
import { ConfirmationDeclined, ToolError, type ToolConnector, type ToolResult } from "./mcp.ts";

/**
 * A tool's call: its result, or a short reason. `confirmation`: how Dispand answered the server's confirmation request, if it sent one.
 * `signIn`: whose sign-in it was made with, or why there was none (`signInFor`), once chosen.
 */
export type ToolCalled = ({ ok: true; result: ToolResult } | { ok: false; error: string }) & {
  confirmation?: "accepted" | "declined";
  signIn?: "shared" | "own" | NoSignIn["kind"];
  /** The recorded call whose answer was lost (`tool_effects`, `uncertain`): what the agent settles (`settle_call`). */
  uncertain?: string;
  /** Who settles it for an agent that has no `settle_call` (`askForAgent`). */
  askedFor?: "person" | "nobody";
  /** A Tool step's call made again, refused as its tool goes elsewhere or as another account now (`startEffect`): `uncertain` is the one it repeats. */
  changed?: true;
};
import { enabledActions } from "./catalog.ts";
import { askLater } from "./ask-later.ts";
import { type NoSignIn, signInFor, type Work } from "./sign-in-for.ts";
import { usableFor } from "./access.ts";
import { limitAccount } from "../access/limit-writes.ts";
import { connectionTarget, sameTool, serverName, targetMark, toolMark } from "./store.ts";
import { recordAccount } from "../workspace/private-reads.ts";
import { type Effect, settleEffect, startEffect } from "./effects.ts";
import { askForAgent, refusalText } from "./effect-settling.ts";
import { APPROVE_PULL_REQUEST, CHECKOUT_REPOSITORY, isServed, QUEUE_MERGE, WAIT_FOR_PULL_REQUEST } from "../git/actions.ts";
import { approvePullRequest } from "../git/approve.ts";
import { waitForPullRequest } from "../git/pull-wait.ts";
import type { Condition } from "../engine/conditions.ts";
import type { Waited } from "../engine/engine.ts";
import { queueMerge } from "../git/merge.ts";
import { openRepository } from "../git/open.ts";
import { GITHUB, type GitPlaces, publishBranch } from "../git/publish.ts";
import { isPublicRepository } from "../git/host.ts";
import type { FileStore } from "../data/file-store.ts";

type Row = typeof toolsTable.$inferSelect;

/** Whether a GitHub tool's headers set its server read-only (`X-MCP-Readonly: true`, its remote server's setting). */
const readOnlyGitHub = (headers: Record<string, string>) =>
  Object.entries(headers).some(([name, value]) => name.toLowerCase() === "x-mcp-readonly" && /^(true|1)$/i.test(value.trim()));

/**
 * How a call goes. `signal` cancels it. `approved`: a person approved this exact call just before it (`ToolConnector.callAction`).
 * `mark`: the `toolMark` it was listed or approved under; it is made only if that still holds.
 */
type CallOptions = { signal: AbortSignal; approved?: boolean; mark?: string; callId?: string; stepRunId?: string };

/**
 * The workspace's tools among `ids`, as the workflow model checks Tool steps against them. Locked
 * `FOR SHARE`: inside a run's creation, a delete of one of them waits for the run (and then sees
 * it) or goes first (and the run sees the tool gone).
 */
export async function loadToolSchemas(db: Db | Tx, workspaceId: string, ids: string[]): Promise<ToolSchema[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: toolsTable.id, name: toolsTable.name, kind: toolsTable.kind, actions: toolsTable.actions, disabled: toolsTable.disabled })
    .from(toolsTable)
    .where(and(eq(toolsTable.workspaceId, workspaceId), inArray(toolsTable.id, ids)))
    .for("share");
  return rows.map(({ disabled, ...row }) => ({ ...row, actions: enabledActions({ ...row, disabled }), ...(disabled.length ? { disabled } : {}) }));
}

/** Calls whose answer came while their workspace was held: left `calling`, they are this process's but under way no more, and the release's recovery takes them as uncertain (`Engine.recoverHere`). */
export const heldSettles = new Set<string>();

/** Every tool call under way in this process, whoever made it (a CLI's, a cloud session's, a Tool step's): see `callsUnderWay`. */
const underWay = new Set<Promise<unknown>>();

/** Settles once no tool call is under way in this process: a stopping server waits for them (`Engine.drain`, until its deadline). */
export async function callsUnderWay(): Promise<void> {
  while (underWay.size) await Promise.allSettled([...underWay]);
}

/** Aborted to cut the calls under way (`cutCallsUnderWay`); once it is, no call starts. */
let cut = new AbortController();

/**
 * A stopping server past its drain's deadline cuts the calls still under way: each is answered at once as one whose outcome is
 * unknown (`uncertain`, `uncertainNotice`), while the server can still answer, in place of a connection reset. A call asked
 * for later isn't made: it would lose its answer as the server closes.
 */
export function cutCallsUnderWay(): void {
  cut.abort(new Error("the server is stopping"));
}

/** For a process that goes on after its drain (a test): calls start again. */
export function reopenCalls(): void {
  cut = new AbortController();
}

/**
 * The one way Dispand itself calls an installed tool's action: Tool steps through
 * `connectorToolExecutor`, cloud agents' tool calls through `mcpToolCaller`.
 * The tool's headers are opened from the secret box for the call only and go to its URL and
 * nowhere else; what comes back is redacted by the connector. A failure is a short
 * reason made here (a `ToolError`'s), quoting at most a bounded, redacted line of the server's text. It throws only when
 * the call can't be written before it goes (`openCall`: its workspace held), and then nothing went.
 */
export class InstalledTools {
  constructor(
    readonly db: Db,
    private readonly secrets: SecretBox,
    private readonly connector: ToolConnector,
    /** Told that a question went to someone's Inbox in this workspace (`Engine.questionChanged`). */
    private readonly asked: (workspaceId: string) => void = () => {},
    /**
     * How its Jobs' calls are recorded (`startEffect`): `connection`, the process's (`CloudRunner.connection`); `changed`, told that
     * a Job's call whose outcome is unknown was recorded (`Engine.effectsChanged`): its page's line. And what Dispand's own actions
     * need (`git/actions.ts`): `files`, the file store `publish_branch` reads a staged push from; `narrow`, what narrows a Job's
     * session once it opens a repository that isn't public (`narrowJob`); `wait`, what makes a Job's wait (`Engine.waitFor`),
     * where `wait_for_pull_request` ends its turn; `places`, tests only.
     */
    private readonly options: {
      connection: string | null;
      changed?: (runId: string) => void;
      files?: FileStore;
      narrow?: (runId: string) => Promise<string | null>;
      wait?: (runId: string, condition: Condition) => Promise<Waited>;
      places?: GitPlaces;
    } = {
      connection: null,
    },
  ) {}

  /** The workspace's tool, or null when it doesn't exist (or is another workspace's). */
  async find(workspaceId: string, toolId: string): Promise<Row | null> {
    const [row] = await this.db
      .select()
      .from(toolsTable)
      .where(and(eq(toolsTable.id, toolId), eq(toolsTable.workspaceId, workspaceId)));
    return row ? { ...row, actions: enabledActions(row) } : null;
  }

  /**
   * Calls `action` of `tool` with `args` (the connector's deadline applies), as `work`: whose it is
   * decides the sign-in it uses (`signInFor`), read now.
   */
  async call(tool: Row, work: Work, action: string, args: Record<string, unknown>, options: CallOptions): Promise<ToolCalled> {
    if (cut.signal.aborted) return { ok: false, error: stored("tools.call.stopping") };
    const signal = AbortSignal.any([options.signal, cut.signal]);
    const call = whileOpen(this.db, tool.id, () => this.traced(tool, work, action, args, { ...options, signal }));
    underWay.add(call);
    const gone = () => void underWay.delete(call);
    void call.then(gone, gone);
    return call;
  }

  private traced(tool: Row, work: Work, action: string, args: Record<string, unknown>, options: CallOptions): Promise<ToolCalled> {
    // In a span with the tool and the action, and how it ended; never the arguments or the result.
    return traces.startActiveSpan("tool.call", { attributes: { "dispand.tool.id": tool.id, "dispand.tool.action": action } }, async (span) => {
      const started = performance.now();
      const called = await this.stillPrivate(tool, work, await this.callTool(tool, work, action, args, options));
      const result = !called.ok ? "error" : called.result.isError ? "tool-error" : "ok";
      span.setAttribute("dispand.result", result);
      const signIn = called.signIn ? { "dispand.tool.sign_in": called.signIn } : {};
      span.setAttributes(signIn);
      if (called.confirmation) {
        span.setAttribute("dispand.tool.confirmation", called.confirmation);
        counts.counter("dispand.tool.confirmations").add(1, { "dispand.answer.decision": called.confirmation });
      }
      if (!called.ok) recordError(span, "ToolCallFailed");
      span.end();
      counts.counter("dispand.tool.calls").add(1, { "dispand.result": result, ...signIn });
      counts
        .histogram("dispand.tool.duration", { unit: "ms", description: "A call of a tool's action, from the server" })
        .record(performance.now() - started, { "dispand.result": result });
      return called;
    });
  }

  /**
   * What a call with a person's private account gives, unless its work stopped being private to them during it (their
   * conversation was shared): neither the result nor the server's words then, only that the action may have been carried out.
   */
  private async stillPrivate(tool: Row, work: Work, called: ToolCalled): Promise<ToolCalled> {
    if (called.signIn !== "own") return called;
    let error: string;
    try {
      const now = await signInFor(this.db, tool, work);
      if (!("refused" in now) || now.kind !== "refused") {
        // Kept before its result is given: its person is told before they share the conversation.
        if (called.ok && "runId" in work) await recordAccount(this.db, work.runId, serverName(tool));
        return called;
      }
      error = stored("tools.fail.ownSharedDuring", { name: tool.name });
    } catch (failed) {
      logError("tool call failed", failed, { ref: tool.id });
      error = stored("tools.call.failed", { name: tool.name });
    }
    return { ok: false, error, signIn: "own", ...(called.confirmation ? { confirmation: called.confirmation } : {}) };
  }

  /**
   * Settles a recorded call of `runId` (`settleEffect`); a failure to write it is logged: its call's result still goes back. One
   * whose answer was lost gives its id, and whoever settles it for an agent that can't (`askForAgent`); a Tool step asks itself.
   */
  private async settle(
    effect: Effect | undefined,
    runId: string,
    state: "done" | "failed" | "uncertain",
    stepRunId?: string,
  ): Promise<Pick<ToolCalled, "uncertain" | "askedFor">> {
    if (!effect) return {};
    // Tried again: a record left `calling` refuses the same call until this process's calls are recovered at its next start.
    let settled = false;
    let held = false;
    for (let attempt = 0; attempt < 3 && !settled && !held; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      settled = await settleEffect(this.db, effect, state).then(
        () => true,
        (err: unknown) => {
          // Its workspace held: refused until the release, whose recovery takes the call as cut (`cutCallText`, `failInterruptedTools`).
          if (heldRefusal(err)) {
            held = true;
            heldSettles.add(effect.id);
          } else logError("tool effect not settled", err, { ref: effect.id });
          return false;
        },
      );
    }
    if (!settled || state !== "uncertain") return {};
    const asked = stepRunId
      ? null
      : await askForAgent(this.db, effect.id).catch((err: unknown) => void logError("tool effect not asked", err, { ref: effect.id }));
    if (asked) this.asked(asked.workspaceId);
    this.options.changed?.(runId);
    return { uncertain: effect.id, ...(asked ? { askedFor: asked.askedFor } : {}) };
  }

  private async callTool(
    tool: Row,
    work: Work,
    action: string,
    args: Record<string, unknown>,
    { signal, approved = false, mark, callId, stepRunId }: CallOptions,
  ): Promise<ToolCalled> {
    let signIn: ToolCalled["signIn"];
    let effect: Effect | undefined;
    try {
      const current = await this.find(tool.workspaceId, tool.id);
      if (!current) return { ok: false, error: stored("tools.call.gone") };
      // Its account, for the person this work is for, read at each call: a Tool step, a poll, a session's list from before.
      if (!(await usableFor(this.db, current.id, work))) return { ok: false, error: stored("tools.call.closedAccount") };
      // What it gives goes with the run: a restricted account kept as its limit before anything comes back.
      if ("runId" in work) await limitAccount(this.db, work.runId, [current.id]);
      if (current.disabled.includes(action)) return { ok: false, error: stored("tools.call.disabled", { name: tool.name, action }) };
      if (!current.actions.some((a) => a.name === action)) return { ok: false, error: stored("tools.call.noAction", { name: tool.name, action }) };
      const floor = githubFloor(current.catalogId, action, args);
      if (floor) return { ok: false, error: stored(floor, { name: tool.name }) };
      if (tool.kind !== "http") return { ok: false, error: stored("tools.call.onRunner", { name: tool.name }) };
      // What was meant for one server, or one account, is never sent to another, nor to the one the tool just left.
      if (!sameTool(this.secrets, current, tool)) return { ok: false, error: stored("tools.changed") };
      const chosen = await signInFor(this.db, current, work);
      if ("refused" in chosen) return { ok: false, error: chosen.refused, signIn: chosen.kind };
      signIn = chosen.mine ? "own" : "shared";
      // Nor to another sign-in than the one it was listed or approved with.
      if (mark !== undefined && mark !== toolMark(this.secrets, chosen)) return { ok: false, error: stored("tools.changed"), signIn };
      // Its person hasn't allowed the agent, or removed it since the call was listed or approved (an approval that allows it is kept
      // before it comes here): they are asked first, whatever the caller read.
      if (chosen.asks) {
        // A trigger's Job waits for nobody: they are asked apart, once, and it goes on without the tool.
        if (chosen.later && "runId" in work && (await askLater(this.db, chosen, { runId: work.runId, action }))) this.asked(tool.workspaceId);
        return { ok: false, error: stored(chosen.later ? "tools.fail.ownAskedLater" : "tools.fail.ownAsks", { name: tool.name }), signIn };
      }
      const target = await connectionTarget(this.db, this.secrets, chosen);
      // Dispand's own on this tool (`git/actions.ts`): checked as any of its actions above, with a credential that opens, and never sent.
      // Opening a repository changes nothing on the host; publishing does, so it is recorded below as any such call is.
      const served = isServed(current.catalogId, action);
      const token = /^Bearer (\S+)$/.exec(target.headers.authorization ?? "")?.[1];
      // Waiting for a pull request changes nothing on the host either; its turn ends once its wait is made (`Engine.waitFor`).
      if (served && action === WAIT_FOR_PULL_REQUEST)
        return {
          ok: true,
          result: await waitForPullRequest(
            { app: { db: this.db, secrets: this.secrets }, api: (this.options.places ?? GITHUB).api, wait: this.options.wait },
            { checkout: current.actions.some((a) => a.name === CHECKOUT_REPOSITORY) },
            work,
            args,
            signal,
          ),
          signIn,
        };
      if (served && action === CHECKOUT_REPOSITORY)
        return {
          ok: true,
          result: await openRepository(
            this.db,
            {
              toolId: current.id,
              mark: toolMark(this.secrets, chosen),
              isPublic: async (repo) => !!token && (await isPublicRepository((this.options.places ?? GITHUB).api, token, repo, signal)),
              ...(this.options.narrow ? { narrow: this.options.narrow } : {}),
            },
            work,
            args,
          ),
          signIn,
        };
      // GitHub's own server lists no write on a tool set read-only (`X-MCP-Readonly`): Dispand's write follows it.
      if (served && readOnlyGitHub(target.headers))
        return { ok: true, result: { text: "This GitHub tool is set to read only, so it can't publish a branch, merge or approve.", isError: true }, signIn };
      // The tool's list may name an action this person's own account doesn't have: asked once the call failed, and said in place of the server's words.
      const lacks = async () =>
        chosen.mine !== null &&
        !signal.aborted &&
        (await this.connector
          .listActions(target)
          .then((l) => !l.some((a) => a.name === action))
          .catch(() => false));
      const lacking = () => new ToolError("tools.fail.ownLacksAction", { name: tool.name, action });
      // A Job's call that may change something is recorded before it goes out, and settled as its answer says (`tool_effects`).
      // One listed read-only since is still refused while an earlier record of it blocks.
      const readOnly = !!current.actions.find((a) => a.name === action)?.readOnly;
      const started =
        "runId" in work
          ? await startEffect(this.db, this.secrets, {
              readOnly,
              runId: work.runId,
              toolId: tool.id,
              action,
              args,
              connection: this.options.connection,
              ownUserId: chosen.mine?.userId ?? null,
              target: targetMark(this.secrets, chosen, target),
              ...(callId ? { callId } : {}),
              ...(stepRunId ? { stepRunId } : {}),
            })
          : undefined;
      // The same call, whose outcome nobody knows yet or that a person chose not to make again: not sent.
      if (started && "blocked" in started) {
        // An agent with no settle_call has its person asked now, if nobody was (its process stopped before it could).
        const asked =
          started.blocked.state === "uncertain" && !stepRunId
            ? await askForAgent(this.db, started.blocked.id).catch((err: unknown) => void logError("tool effect not asked", err, { ref: started.blocked.id }))
            : null;
        if (asked && !started.blocked.questionId) this.asked(asked.workspaceId);
        return { ok: false, error: refusalText(started.blocked, asked?.askedFor, chosen.mine?.userId ?? null), signIn };
      }
      // Its step waits for its person again (`ToolCalls.waitFor`), who says what came of the call it repeats.
      if (started && "changed" in started)
        return { ok: false, error: stored("tools.fail.targetChanged"), signIn, uncertain: started.changed.id, changed: true };
      effect = started;
      const publish = () =>
        publishBranch(
          { db: this.db, files: this.options.files, places: this.options.places },
          { toolId: current.id, mark: toolMark(this.secrets, chosen), token },
          work,
          args,
          signal,
        );
      const api = (this.options.places ?? GITHUB).api;
      const ours = () =>
        action === QUEUE_MERGE
          ? queueMerge(api, token, work, args, signal)
          : action === APPROVE_PULL_REQUEST
            ? approvePullRequest(api, token, args, signal)
            : publish();
      const result = await (served ? ours() : this.connector.callAction(target, action, args, signal, approved)).catch(async (error: unknown) => {
        if (served || !(await lacks())) throw error;
        throw Object.assign(
          lacking(),
          error instanceof ToolError && error.confirmed ? { confirmed: true as const } : {},
          !(error instanceof ToolError) || error.unanswered ? { unanswered: true as const } : {},
        );
      });
      const uncertain =
        "runId" in work ? await this.settle(effect, work.runId, result.unanswered ? "uncertain" : result.isError ? "failed" : "done", stepRunId) : {};
      effect = undefined;
      // Dispand's own action answers for itself: its error is the agent's to read, whatever the tool's server lists.
      if (result.isError && !served && (await lacks())) throw Object.assign(lacking(), result.confirmed ? { confirmed: true as const } : {}, uncertain);
      return { ok: true, result, signIn, ...(result.confirmed ? { confirmation: "accepted" as const } : {}), ...uncertain };
    } catch (error) {
      // Sent with no answer to go by, or failed in a way nobody can tell (taken as unanswered): it may have acted.
      const lost = !(error instanceof ToolError) || error.unanswered;
      // The one settled before `lacks` threw keeps what it gave (`Object.assign` above).
      const carried = error as Pick<ToolCalled, "uncertain" | "askedFor">;
      const uncertain =
        effect && "runId" in work
          ? await this.settle(effect, work.runId, lost ? "uncertain" : "failed", stepRunId)
          : { ...(carried.uncertain ? { uncertain: carried.uncertain } : {}), ...(carried.askedFor ? { askedFor: carried.askedFor } : {}) };
      // A confirmation Dispand gave is kept even when the call then failed, a second one declined included.
      if (error instanceof ToolError) {
        const confirmation = error.confirmed ? "accepted" : error instanceof ConfirmationDeclined ? "declined" : undefined;
        return { ok: false, error: error.stored, signIn, ...(confirmation ? { confirmation } : {}), ...uncertain };
      }
      if (error instanceof SecretError) return { ok: false, error: stored("tools.call.headers", { name: tool.name }), signIn, ...uncertain };
      logError("tool call failed", error, { ref: tool.id });
      return { ok: false, error: stored("tools.call.failed", { name: tool.name }), signIn, ...uncertain };
    }
  }
}

/** Counts a call its action's limits decided (`agents/limits.ts`). */
export const countLimit = (outcome: "allowed" | "refused" | "asked") => counts.counter("dispand.tool.limits").add(1, { "dispand.tool.limit": outcome });

/** Runs Tool steps. The engine hands it each ready step of `run` with its wired values (`toolValues`). */
export interface ToolExecutor {
  run(
    run: { id: string; workspaceId: string },
    step: ToolStep,
    values: Map<string, ArgValue>,
    signal: AbortSignal,
    stepRunId?: string,
  ): Promise<{ ok: true; outputs: Record<string, string> } | { ok: false; error: string; uncertain?: string; changed?: true }>;
}

/** Where no connector is configured: every Tool step fails, nothing is called. */
export const noToolSteps: ToolExecutor = {
  run: async () => ({ ok: false, error: stored("tools.call.noConnector") }),
};

/**
 * Tool steps over `tools`: the step's tool and action as they are now, the values coerced to the
 * action's parameter types (nothing is called when one doesn't fit), then one call. An `isError`
 * result fails the step with its first characters; any other gives `toolOutputs`.
 */
export function connectorToolExecutor(tools: InstalledTools): ToolExecutor {
  return {
    async run(run, step, values, signal, stepRunId) {
      const tool = await tools.find(run.workspaceId, step.toolId);
      if (!tool) return { ok: false, error: stored("tools.call.stepGone") };
      if (tool.disabled.includes(step.action)) return { ok: false, error: stored("tools.call.disabled", { name: tool.name, action: step.action }) };
      const action = tool.actions.find((a) => a.name === step.action);
      if (!action) return { ok: false, error: stored("tools.call.noAction", { name: tool.name, action: step.action }) };
      const coerced = coerceArguments(action, values);
      if ("error" in coerced) return { ok: false, error: coerced.error };
      const called = await tools.call(tool, { runId: run.id, agentId: null }, action.name, coerced.args, { signal, ...(stepRunId ? { stepRunId } : {}) });
      // Its answer lost: the step waits for a person to say what came of it (`ToolCalls`).
      const uncertain = called.uncertain ? { uncertain: called.uncertain, ...(called.changed ? { changed: called.changed } : {}) } : {};
      if (!called.ok) return { ok: false, error: called.error, ...uncertain };
      if (called.result.isError || called.uncertain) return { ok: false, error: toolErrorText(called.result.text), ...uncertain };
      return { ok: true, outputs: toolOutputs(called.result) };
    },
  };
}
