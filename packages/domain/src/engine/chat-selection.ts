import { and, eq } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Tx } from "../db/client.ts";
import { harnesses, type AgentSnapshot } from "../db/schema.ts";
import type { ChatSelection } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import { boundTools, missingOn } from "../models/resolve.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { EngineError } from "./errors.ts";

/**
 * A conversation can use a workspace harness that supports the agent's runner-bound tools. Its skills and plugins go
 * with its sessions to any runner (`skills/runner-access.ts`): nothing to check here.
 */
export async function checkChatSelection(tx: Tx, workspaceId: string, def: WorkflowDef, choice: ChatSelection, snapshot: AgentSnapshot | null = null) {
  const field = def.trigger.field;
  if (field.type !== "chat") throw new EngineError("INVALID", message("engine.selectionChatOnly"));
  const [h] = await tx
    .select({ kind: harnesses.kind, runnerId: harnesses.runnerId })
    .from(harnesses)
    .where(and(eq(harnesses.workspaceId, workspaceId), eq(harnesses.id, choice.harnessId)))
    .for("share");
  if (!h) throw new EngineError("NOT_FOUND", message("agent.harnessNotFound"));
  if (choice.effort && h.kind === "openai-compatible") throw new EngineError("INVALID", message("agent.effortUnavailable"));
  const ids = (snapshot?.tools ?? (await skillsAndTools(tx, field.agentId)).tools).map((t) => t.toolId);
  if (!ids.length) return;
  const bound = await boundTools(tx, workspaceId, ids);
  if (bound.length && !h.runnerId) throw new EngineError("INVALID", message("agent.runnerNeedsCli", { tool: bound[0]!.name }));
  // A copy of each server on the chosen harness's runner (`missingOn`): another runner's copy of it is left there.
  const [missing] = missingOn(bound, h.runnerId);
  if (missing) throw new EngineError("INVALID", message("agent.runnerElsewhere", { tool: missing }));
}
