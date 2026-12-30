import { TOOL_TEXTS } from "@dispand/runner-protocol";
import { storedSentence } from "../messages/index.ts";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { refusedText, unjudgedText } from "../agents/limits.ts";
import { recordToolCall } from "../audit/tool-call.ts";
import { keepJobFiles } from "../data/files.ts";
import { addLimitNote } from "../engine/limit-notes.ts";
import { goesOn, judgeCall } from "../engine/tooling.ts";
import { logError } from "../log.ts";
import { recordOwnItems } from "../tools/poll.ts";
import { inJobTrace } from "../telemetry/index.ts";
import { countLimit, InstalledTools } from "../tools/executor.ts";
import { toolMark } from "../tools/store.ts";
import { recordOutcome, takeApproval } from "./approvals.ts";
import { askedName, exposedTools } from "./exposed.ts";
import type { PlatformApp } from "./call.ts";
import { inScope } from "../db/scope.ts";
import { heldRefusal, organizationRefusal } from "../workspace/gate.ts";
import { jobOf, jobOfRequest, refuseListing, RESTART_HINT } from "./mcp.ts";
import { uncertainNotice } from "../tools/effect-settling.ts";
import { narrowJob } from "../git/narrow.ts";
import { ANSWER_NOT_HELD, answerHeld } from "../runners/serves.ts";

// The tools endpoint (`/mcp/job/tools`): a Job's agent's tools reached by URL, for its CLI
// sessions. The call runs here, on the server, where the tool's sealed headers stay; the session
// only ever sees the action's name, description and schema. A call of an asking action runs only
// when its limits' "run when" holds for its exact arguments, or once the owner approved those
// arguments: the session's CLI asks before an MCP tool call, the question and its answer are
// recorded here, and a call uses its approval up. Files a call returns are kept as the Job's attachments.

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
    const installed = new InstalledTools(app.db, app.secrets, app.tools, (workspaceId) => app.engine.questionChanged(workspaceId), {
      connection: app.engine.connection,
      changed: (runId) => app.engine.effectsChanged(runId),
      files: app.files,
      narrow: (runId) => narrowJob(app.db, app.hub, runId),
      wait: (runId, condition) => app.engine.waitFor(runId, condition),
    });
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
        const answer = async (call: { params: { name: string; arguments?: Record<string, unknown> } }) => {
          // Per call, as a tool error: a 401 would send the session's client looking for a sign-in.
          const refused = job && organizationRefusal(app.db, job.scope.organizationId, "job_call");
          if (refused) return text(refused.message, true);
          // As it is now: a tool taken back from the agent, or an action it no longer lists, isn't called (and no approval is used).
          const item = job ? (await exposedTools(app.db, job)).find((l) => l.name === call.params.name) : undefined;
          if (!job || !item) return text(GONE, true);
          // Whether it asks and where it goes, from that one read: the call is refused if the tool moved since (`sameTool`).
          const tool = item.row;
          const args = call.params.arguments ?? {};
          const mark = toolMark(app.secrets, tool.signIn);
          // The name the session's CLI asked the owner about: this server's tool, which stands for this tool and action only.
          // On the very arguments the tool gets: it decides alone, whatever the session's runner answered before the call.
          const verdict = judgeCall(tool, item.action, args);
          if (verdict.do === "refuse") {
            await recordToolCall(app.db, job, tool, item.action, { refusedBy: verdict.index });
            countLimit("refused");
            const note = { kind: "limit" as const, outcome: "refused" as const, rule: verdict.rule };
            app.engine.settled([await addLimitNote(app.db, job.runId, `${tool.name} ${item.action}`, note)]);
            return text(refusedText(verdict.rule), true);
          }
          // One with no sign-in to use isn't the approval's to allow: the call says why.
          const signIn = "refused" in tool.signIn ? null : tool.signIn;
          const asks = signIn && !goesOn(tool) && verdict.do === "ask";
          const limited = verdict.do === "run" && verdict.limited;
          const approved = asks && (await takeApproval(app.db, job, askedName(item.name), args, { mark, signIn }));
          if (asks && !approved) {
            await recordToolCall(app.db, job, tool, item.action, "not-approved");
            if (signIn.asks) return text(NEEDS_FIRST_USE, true);
            // On Run, its session wasn't asked and can't be: it is told what to change in the call.
            return text(!item.ask && verdict.do === "ask" && verdict.because ? unjudgedText(verdict.because) : NEEDS_APPROVAL, true);
          }
          // Cut when the request is: a session that ended doesn't leave its call running. An approval used up
          // here answers a plain confirmation its server asks for during the call.
          const signal = ctx.requestInfo?.signal ?? new AbortController().signal;
          const called = await installed.call(tool, { runId: job.runId, agentId: job.agentId }, item.action, args, { signal, approved: !!approved, mark });
          // shortcut: a call whose answer was remembered no longer asks here, so it says no; tie it to its question if one call matters.
          await recordToolCall(app.db, job, tool, item.action, { ...called, asked: !!approved, limited: !!signIn && limited });
          if (signIn && limited) {
            countLimit("allowed");
            const note = { kind: "limit" as const, outcome: "allowed" as const };
            app.engine.settled([await addLimitNote(app.db, job.runId, `${tool.name} ${item.action}`, note)]);
          }
          await recordOwnItems(app.db, job.runId, tool, item.action, called).catch((err: unknown) =>
            logError("own poll item not recorded", err, { ref: job.runId }),
          );
          // Kept apart from the call: a failed write never hides the tool's result from the session. Only what the tool answered:
          // a call it never answered (timed out, its reply lost, never sent) may still have acted, so nothing is said of it.
          if (approved && called.ok && !called.result.unanswered)
            await recordOutcome(app.db, approved, !called.result.isError).catch((err: unknown) =>
              logError("approval outcome not recorded", err, { ref: job.runId }),
            );
          // Its answer lost: the agent is told how to settle it (`settle_call`).
          const told = (said: string) => (called.uncertain ? `${said}\n\n${uncertainNotice(called.uncertain, called.askedFor)}` : said);
          // Nor given, its error either, to a runner that can't hold the run now (`runners/serves.ts`): the call happened, its
          // Audit row says so, and an uncertain one is still told how to settle it.
          if (!called.ok) return text(told((await answerHeld(app.db, job)) ? storedSentence(called.error) : ANSWER_NOT_HELD), true);
          // Files in the result are kept for the Job: the session gets their attachment ids, not their bytes.
          const result = await keepJobFiles(app.db, app.files, job, called.result).catch((err: unknown) => {
            logError("tool files not kept", err, { ref: job.runId });
            return null;
          });
          // Read once they are kept, as what they hold is the run's from then on.
          if (!(await answerHeld(app.db, job))) return text(told(ANSWER_NOT_HELD), true);
          return result ? text(told(result.text), result.isError) : text(told(TOOL_TEXTS.filesNotKept), true);
        };
        // A write its workspace's hold refused, before the tool is called: nothing went out.
        server.setRequestHandler("tools/call", (call) =>
          answer(call).catch((err: unknown) => {
            const held = heldRefusal(err);
            if (!held) throw err;
            return text(held.message, true);
          }),
        );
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
