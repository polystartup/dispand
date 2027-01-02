import { everyone, ownersAlone } from "../access/kinds.ts";
import { cliTooOld, SessionStart, TEXT } from "@dispand/runner-protocol";
import { and, eq, inArray, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, type Placement, type runners, type WorkflowAccess } from "../db/schema.ts";
import { personalOnly, PROVIDER } from "../runners/grants.ts";
import { type Message, type MessageKey, say, stored } from "../messages/index.ts";
import { markedTables } from "../data/table-access.ts";
import { loadTableSchemas } from "../data/tables.ts";
import { loadToolSchemas } from "../tools/executor.ts";
import { tableIdsOf, validateDataSteps } from "../workflows/data-steps.ts";
import { validateAgents, validateWorkflow, type WorkflowIssue } from "../workflows/derive.ts";
import { agentIdsOf, stepTable, type WorkflowDef } from "../workflows/model.ts";
import { toolIdsOf, validateToolSteps } from "../workflows/tool-steps.ts";
import type { CliHarness, StartParams } from "./harness.ts";

type RunnerRow = typeof runners.$inferSelect;

/** Why the runner would refuse this start (the protocol's `SessionStart`), in the owner's words; null if it wouldn't. */
export function startProblem(harness: CliHarness, { runKey, jobMemory: _memory, ...start }: StartParams): string | null {
  const parsed = SessionStart.safeParse({
    ...start,
    harness: harness.kind,
    cwd: { mode: "per-run", runKey },
    permissionMode: harness.permissionMode,
    ...(harness.model ? { model: harness.model } : {}),
    ...(harness.effort ? { effort: harness.effort } : {}),
    skills: [],
    mcpServers: [],
  });
  if (parsed.success) return null;
  const field = String(parsed.error.issues[0]?.path[0] ?? "start");
  if (field === "prompt" && start.prompt.length > TEXT) {
    return stored("engine.fail.promptTooLong", { length: start.prompt.length, max: TEXT });
  }
  const known: Partial<Record<string, MessageKey>> = {
    prompt: "engine.fail.startOutside.prompt",
    systemPrompt: "engine.fail.startOutside.systemPrompt",
    expectedOutputs: "engine.fail.startOutside.expectedOutputs",
    model: "engine.fail.startOutside.model",
  };
  return stored(known[field] ?? "engine.fail.startOutside.other");
}

/**
 * Why the runner can't run this CLI on the workspace's credential, as it last reported it
 * (`hello.clis`); null when it can or hasn't reported yet. The runner checks Codex's sign-in once,
 * when it starts. A container runner (`clis.sandboxed`) signs its workers in to no CLI: they run on
 * its model key for the CLI's provider, which `dispand-runner model-key` sets there.
 */
export function cliProblem(kind: string, runner: Pick<RunnerRow, "name" | "clis" | "lastSeenAt">): string | null {
  if (runner.lastSeenAt === null) return null;
  const { codex, modelKeys, sandboxed } = runner.clis;
  if (kind === "codex" && !codex) return stored("engine.fail.codexMissing", { runner: runner.name });
  const min = cliTooOld(kind, runner.clis);
  if (min) return stored("engine.fail.cliTooOld", { runner: runner.name, cli: kind === "codex" ? "Codex" : "Claude Code", min });
  const provider = kind in PROVIDER ? PROVIDER[kind as keyof typeof PROVIDER] : null;
  const keyed = provider !== null && !!modelKeys?.includes(provider);
  if (sandboxed) return provider && !keyed ? stored("engine.fail.modelKeyMissing", { runner: runner.name, provider }) : null;
  // A runner whose workers use its own OpenAI key needs no Codex login.
  if (kind === "codex" && codex && !codex.signedIn && !keyed) return stored("engine.fail.codexSignIn", { runner: runner.name });
  return null;
}

/**
 * Why the runner can't run this CLI on the credential the action is placed on; null if it can. A
 * personal placement runs on its subscriber's subscription (checked at each use, `runners/grants.ts`);
 * any other needs the workspace's, which a CLI signed in only as someone's enrolled subscription
 * and without a workspace model key doesn't offer.
 */
export async function credentialProblem(
  db: Db | Tx,
  kind: string,
  runner: Pick<RunnerRow, "id" | "name" | "clis" | "lastSeenAt">,
  placement: Placement,
): Promise<string | null> {
  if (placement.kind === "personal") return null;
  if (await personalOnly(db, runner, kind)) return stored("engine.fail.personalOnly", { runner: runner.name });
  return cliProblem(kind, runner);
}

/** Whom a workflow is private to, whose own private agents its steps may run: its owner, while it is Private. */
export const privateTo = (workflow: { access: WorkflowAccess; ownerId: string | null }): string | null => (ownersAlone(workflow) ? workflow.ownerId : null);

/**
 * What keeps `def` from running: its own issues, its agents', data steps' and Tool steps' against the workspace's agents,
 * tables and tools. `owner`: whom the workflow is private to (`privateTo`), whose private agents it may run.
 */
export async function runIssues(db: Db | Tx, workspaceId: string, def: WorkflowDef, owner: string | null = null): Promise<WorkflowIssue[]> {
  return [
    ...validateWorkflow(def),
    ...validateAgents(def, await presentAgents(db, workspaceId, agentIdsOf(def), owner)),
    ...validateDataSteps(def, await loadTableSchemas(db, workspaceId, tableIdsOf(def))),
    ...validateToolSteps(def, await loadToolSchemas(db, workspaceId, toolIdsOf(def))),
  ];
}

/**
 * The first of `runIssues`, or of those `among` keeps, in words any member may read: a step on a table only managers open
 * says no more than that. For what is kept, or told to whoever asks; `runs.start` tells a manager which field it is.
 */
export async function runRefusal(
  db: Db | Tx,
  workspaceId: string,
  def: WorkflowDef,
  owner: string | null = null,
  among: (issue: WorkflowIssue) => boolean = () => true,
): Promise<Message | undefined> {
  const issue = (await runIssues(db, workspaceId, def, owner)).find(among);
  const step = def.steps.find((s) => s.id === issue?.nodeId);
  const table = stepTable(step);
  const closed = !!table && (await markedTables(db, workspaceId, [table])).length > 0;
  return closed ? say("data.table.managersOnlyUse") : issue?.message;
}

/**
 * Those of these agents that are the workspace's still: a Workspace workflow's runs are everyone's, so a private agent is in
 * none; a Private workflow's are its owner's (`owner`), who may run their own.
 */
async function presentAgents(db: Db | Tx, workspaceId: string, ids: string[], owner: string | null): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const open = owner ? or(everyone("agent"), eq(agents.ownerId, owner)) : everyone("agent");
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, ids), open));
  return new Set(rows.map((r) => r.id));
}

/**
 * The agents of `def` a run of it would be refused because they are private now (`presentAgents`, as `runIssues` checks them), with
 * their owners: still in the workspace, unlike a deleted one.
 */
export async function closedAgents(db: Db | Tx, workspaceId: string, def: WorkflowDef, owner: string | null) {
  const ids = agentIdsOf(def);
  const present = await presentAgents(db, workspaceId, ids, owner);
  const missing = ids.filter((id) => !present.has(id));
  if (missing.length === 0) return [];
  return db
    .select({ id: agents.id, ownerId: agents.ownerId })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, missing)));
}

/** Whether each of these agents (each id once) is the workspace's still, or the own of whom the workflow is private to. */
export const hasAgents = async (db: Db | Tx, workspaceId: string, ids: string[], owner: string | null = null): Promise<boolean> =>
  (await presentAgents(db, workspaceId, ids, owner)).size === ids.length;
