import { and, eq, inArray } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Tx } from "../db/client.ts";
import { harnesses, tools, type AgentSnapshot } from "../db/schema.ts";
import type { ChatSelection } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { runnerHasNativeRevision } from "../plugins/runner-servers.ts";
import { usedOnRunner } from "../skills/runner-access.ts";
import { MAX_SESSION_SKILLS, toolingOf } from "./tooling.ts";
import { EngineError } from "./errors.ts";

/** A conversation can use a workspace harness that supports the agent's runner-bound tools. */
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
  if (h.runnerId) {
    // Match what a CLI start mounts, using the same read authorization as the runner download endpoints.
    const { skills, nativePlugins } = await toolingOf(tx, { workspaceId, snapshot }, field.agentId);
    for (const skill of skills.slice(0, MAX_SESSION_SKILLS)) {
      if (!(await usedOnRunner(tx, h.runnerId, skill.packageId)))
        throw new EngineError("INVALID", message("engine.selectionSkillUnavailable", { skill: skill.name }));
    }
    for (const plugin of nativePlugins) {
      if (!(await runnerHasNativeRevision(tx, h.runnerId, plugin.pluginId, plugin.digest)))
        throw new EngineError("INVALID", message("engine.selectionNativeUnavailable"));
    }
  }
  const ids = (snapshot?.tools ?? (await skillsAndTools(tx, field.agentId)).tools).map((t) => t.toolId);
  if (!ids.length) return;
  const bound = await tx
    .select({ name: tools.name, runnerId: tools.runnerId })
    .from(tools)
    .where(and(eq(tools.workspaceId, workspaceId), eq(tools.kind, "runner"), inArray(tools.id, ids)));
  for (const tool of bound) {
    if (!h.runnerId) throw new EngineError("INVALID", message("agent.runnerNeedsCli", { tool: tool.name }));
    if (tool.runnerId !== h.runnerId) throw new EngineError("INVALID", message("agent.runnerElsewhere", { tool: tool.name }));
  }
}
