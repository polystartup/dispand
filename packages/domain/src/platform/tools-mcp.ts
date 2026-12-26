import { TOOL_TEXTS } from "@dispand/runner-protocol";
import { sentence, storedSentence } from "../messages/index.ts";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { recordToolCall } from "../audit/tool-call.ts";
import { keepJobFiles } from "../data/files.ts";
import { logError } from "../log.ts";
import { inJobTrace } from "../telemetry/index.ts";
import { InstalledTools } from "../tools/executor.ts";
import { toolMark } from "../tools/store.ts";
import { closedToRun } from "../triggers/access.ts";
import { takeApproval } from "./approvals.ts";
import { askedName, exposedTools } from "./exposed.ts";
import type { PlatformApp } from "./call.ts";
import { inScope } from "../db/scope.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import { jobOf, jobOfRequest, refuseListing, RESTART_HINT } from "./mcp.ts";

// The tools endpoint (`/mcp/job/tools`): a Job's agent's tools reached by URL, for its CLI
// sessions. The call runs here, on the server, where the tool's sealed headers stay; the session
// only ever sees the action's name, description and schema. Every call must have been approved
// by the owner for those exact arguments: the session's CLI asks before an MCP tool call, the
// question and its answer are recorded here, and a call uses its approval up. Files a call
// returns are kept as the Job's attachments.

const VERSION = "1.0.0";
const GONE = "This tool is not available.";
const NEEDS_APPROVAL =
  "This call needs the owner's approval: the action asks before use. It is asked when the session's permission mode asks before using tools; it was not approved, or the arguments, or the tool's address or account, changed since. If you were not asked, don't retry: this session can't ask for it, as when the tool's address changed after it started. Tell the person the two ways to allow it: in a conversation, stop its Job on the Job's own page (Stop in the chat only ends the answer) and write again, so that a new session asks; or turn off asking before this action on the agent's page, for every later call of it, in its other Jobs too.";
/** While it is the agent's first use of the person's own account: no setting of the agent's allows it, and only a session that began knowing it asks. */
const NEEDS_FIRST_USE =
  "This call needs the owner's approval: it uses their own account on this tool, which they haven't allowed this agent to use, or not since they removed the agent or connected the account again. They allow it by answering when they are asked before a call. If you were not asked, don't retry: this session began before that and can't ask for it. Tell the person to write again in this conversation: a new session starts, and asks. No setting on the agent's page allows it.";

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

/** One handler per app: the SDK builds a server per request from the factory, which reads the request's Job. */
const handlers = new WeakMap<PlatformApp, ReturnType<typeof createMcpHandler>>();

function toolsHandler(app: PlatformApp) {
  let handler = handlers.get(app);
  if (!handler) {
    const installed = new InstalledTools(app.db, app.secrets, app.tools, (workspaceId) => app.engine.questionChanged(workspaceId));
    handler = createMcpHandler(
      (ctx) => {
        // The low-level server: a tool's own JSON Schema is shown as it is and never compiled here
        // (it comes from a server the owner configured; the tool validates its own arguments).
        const server = new Server({ name: "dispand-tools", version: VERSION }, { capabilities: { tools: {} }, instructions: RESTART_HINT });
        const job = jobOf(ctx.authInfo);
        server.setRequestHandler("tools/list", async () => {
          if (job) refuseListing(app, job);
          return {
            tools: (job ? await exposedTools(app.db, job) : []).map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema: inputSchema as { type: "object" },
            })),
          };
        });
        server.setRequestHandler("tools/call", async (call) => {
          // Per call, as a tool error: a 401 would send the session's client looking for a sign-in.
          const refused = job && organizationRefusal(app.db, job.scope.organizationId, "job_call");
          if (refused) return text(refused.message, true);
          // As it is now: a tool taken back from the agent, or an action it no longer lists, isn't called (and no approval is used).
          const item = job ? (await exposedTools(app.db, job)).find((l) => l.name === call.params.name) : undefined;
          if (!job || !item) {
            const closed = job && (await closedToRun(app.db, job.runId, job.agentId));
            return text(closed ? sentence(closed) : GONE, true);
          }
          // Whether it asks and where it goes, from that one read: the call is refused if the tool moved since (`sameTool`).
          const tool = item.row;
          const args = call.params.arguments ?? {};
          const mark = toolMark(app.secrets, tool.signIn);
          // The name the session's CLI asked the owner about: this server's tool, which stands for this tool and action only.
          // One with no sign-in to use isn't the approval's to allow: the call says why.
          const approved =
            item.ask && !("refused" in tool.signIn) && (await takeApproval(app.db, job, askedName(item.name), args, { mark, signIn: tool.signIn }));
          if (item.ask && !approved && !("refused" in tool.signIn)) {
            await recordToolCall(app.db, job, tool, item.action, "not-approved");
            return text(tool.signIn.asks ? NEEDS_FIRST_USE : NEEDS_APPROVAL, true);
          }
          // Cut when the request is: a session that ended doesn't leave its call running. An approval used up
          // here answers a plain confirmation its server asks for during the call.
          const signal = ctx.requestInfo?.signal ?? new AbortController().signal;
          const called = await installed.call(tool, { runId: job.runId, agentId: job.agentId }, item.action, args, { signal, approved, mark });
          await recordToolCall(app.db, job, tool, item.action, called);
          if (!called.ok) return text(storedSentence(called.error), true);
          // Files in the result are kept for the Job: the session gets their attachment ids, not their bytes.
          const result = await keepJobFiles(app.db, app.files, job, called.result).catch((err: unknown) => {
            logError("tool files not kept", err, { ref: job.runId });
            return null;
          });
          return result ? text(result.text, result.isError) : text(TOOL_TEXTS.filesNotKept, true);
        });
        return server;
      },
      { responseMode: "json", onerror: (err) => logError("tools endpoint failed", err) },
    );
    handlers.set(app, handler);
  }
  return handler;
}

/** Answers one request to the tools endpoint. */
export async function handleJobToolsMcp(request: Request, app: PlatformApp): Promise<Response> {
  const found = await jobOfRequest(request, app);
  if (found instanceof Response) return found;
  // In the Job's trace, as its cloud sessions' calls are, and in its run's scope.
  return inScope(found.job.scope, () => inJobTrace(found.job, () => toolsHandler(app).fetch(request, { authInfo: found.auth })));
}
