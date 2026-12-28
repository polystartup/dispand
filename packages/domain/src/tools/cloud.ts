import { TOOL_TEXTS } from "@dispand/runner-protocol";
import { say, sentence, stored, storedSentence } from "../messages/index.ts";
import { inArray } from "drizzle-orm";
import { refusedText } from "../agents/limits.ts";
import { recordToolCall } from "../audit/tool-call.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import type { FileStore } from "../data/file-store.ts";
import { keepJobFiles } from "../data/files.ts";
import type { Db } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { logError } from "../log.ts";
import { recordOwnItems } from "./poll.ts";
import { goesOn, judgeCall, sessionTooling } from "../engine/tooling.ts";
import { actionLabel } from "../plugins/names.ts";
import { approvedBy } from "../platform/approvals.ts";
import type { SecretBox } from "../secrets.ts";
import { countLimit, type InstalledTools, type ToolCalled } from "./executor.ts";
import { toolMark } from "./store.ts";
import { workspaceRefusal } from "../workspace/gate.ts";
import { uncertainNotice } from "./effect-settling.ts";

const PREFIX = "tool:";
/** The tool as it is (`toolMark`) and the action: a call asked about under it is never made of the tool once it is another. */
export const toolKey = (toolId: string, mark: string, action: string) => `${PREFIX}${toolId}:${mark}:${action}`;
export const ofToolKey = (key: string) => {
  const [toolId, mark, ...rest] = key.slice(PREFIX.length).split(":");
  return { toolId, mark, action: rest.join(":") };
};
/** Its permission or its limits changed between the question it didn't need and the call. */
const ASKS_NOW = "This call now needs a person's approval: make it again to ask for it.";
const GONE = { text: "This tool is not available.", isError: true };

/**
 * An agent's HTTP tools for its cloud sessions: each action of each tool the session's agent
 * gives it (`sessionTooling`) is one tool for the model. A call runs on the server through
 * `InstalledTools`, where the tool's sealed headers are opened for that call only; the cloud
 * runner asks the owner before each one, but for the actions the agent lets run unasked and the calls within an action's limits. What the session may call is read again at call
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
          ...(tool.limits.has(action.name) && !goesOn(tool)
            ? { ask: (args: unknown) => judgeCall(tool, action.name, args).do === "ask" }
            : tool.unasked.includes(action.name)
              ? { ask: false as const }
              : {}),
          ...(tool.chosen ? { always: true as const } : {}),
        }));
      });
    },
    async call(sessionId, key, args, signal, { approved = false, callId } = {}) {
      if (!key.startsWith(PREFIX)) return GONE;
      const { toolId, mark, action: actionName } = ofToolKey(key);
      const { httpTools, work, jobId, jobOwnerId, filesOwnerId, agentId } = await sessionTooling(db, sessionId);
      const tool = httpTools.find((t) => t.id === toolId);
      if (!work || !tool?.actions.some((a) => a.name === actionName)) return GONE;
      const refused = await workspaceRefusal(db, tool.workspaceId, "job_call");
      if (refused) return { text: refused.message, isError: true };
      if (typeof args !== "object" || args === null || Array.isArray(args)) return { text: "The arguments must be an object.", isError: true };
      const job = jobId ? { ownerId: jobOwnerId ?? null, runId: jobId, agentId } : undefined;
      const { signIn } = tool;
      // On the very object the tool gets, by the limits as they are now: what let it get here was read before.
      const verdict = judgeCall(tool, actionName, args);
      if (verdict.do === "refuse") {
        if (job) await recordToolCall(db, job, tool, actionName, { refusedBy: verdict.index });
        countLimit("refused");
        return { text: refusedText(verdict.rule), isError: true, limit: { kind: "limit", outcome: "refused", rule: verdict.rule } };
      }
      // One with no sign-in to use, or not allowed on it yet, says so itself (`InstalledTools`).
      if (verdict.do === "ask" && !approved && !("refused" in signIn) && !signIn.asks) {
        if (job) await recordToolCall(db, job, tool, actionName, "not-approved");
        return { text: ASKS_NOW, isError: true };
      }
      const limited = !approved && verdict.do === "run" && verdict.limited;
      const asListed = mark === toolMark(secrets, signIn);
      // An answer someone else gave allows nothing with this person's account, nor one from before they removed the agent.
      if (approved && asListed && !("refused" in signIn) && signIn.mine && !(await approvedBy(db, sessionId, mark, actionName, signIn))) {
        if (job) await recordToolCall(db, job, tool, actionName, "not-approved");
        return {
          text: signIn.asks ? sentence(say("tools.fail.ownAsks", { name: tool.name })) : "This call uses a person's own account: only they may approve it.",
          isError: true,
        };
      }
      const current = asListed && !("refused" in signIn);
      const called: ToolCalled =
        // With no sign-in to use now, the call says why.
        asListed || "refused" in signIn
          ? await installed.call(tool, work, actionName, args as Record<string, unknown>, { signal, approved, mark, ...(callId ? { callId } : {}) })
          : { ok: false as const, error: stored("tools.changed") };
      // A Job's call leaves its Audit row; a workflow run's session writes none.
      if (job) await recordToolCall(db, job, tool, actionName, { ...called, asked: approved === true, limited });
      if (jobId) await recordOwnItems(db, jobId, tool, actionName, called).catch((err: unknown) => logError("own poll item not recorded", err, { ref: jobId }));
      if (limited) countLimit("allowed");
      const note = limited ? { limit: { kind: "limit" as const, outcome: "allowed" as const } } : {};
      // Its answer lost: the agent is told how to settle it (`settle_call`).
      const told = (text: string) => (called.uncertain ? `${text}\n\n${uncertainNotice(called.uncertain, called.askedFor)}` : text);
      // Refused before calling (the tool changed), it surely didn't act.
      if (!called.ok) return { text: told(storedSentence(called.error)), isError: true, ...(current ? { unanswered: true as const } : {}), ...note };
      // Its server couldn't tell whether it acted: said so, as for a call that got no answer.
      const lost = called.result.unanswered ? { unanswered: true as const } : {};
      if (!jobId || !filesOwnerId || !files)
        return { text: told(called.result.agentText ?? called.result.text), isError: called.result.isError, ...lost, ...note };
      const result = await keepJobFiles(db, files, { ownerId: filesOwnerId, runId: jobId }, called.result).catch((err: unknown) => {
        logError("tool files not kept", err, { ref: jobId });
        return null;
      });
      return result
        ? { text: told(result.text), isError: result.isError, ...lost, ...note }
        : { text: told(TOOL_TEXTS.filesNotKept), isError: true, ...lost, ...note };
    },
  };
}
