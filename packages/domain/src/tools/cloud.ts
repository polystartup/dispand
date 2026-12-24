import { TOOL_TEXTS } from "@dispand/runner-protocol";
import { say, sentence, stored, storedSentence } from "../messages/index.ts";
import { inArray } from "drizzle-orm";
import { recordToolCall } from "../audit/tool-call.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import type { FileStore } from "../data/file-store.ts";
import { keepJobFiles } from "../data/files.ts";
import type { Db } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { logError } from "../log.ts";
import { sessionTooling } from "../engine/tooling.ts";
import { actionLabel } from "../plugins/names.ts";
import { approvedBy } from "../platform/approvals.ts";
import type { SecretBox } from "../secrets.ts";
import type { InstalledTools, ToolCalled } from "./executor.ts";
import { toolMark } from "./store.ts";
import { workspaceRefusal } from "../workspace/gate.ts";

const PREFIX = "tool:";
/** The tool as it is (`toolMark`) and the action: a call asked about under it is never made of the tool once it is another. */
const toolKey = (toolId: string, mark: string, action: string) => `${PREFIX}${toolId}:${mark}:${action}`;
export const ofToolKey = (key: string) => {
  const [toolId, mark, ...rest] = key.slice(PREFIX.length).split(":");
  return { toolId, mark, action: rest.join(":") };
};
const GONE = { text: "This tool is not available.", isError: true };

/**
 * An agent's HTTP tools for its cloud sessions: each action of each tool the session's agent
 * gives it (`sessionTooling`) is one tool for the model. A call runs on the server through
 * `InstalledTools`, where the tool's sealed headers are opened for that call only; the cloud
 * runner asks the owner before each one, but for the actions the agent lets run unasked. What the session may call is read again at call
 * time: a tool taken back from the agent, or an action it no longer lists, isn't called. A Job's
 * session gets the files a call returns as the Job's attachments (`keepJobFiles`); a workflow
 * run's session, as placeholders only.
 */
export function installedToolCaller(db: Db, secrets: SecretBox, installed: InstalledTools, files?: FileStore): ToolCaller {
  return {
    async specs(sessionId) {
      const { httpTools } = await sessionTooling(db, sessionId);
      // A plugin's tool may share a local tool's name: the label names its plugin, as the UI does.
      const pluginIds = [...new Set(httpTools.flatMap((t) => (t.pluginId ? [t.pluginId] : [])))];
      const pluginNames = new Map(
        pluginIds.length
          ? (await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(inArray(plugins.id, pluginIds))).map((p) => [p.id, p.name])
          : [],
      );
      return httpTools.flatMap((tool) => {
        const mark = toolMark(secrets, tool.signIn);
        return tool.actions.map((action) => ({
          key: toolKey(tool.id, mark, action.name),
          label: actionLabel((tool.pluginId && pluginNames.get(tool.pluginId)) || null, tool.name, action.name),
          spec: { name: "", description: action.description, inputSchema: action.inputSchema },
          ...(tool.unasked.includes(action.name) ? { ask: false as const } : {}),
          ...(tool.chosen ? { always: true as const } : {}),
        }));
      });
    },
    async call(sessionId, key, args, signal, approved) {
      if (!key.startsWith(PREFIX)) return GONE;
      const { toolId, mark, action: actionName } = ofToolKey(key);
      const { httpTools, work, jobId, jobOwnerId, filesOwnerId, agentId } = await sessionTooling(db, sessionId);
      const tool = httpTools.find((t) => t.id === toolId);
      if (!work || !tool?.actions.some((a) => a.name === actionName)) return GONE;
      const refused = await workspaceRefusal(db, tool.workspaceId, "job_call");
      if (refused) return { text: refused.message, isError: true };
      if (typeof args !== "object" || args === null || Array.isArray(args)) return { text: "The arguments must be an object.", isError: true };
      const { signIn } = tool;
      const asListed = mark === toolMark(secrets, signIn);
      // An answer someone else gave allows nothing with this person's account, nor one from before they removed the agent.
      if (approved && asListed && !("refused" in signIn) && signIn.mine && !(await approvedBy(db, sessionId, mark, actionName, signIn))) {
        if (jobId) await recordToolCall(db, { ownerId: jobOwnerId ?? null, runId: jobId, agentId }, tool, actionName, "not-approved");
        return {
          text: signIn.asks ? sentence(say("tools.fail.ownAsks", { name: tool.name })) : "This call uses a person's own account: only they may approve it.",
          isError: true,
        };
      }
      const called: ToolCalled =
        // With no sign-in to use now, the call says why.
        asListed || "refused" in signIn
          ? await installed.call(tool, work, actionName, args as Record<string, unknown>, { signal, approved, mark })
          : { ok: false as const, error: stored("tools.changed") };
      // A Job's call leaves its Audit row; a workflow run's session writes none.
      if (jobId) await recordToolCall(db, { ownerId: jobOwnerId ?? null, runId: jobId, agentId }, tool, actionName, called);
      if (!called.ok) return { text: storedSentence(called.error), isError: true };
      if (!jobId || !filesOwnerId || !files) return { text: called.result.agentText ?? called.result.text, isError: called.result.isError };
      const result = await keepJobFiles(db, files, { ownerId: filesOwnerId, runId: jobId }, called.result).catch((err: unknown) => {
        logError("tool files not kept", err, { ref: jobId });
        return null;
      });
      return result ? { text: result.text, isError: result.isError } : { text: TOOL_TEXTS.filesNotKept, isError: true };
    },
  };
}
