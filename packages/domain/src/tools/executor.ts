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
};
import { enabledActions } from "./catalog.ts";
import { askLater } from "./ask-later.ts";
import { type NoSignIn, signInFor, type Work } from "./sign-in-for.ts";
import { connectionTarget, sameTool, serverName, toolMark } from "./store.ts";
import { recordAccount } from "../workspace/private-reads.ts";
import { type Effect, settleEffect, startEffect } from "./effects.ts";

type Row = typeof toolsTable.$inferSelect;

/**
 * How a call goes. `signal` cancels it. `approved`: a person approved this exact call just before it (`ToolConnector.callAction`).
 * `mark`: the `toolMark` it was listed or approved under; it is made only if that still holds.
 */
type CallOptions = { signal: AbortSignal; approved?: boolean; mark?: string };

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
    /** The process its Jobs' calls are recorded under (`startEffect`): `CloudRunner.connection`. */
    private readonly connection: string | null = null,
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
    return whileOpen(this.db, tool.id, () => this.traced(tool, work, action, args, options));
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

  /** Settles a recorded call (`settleEffect`); a failure to write it is logged: its call's result still goes back. */
  private async settle(effect: Effect | undefined, state: "done" | "failed" | "uncertain") {
    if (effect) await settleEffect(this.db, effect, state).catch((err: unknown) => logError("tool effect not settled", err, { ref: effect.id }));
  }

  private async callTool(
    tool: Row,
    work: Work,
    action: string,
    args: Record<string, unknown>,
    { signal, approved = false, mark }: CallOptions,
  ): Promise<ToolCalled> {
    let signIn: ToolCalled["signIn"];
    let effect: Effect | undefined;
    try {
      const current = await this.find(tool.workspaceId, tool.id);
      if (!current) return { ok: false, error: stored("tools.call.gone") };
      if (current.disabled.includes(action)) return { ok: false, error: stored("tools.call.disabled", { name: tool.name, action }) };
      if (!current.actions.some((a) => a.name === action)) return { ok: false, error: stored("tools.call.noAction", { name: tool.name, action }) };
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
      const target = connectionTarget(this.db, this.secrets, chosen);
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
      const changes = "runId" in work && !current.actions.find((a) => a.name === action)?.readOnly;
      effect = changes
        ? await startEffect(this.db, this.secrets, {
            runId: work.runId,
            toolId: tool.id,
            action,
            args,
            connection: this.connection,
            ownUserId: chosen.mine?.userId ?? null,
          })
        : undefined;
      const result = await this.connector.callAction(target, action, args, signal, approved).catch(async (error: unknown) => {
        if (!(await lacks())) throw error;
        throw Object.assign(
          lacking(),
          error instanceof ToolError && error.confirmed ? { confirmed: true as const } : {},
          !(error instanceof ToolError) || error.unanswered ? { unanswered: true as const } : {},
        );
      });
      await this.settle(effect, result.unanswered ? "uncertain" : result.isError ? "failed" : "done");
      effect = undefined;
      if (result.isError && (await lacks())) throw Object.assign(lacking(), result.confirmed ? { confirmed: true as const } : {});
      return { ok: true, result, signIn, ...(result.confirmed ? { confirmation: "accepted" as const } : {}) };
    } catch (error) {
      // Sent with no answer to go by, or failed in a way nobody can tell (taken as unanswered): it may have acted.
      await this.settle(effect, !(error instanceof ToolError) || error.unanswered ? "uncertain" : "failed");
      // A confirmation Dispand gave is kept even when the call then failed, a second one declined included.
      if (error instanceof ToolError) {
        const confirmation = error.confirmed ? "accepted" : error instanceof ConfirmationDeclined ? "declined" : undefined;
        return { ok: false, error: error.stored, signIn, ...(confirmation ? { confirmation } : {}) };
      }
      if (error instanceof SecretError) return { ok: false, error: stored("tools.call.headers", { name: tool.name }), signIn };
      logError("tool call failed", error, { ref: tool.id });
      return { ok: false, error: stored("tools.call.failed", { name: tool.name }), signIn };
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
  ): Promise<{ ok: true; outputs: Record<string, string> } | { ok: false; error: string }>;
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
    async run(run, step, values, signal) {
      const tool = await tools.find(run.workspaceId, step.toolId);
      if (!tool) return { ok: false, error: stored("tools.call.stepGone") };
      if (tool.disabled.includes(step.action)) return { ok: false, error: stored("tools.call.disabled", { name: tool.name, action: step.action }) };
      const action = tool.actions.find((a) => a.name === step.action);
      if (!action) return { ok: false, error: stored("tools.call.noAction", { name: tool.name, action: step.action }) };
      const coerced = coerceArguments(action, values);
      if ("error" in coerced) return { ok: false, error: coerced.error };
      const called = await tools.call(tool, { runId: run.id, agentId: null }, action.name, coerced.args, { signal });
      if (!called.ok) return { ok: false, error: called.error };
      if (called.result.isError) return { ok: false, error: toolErrorText(called.result.text) };
      return { ok: true, outputs: toolOutputs(called.result) };
    },
  };
}
