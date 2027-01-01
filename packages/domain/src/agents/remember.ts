import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentTools, cloudSessions, questions, runs, stepRuns, tools, type AnsweredBy } from "../db/schema.ts";
import { refuseChange } from "../data/managers-only.ts";
import { type QuestionRow, runBound } from "../engine/views.ts";
import { ASK, mcpActionName, parseRule, type QuestionPayload, REQUEST_APPROVAL } from "@dispand/runner-protocol";
import { TURN_LIMIT } from "../cloud/builtins.ts";
import { exposedName } from "../platform/exposed.ts";
import { judgeCall, runnerServerName, runnerServers, sessionTooling } from "../engine/tooling.ts";
import { type Message, say } from "../messages/index.ts";
import type { SecretBox } from "../secrets.ts";
import { meter, tracer } from "../telemetry/index.ts";
import { ofToolKey } from "../tools/cloud.ts";
import { signInMark, UNOPENED } from "../tools/oauth-store.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { serverName, toolMark } from "../tools/store.ts";
import { recordAgentUpdated } from "./audit.ts";
import { stemChange } from "./builtin.ts";
import type { LimitAsked, LimitRule } from "./limits.ts";
import { packagesRequiring, rememberAllowedAction, setPermission, strictTargets, toolPermissionTarget } from "./tool-ask.ts";

type ToolRow = typeof tools.$inferSelect;

/** A server-resolved tool action, bound to the target for which permission was requested. */
/** `strictTarget`: under strict permissions, the tool's strict target for the configuration that asked; a future-run answer holds only while it is still current. */
/** `signIn`: the private account the call would use, a person's sign-in: the answer covers no other, not even their next one. */
export type ToolSubject = { kind: "tool"; agentId: string; toolId: string; action: string; target: string; strictTarget?: string; signIn?: string };
export type CliSubject = { kind: "cli"; agentId: string; cli: "claude-code" | "codex"; rule: string };
export type Subject = ToolSubject | CliSubject;
export type RememberScope = "run" | "always";
/** `mark`: the tool as it was when the question was asked (`toolMark`), what a one-time approval of its call holds for (`takeApproval`) and what an answer may be remembered for. */
export type RememberOffer = { scopes: RememberScope[]; subject: Subject; decisions?: Decision[]; mark?: string };
export type RememberedPermissions = { allow: Subject[]; deny: Subject[] };
type Decision = "allow" | "deny";
/** The most rules of one CLI and one decision that are remembered, for an agent or for a run. */
export const MAX_REMEMBERED = 200;

const same = (a: Subject, b: Subject) =>
  a.agentId === b.agentId &&
  (a.kind === "tool" && b.kind === "tool"
    ? a.toolId === b.toolId && a.action === b.action && a.target === b.target && a.signIn === b.signIn
    : a.kind === "cli" && b.kind === "cli" && a.cli === b.cli && a.rule === b.rule);

/** A remembered decision never follows a tool to a different target or permission revision. */
export function rememberedDecision(state: RememberedPermissions, subject: Subject): Decision | null {
  if (state.deny.some((s) => same(s, subject))) return "deny";
  return state.allow.some((s) => same(s, subject)) ? "allow" : null;
}

/**
 * Under strict permissions, what a future-run answer about the tool is for (`strictTargets`). Undefined without strict
 * permissions; null when it can't be checked.
 */
async function reviewedTarget(
  db: Db | Tx,
  workspaceId: string,
  agentId: string,
  tool: typeof tools.$inferSelect,
  revision?: number,
): Promise<string | null | undefined> {
  return (await strictTargets(db, workspaceId, agentId, [tool], revision))?.(tool);
}

const traces = tracer("permissions");
const remembered = meter("permissions").counter("dispand.permissions.remembered", { description: "Remembered permission decisions, by scope and result" });

type Input = { questionId: string; decision: Decision; scope: RememberScope; by: AnsweredBy; secrets?: SecretBox };

/**
 * Store only the permission the server offered, while its question is still pending. The
 * question-answer transaction calls this before saving its answer; no request supplies a
 * subject, tool id or target. This storage layer is wired to answer delivery separately.
 */
export async function remember(db: Db | Tx, input: Input): Promise<boolean> {
  return traces.startActiveSpan("permission.remember", async (span) => {
    let result = "error";
    try {
      const written = await write(db, input);
      result = written ? "ok" : "refused";
      return written;
    } finally {
      const attributes = { "dispand.permission.scope": input.scope, "dispand.answer.decision": input.decision, "dispand.result": result };
      span.setAttributes(attributes);
      span.end();
      remembered.add(1, attributes);
    }
  });
}

/** Whether the run's person may change its agent's settings for good: any agent, but Stem only with Change workspace settings. */
const mayChangeFor = async (db: Db | Tx, run: { agentId: string | null; workspaceId: string; ownerId: string | null }) =>
  !run.agentId || !run.ownerId || !(await stemChange(db, run.workspaceId, run.ownerId, run.agentId));

/** Who an agent's change by an answer is by: the run's person, who alone may have it remembered. */
const byItsPerson = (run: typeof runs.$inferSelect) => ({
  workspaceId: run.workspaceId,
  ownerId: run.ownerId,
  actor: { type: "user" as const, userId: run.ownerId! },
});

/**
 * Whether changing the agent is refused this person, their role read in `tx`: it names a table they may not open (`refuseChange`), or it is
 * Stem and they don't hold Change workspace settings (`stemChange`), read at the answer as at the offer.
 */
export async function mayNotChange(tx: Tx, workspaceId: string, userId: string, agentId: string): Promise<boolean> {
  if (await stemChange(tx, workspaceId, userId, agentId)) return true;
  try {
    await refuseChange(tx, { actorId: userId, access: { workspaceId } }, { agentIds: [agentId] });
    return false;
  } catch (err) {
    if (err instanceof ORPCError && err.code === "FORBIDDEN") return true;
    throw err;
  }
}

async function write(db: Db | Tx, input: Input): Promise<boolean> {
  if (input.by.type !== "user") return false;
  const ownerId = input.by.userId;
  return db.transaction(async (tx) => {
    // A CLI rule is written on its agent: the agent is locked before the run, the order an agent's delete takes them in (`deleteAgents`).
    const [offered] = await tx
      .select({ remember: questions.remember })
      .from(questions)
      .where(and(eq(questions.id, input.questionId), eq(questions.ownerId, ownerId)));
    if (offered?.remember?.subject.kind === "cli")
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, offered.remember.subject.agentId)).for("update");
    const [found] = await tx
      .select({ question: questions, run: runs })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(eq(questions.id, input.questionId), eq(questions.ownerId, ownerId), eq(runs.ownerId, ownerId)))
      .for("update");
    if (!found) return false;
    const { question: q, run } = found;
    if (
      q.status !== "pending" ||
      !["running", "waiting"].includes(run.status) ||
      !q.remember?.scopes.includes(input.scope) ||
      q.kind !== "approval" ||
      q.payload.kind !== "permission" ||
      !q.sessionId ||
      q.proposalId ||
      q.rootId ||
      q.consultRunId ||
      [REQUEST_APPROVAL, "checkpoint", ASK, TURN_LIMIT].includes(q.payload.toolName)
    )
      return false;
    const subject = q.remember.subject;
    if (subject.kind === "cli") return writeNative(tx, runBound(q), run, subject, input);
    const [tool] = await tx
      .select()
      .from(tools)
      .where(and(eq(tools.id, subject.toolId), eq(tools.workspaceId, run.workspaceId)))
      .for("share");
    if (!tool || toolPermissionTarget(tool) !== subject.target) return false;
    // Nor is it what the person was asked about once its key or account is another: they are asked about that one first.
    // A question that holds no mark of the tool (asked before marks were kept) can't tell, so its answer isn't remembered.
    const chosen = await signInFor(tx, tool, { runId: run.id, agentId: subject.agentId });
    if ("refused" in chosen || !q.remember.mark || !input.secrets || toolMark(input.secrets, chosen) !== q.remember.mark) return false;
    // Nor what its person answers before the agent's first use of their account, which is asked and kept apart (`keepApproved`).
    if (chosen.asks) return false;
    // Where a replaced key is still in use, the account may be another and look the same.
    const { mine } = chosen;
    if (signInMark(input.secrets, tool.id, mine ? mine.oauthSealed : tool.oauthSealed, mine?.userId) === UNOPENED) return false;
    const tooling = await sessionTooling(tx, q.sessionId);
    if (subject.agentId !== tooling.agentId) return false;
    const current = [...tooling.runnerTools, ...tooling.httpTools].find((t) => t.id === subject.toolId);
    if (!current?.actions.some((a) => a.name === subject.action)) return false;
    // An allow the asking runner session takes as it gets the answer: what it last had (`narrowed`) gets it too.
    const runner = tooling.runnerTools.find((t) => t.id === subject.toolId);
    const kept = async () => {
      if (input.decision === "allow" && runner) await allowNarrowed(tx, q.sessionId!, runnerServerName(runner), subject.action);
      return true;
    };
    if (input.scope === "always") {
      if (run.source !== "agent" || !run.agentId) return false;
      if (await mayNotChange(tx, run.workspaceId, ownerId, run.agentId)) return false;
      // Under strict permissions, only for what was asked about: not an older configuration's Job, nor a tool listed anew meanwhile.
      const reviewed = await reviewedTarget(tx, run.workspaceId, run.agentId, tool);
      if (reviewed !== undefined && (!subject.strictTarget || reviewed !== subject.strictTarget)) return false;
      const to = { agentId: run.agentId, toolId: subject.toolId, action: subject.action };
      const saved =
        input.decision === "allow"
          ? await rememberAllowedAction(tx, run.workspaceId, to)
          : await setPermission(tx, run.workspaceId, { ...to, permission: "off" });
      if (!saved) return false;
      await recordAgentUpdated(tx, byItsPerson(run), run.agentId, saved.changed ? { permissions: "changed", toolId: subject.toolId } : {});
      return kept();
    }
    const state = {
      allow: run.remembered.allow.filter((s) => !same(s, subject)),
      deny: run.remembered.deny.filter((s) => !same(s, subject)),
    };
    state[input.decision].push(subject);
    await tx.update(runs).set({ remembered: state }).where(eq(runs.id, run.id));
    return kept();
  });
}

/**
 * A remembered allow of the session's: the runner lets the action run unasked in that session from then on, so its
 * stored permissions do too, or the next update, narrowed against them, would take it back. Only on a server they
 * still have and for an action they don't deny; the step locked, as every write of them.
 */
async function allowNarrowed(tx: Tx, sessionId: string, server: string, action: string) {
  const [step] = await tx.select({ id: stepRuns.id, narrowed: stepRuns.narrowed }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId)).for("update");
  const had = step?.narrowed?.find((s) => s.name === server);
  if (!had || had.denied?.includes(action) || had.unasked.includes(action)) return;
  const narrowed = step!.narrowed!.map((s) => (s === had ? { ...s, unasked: [...s.unasked, action] } : s));
  await tx.update(stepRuns).set({ narrowed }).where(eq(stepRuns.id, step!.id));
}

/** Resolve an offer from the active session's identities, never the runner's display label. */
export async function offerForQuestion(
  db: Db | Tx,
  input: { sessionId: string; questionId: string; payload: QuestionPayload; harness?: string; secrets?: SecretBox },
): Promise<{
  remember: RememberOffer;
  about: { tool: string; action: string; description: string; toolId: string; limit?: LimitAsked; note?: Message } | null;
  /** A limit on the action refuses this call: nobody is asked. */
  refused?: { index: number; rule: LimitRule; tool: ToolRow; action: string };
  /** Its "run when" lets this call of an asking action run: nobody is asked, and the tools endpoint judges the call again. */
  allowed?: true;
} | null> {
  if (input.payload.kind !== "permission" || [REQUEST_APPROVAL, "checkpoint", ASK, TURN_LIMIT].includes(input.payload.toolName)) return null;
  const [run] = await db
    .select({
      id: runs.id,
      source: runs.source,
      agentId: runs.agentId,
      status: runs.status,
      snapshot: runs.snapshot,
      workspaceId: runs.workspaceId,
      ownerId: runs.ownerId,
      steeredAt: runs.steeredAt,
      runnerId: stepRuns.runnerId,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.sessionId, input.sessionId));
  if (!run || !["running", "waiting"].includes(run.status)) return null;
  // A steered Job asks every time: nothing is remembered for it, for this Job or for good (`engine/steering.ts`). Its
  // offer keeps its subject, with no scope: what a one-time answer is checked against still binds the tool's destination.
  const steered = !!run.steeredAt;
  // "Always" changes the agent for good: Stem's, only for who holds Change workspace settings (`stemChange`).
  const always = await mayChangeFor(db, run);
  if (input.payload.remembers) {
    const subject = await nativeSubject(db, input.sessionId, input.payload);
    return subject
      ? {
          remember: {
            scopes: steered ? [] : always ? ["run", "always"] : ["run"],
            subject,
            ...(subject.cli === "codex" ? { decisions: ["allow" as const] } : {}),
          },
          about: null,
        }
      : null;
  }
  const tooling = await sessionTooling(db, input.sessionId);
  if (!tooling.agentId) return null;
  const [cloud] = await db.select({ pending: cloudSessions.pending }).from(cloudSessions).where(eq(cloudSessions.id, input.sessionId));
  const asked = cloud?.pending?.questionId === input.questionId && cloud.pending.key ? ofToolKey(cloud.pending.key) : undefined;
  const named = input.payload.toolName;
  const candidates = [
    ...tooling.httpTools.flatMap((tool) =>
      tool.actions
        .filter((a) => (asked?.toolId === tool.id && asked.action === a.name) || named === `mcp__job_tools__${exposedName(tool, a.name)}`)
        .map((action) => ({ tool, action })),
    ),
    // Only the servers its session was given (`runnerServers`): its own runner's copies, within the session's cap.
    ...(run.runnerId ? runnerServers(tooling, run.runnerId) : []).flatMap((tool) =>
      tool.actions.filter((a) => named === `mcp__${tool.server}__${mcpActionName(a.name, input.harness)}`).map((action) => ({ tool, action })),
    ),
  ];
  if (candidates.length !== 1) return null;
  const { tool, action } = candidates[0]!;
  const [row] = await db
    .select()
    .from(tools)
    .where(and(eq(tools.id, tool.id), eq(tools.workspaceId, run.workspaceId)));
  if (!row) return null;
  // Future runs are remembered for a tool the agent chose, or one its own skill packages give it.
  const [chosen] = await db
    .select({ id: agentTools.toolId })
    .from(agentTools)
    .where(and(eq(agentTools.agentId, tooling.agentId), eq(agentTools.toolId, tool.id)));
  const [withSkill] = chosen ? [] : await packagesRequiring(db, run.workspaceId, tooling.agentId, tool.id);
  const strictTarget = await reviewedTarget(db, run.workspaceId, tooling.agentId, row, run.snapshot?.revision);
  // On the arguments it asks with, which are the ones it would send. A runner prompts for each call of an asking action:
  // one "run when" lets run is answered at once.
  const limited = tooling.httpTools.find((t) => t.id === tool.id);
  const verdict = limited && judgeCall(limited, action.name, input.payload.input);
  const limit = verdict?.do === "ask" ? verdict.because : undefined;
  const signIn = await signInFor(db, row, { runId: run.id, agentId: tooling.agentId });
  const mine = "refused" in signIn ? null : signIn.mine;
  const asks = !("refused" in signIn) && signIn.asks;
  // An answer about a person's private account is kept for this run at most: "always" is the agent's, whoever it works for next.
  return {
    remember: {
      scopes:
        steered || asks || "refused" in signIn
          ? []
          : always && !mine && run.source === "agent" && run.agentId === tooling.agentId && (chosen || withSkill)
            ? ["run", "always"]
            : ["run"],
      subject: {
        kind: "tool",
        agentId: tooling.agentId,
        toolId: tool.id,
        action: action.name,
        target: toolPermissionTarget(row),
        ...(strictTarget ? { strictTarget } : {}),
        ...(mine ? { signIn: mine.id } : {}),
      },
      // A cloud session's question is about the tool as its call was prepared.
      ...(input.secrets ? { mark: asked?.mark ?? toolMark(input.secrets, signIn) } : {}),
    },
    about: {
      tool: serverName(row),
      toolId: row.id,
      action: action.name,
      description: action.description,
      ...(limit ? { limit } : {}),
      ...(asks ? { note: say("questions.ownAccount", { name: serverName(row) }) } : {}),
    },
    ...(verdict?.do === "refuse" ? { refused: { index: verdict.index, rule: verdict.rule, tool: row, action: action.name } } : {}),
    ...(!cloud && verdict?.do === "run" && verdict.limited ? { allowed: true as const } : {}),
  };
}

/** Whether an undelivered positive answer still authorizes caching its permission. */
export async function toolAnswerPermission(db: Db, q: QuestionRow): Promise<"deny" | "once" | "remember"> {
  if (!q.remember || !q.sessionId) return "deny";
  const { subject } = q.remember;
  if (subject.kind === "cli") return nativeAnswerPermission(db, q, subject);
  const [run] = await db.select({ status: runs.status, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, q.runId));
  if (!run || !["running", "waiting"].includes(run.status)) return "deny";
  const [tool] = await db
    .select()
    .from(tools)
    .where(and(eq(tools.id, subject.toolId), eq(tools.workspaceId, run.workspaceId)));
  if (!tool || toolPermissionTarget(tool) !== subject.target) return "deny";
  const tooling = await sessionTooling(db, q.sessionId);
  const current = [...tooling.httpTools, ...tooling.runnerTools].find((t) => t.id === subject.toolId && t.actions.some((a) => a.name === subject.action));
  if (tooling.agentId !== subject.agentId || !current) return "deny";
  return current.unasked.includes(subject.action) ? "remember" : "once";
}

/** A native candidate is authority only when bound to a live Job and its stored CLI snapshot. */
async function nativeSubject(db: Db | Tx, sessionId: string, payload: QuestionPayload): Promise<CliSubject | null> {
  if (payload.kind !== "permission" || !payload.remembers) return null;
  const [found] = await db
    .select({ run: runs, harness: stepRuns.harness })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.sessionId, sessionId));
  if (!found || found.run.source !== "agent" || !found.run.agentId || !found.run.tokenSealed || !["running", "waiting"].includes(found.run.status)) return null;
  const cli = found.harness?.kind;
  if (cli !== "claude-code" && cli !== "codex") return null;
  const rule = parseRule(cli, payload.remembers);
  const tool = rule?.kind === "tool" ? rule.tool : rule?.kind === "domain" ? "WebFetch" : cli === "codex" ? "Shell" : "Bash";
  if (!rule || payload.toolName !== tool) return null;
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, found.run.agentId), eq(agents.workspaceId, found.run.workspaceId)));
  return agent ? { kind: "cli", agentId: agent.id, cli, rule: payload.remembers } : null;
}

async function writeNative(tx: Tx, q: QuestionRow, run: typeof runs.$inferSelect, subject: CliSubject, input: Input): Promise<boolean> {
  if (!q.sessionId || (subject.cli === "codex" && input.decision === "deny")) return false;
  const current = await nativeSubject(tx, q.sessionId, q.payload);
  if (!current || !same(current, subject)) return false;
  // Serialize list/removal and future-run writes together, so a pending answer cannot lose an edit.
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, subject.agentId), eq(agents.workspaceId, run.workspaceId)))
    .for("update");
  if (!agent) return false;
  if (input.scope === "always") {
    if (input.by.type !== "user" || (await mayNotChange(tx, run.workspaceId, input.by.userId, agent.id))) return false;
    const rules = agent.cliRules.filter((r) => r.cli !== subject.cli || r.rule !== subject.rule);
    rules.push({ cli: subject.cli, rule: subject.rule, decision: input.decision });
    if (rules.filter((r) => r.cli === subject.cli && r.decision === input.decision).length > MAX_REMEMBERED) return false;
    await tx.update(agents).set({ cliRules: rules }).where(eq(agents.id, agent.id));
    const had = agent.cliRules.some((r) => r.cli === subject.cli && r.rule === subject.rule && r.decision === input.decision);
    await recordAgentUpdated(tx, byItsPerson(run), agent.id, had ? {} : { permissions: "changed", harnessKind: subject.cli });
  } else {
    const state = { allow: run.remembered.allow.filter((s) => !same(s, subject)), deny: run.remembered.deny.filter((s) => !same(s, subject)) };
    state[input.decision].push(subject);
    if (state[input.decision].filter((s) => s.kind === "cli" && s.cli === subject.cli && s.agentId === subject.agentId).length > MAX_REMEMBERED) return false;
    await tx.update(runs).set({ remembered: state }).where(eq(runs.id, run.id));
  }
  return true;
}

async function nativeAnswerPermission(db: Db, q: QuestionRow, subject: CliSubject): Promise<"deny" | "once" | "remember"> {
  if (!q.sessionId) return "deny";
  const current = await nativeSubject(db, q.sessionId, q.payload);
  if (!current || !same(current, subject)) return "deny";
  const [run] = await db.select({ remembered: runs.remembered, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, q.runId));
  if (!run) return "deny";
  const [agent] = await db
    .select({ rules: agents.cliRules })
    .from(agents)
    .where(and(eq(agents.id, subject.agentId), eq(agents.workspaceId, run.workspaceId)));
  const saved = agent?.rules.find((r) => r.cli === subject.cli && r.rule === subject.rule)?.decision;
  const remembered = rememberedDecision(run.remembered, subject);
  if (saved === "deny" || remembered === "deny") return "deny";
  return saved === "allow" || remembered === "allow" ? "remember" : "once";
}
