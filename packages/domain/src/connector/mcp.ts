import {
  type AuthInfo,
  type AuthorizationServerMetadata,
  bearerAuthChallengeResponse,
  buildOAuthProtectedResourceMetadata,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
  verifyBearerToken,
} from "@modelcontextprotocol/server";
import { ORPCError } from "@orpc/server";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { eq } from "drizzle-orm";
import { REQUEST_APPROVAL, REQUEST_APPROVAL_ARGUMENTS, REQUEST_APPROVAL_DESCRIPTION } from "@dispand/runner-protocol";
import { z } from "zod";
import { findAssistant } from "../agents/builtin.ts";
import { inScope } from "../db/scope.ts";
import { ALL_TOOLS, callPlatformTool, type PlatformApp } from "../platform/call.ts";
import { agentRights } from "../platform/rights.ts";
import { allowed } from "../platform/tools.ts";
import { user, workspaces } from "../db/schema.ts";
import { errorKind, logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { toolChanges } from "../rpc/kinds.ts";
import { inSpan, meter, recordError, tracer } from "../telemetry/index.ts";
import { changeRefusal, organizationRefusal } from "../workspace/gate.ts";
import { conversationFor, type ConversationsApp, NoStem } from "./conversations.ts";
import { connectorTokens, grantOf, type ConnectorGrant, type GrantStores } from "./grants.ts";
import { answerStatus, requestApproval } from "./approvals.ts";
import { callRefused, signInRefused } from "./limits.ts";

// Dispand's MCP server for AI hosts (`/mcp`): stateless, on MCP 2026-07-28 and, for hosts that
// still speak it, 2025-11-25. Only a valid connector token (`grants.ts`) gets past the sign-in gate;
// every other request gets the 401 that points to the protected resource metadata, and nothing else:
// no tool, prompt, resource or listing. The gate reads the headers only, never the body. Past it, the
// workspace tools act for the token's grant: its person, in its workspace, with their role read now.

const VERSION = "1.0.0";
/** The largest legal call, refused before it is parsed: 200,000 characters of page code, each possibly a six-byte JSON escape. */
export const MAX_BODY_BYTES = 1.25 * 1024 * 1024;
/** A bearer shaped as a connector token; any other is treated as no token, with no lookup. */
const TOKEN_SHAPE = /^dc_[\w-]{16,256}$/;
const METHODS = new Set([
  "server/discover",
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "prompts/list",
  "prompts/get",
  "resources/list",
  "resources/read",
]);

const traces = tracer("connector");
const metrics = meter("connector");
const requests = metrics.counter("dispand.connector.requests", { description: "Requests to /mcp, by outcome" });
const toolCalls = metrics.counter("dispand.connector.tool_calls", { description: "Workspace tool calls on /mcp, by tool and outcome" });

/** What `/mcp` needs of the app: where sign-in answers are counted, the install's own URL, where grants and tokens are, and the engine conversations run on. */
export type ConnectorApp = GrantStores & ConversationsApp & PlatformApp & { rateLimits: BetterAuthRateLimitStorage; appUrl: string };

/** `/mcp` on the install's own URL (never the request's `Host`), the resource its tokens are bound to. */
export const resourceUrl = (app: Pick<ConnectorApp, "appUrl">) => new URL("/mcp", app.appUrl);

/** The protected resource metadata (RFC 9728) of `/mcp`: the authorization server is the install's Better Auth. */
export function protectedResourceMetadata(app: Pick<ConnectorApp, "appUrl">) {
  return buildOAuthProtectedResourceMetadata({
    // Only the issuer is read: its own metadata is served by the authorization server.
    oauthMetadata: { issuer: new URL("/api/auth", app.appUrl).href } as AuthorizationServerMetadata,
    resourceServerUrl: resourceUrl(app),
    scopesSupported: ["offline_access"],
    resourceName: "Dispand",
    // The install's own URL decides; a host signs in only over HTTPS, the supported setup, anyway.
    dangerouslyAllowInsecureIssuerUrl: true,
  });
}

/** Answers `/.well-known/oauth-protected-resource/mcp`: public, for any origin, as AI hosts read it. */
export function protectedResourceMetadataResponse(app: Pick<ConnectorApp, "appUrl">): Response {
  return Response.json(protectedResourceMetadata(app), { headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" } });
}

/**
 * The sign-in gate: the request's grant from a valid connector token, or the answer to send. Every
 * request without one (none, a bearer of another shape, an unknown or ended token) gets the same
 * 401 with `WWW-Authenticate` naming the metadata, under the caller's bucket (`limits.ts`), past
 * which it gets a 429.
 */
async function signedIn(request: Request, app: ConnectorApp, verifier: OAuthTokenVerifier): Promise<AuthInfo | Response> {
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl(app));
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1];
  if (token && TOKEN_SHAPE.test(token)) {
    try {
      return await verifyBearerToken(`Bearer ${token}`, { verifier, expectedResource: resourceUrl(app), resourceMetadataUrl });
    } catch (err) {
      // Only an unknown or ended token is a sign-in; anything else (the database failing) is an error.
      if (!(err instanceof OAuthError) || err.toResponseObject().error !== "invalid_token") throw err;
    }
  }
  // Only the reverse proxy's `X-Real-IP` names the caller.
  const wait = await signInRefused(app.rateLimits, request.headers.get("x-real-ip"));
  if (wait !== null) return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": String(wait) } });
  return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, "Sign in to Dispand"), { resourceMetadataUrl });
}

type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: true };

/**
 * One workspace tool call for the grant: its span and counter carry the tool's name and outcome
 * only. While the install refuses the grant's organization, or its workspace is held and the tool changes
 * it (`rpc/kinds.ts`), the call answers that refusal as a tool error, and a failure as a fixed sentence. The work runs in the grant's scope.
 */
function toolCall(app: ConnectorApp, grant: ConnectorGrant, tool: { name: string; path?: string }, work: () => Promise<ToolResult>): Promise<ToolResult> {
  const { name } = tool;
  const changing = toolChanges(tool);
  return inSpan(traces, "connector.tool", { "mcp.tool.name": name }, errorKind, async (span) => {
    const counted = (result: "ok" | "refused" | "limited" | "failed") => {
      span.setAttribute("dispand.result", result);
      toolCalls.add(1, { "mcp.tool.name": name, "dispand.result": result });
    };
    const refused = changing ? await changeRefusal(app.db, grant, "request") : organizationRefusal(app.db, grant.organizationId, "request");
    if (refused) {
      counted("refused");
      return { content: [{ type: "text", text: refused.message }], isError: true };
    }
    const wait = await callRefused(app.rateLimits, grant);
    if (wait !== null) {
      counted("limited");
      return { content: [{ type: "text", text: message("connector.slowDown", { seconds: wait }).message }], isError: true };
    }
    try {
      const result = await inScope(placeOf(grant), work);
      counted("ok");
      return result;
    } catch (err) {
      // The host reads a fixed sentence: never the error's own words, which may name internals.
      counted("failed");
      recordError(span, errorKind(err));
      logError("connector tool failed", err, { ref: name });
      return { content: [{ type: "text", text: message("connector.failed").message }], isError: true };
    }
  });
}

/** The handle every workspace tool takes, and every result gives back. */
const CONVERSATION = z
  .string()
  .max(64)
  .optional()
  .describe("The conversation handle a previous Dispand result gave. Leave it out to start a new conversation with stem_start.");

/** The grant's place, the scope its workspace tools run in. */
const placeOf = (grant: ConnectorGrant) => ({ userId: grant.userId, organizationId: grant.organizationId, workspaceId: grant.workspaceId });

/** A tool's answer: the conversation's handle always, with the result or the error. */
function answered(conversation: string, result: { ok: true; output: unknown } | { ok: false; error: string }): ToolResult {
  const answer = result.ok ? { conversation, result: result.output } : { conversation, error: result.error };
  return { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer, ...(result.ok ? {} : { isError: true as const }) };
}

/**
 * The workspace tools of a grant's request: the start of a conversation, which opens a new one (or goes on with the one its
 * handle names) and names who and where, and Stem's tools as its agent may use them now, each with the conversation's
 * handle. A tool call runs in the conversation as its Job (`callPlatformTool`), with that Job's rights read at the call.
 */
async function serverFor(app: ConnectorApp, grant: ConnectorGrant | undefined): Promise<McpServer> {
  const server = new McpServer({ name: "dispand", version: VERSION }, { capabilities: { tools: {} } });
  if (!grant) return server;
  /** The conversation a call acts in, or the host's answer when there is none to hold it. */
  const conversationOf = async (handle: string | undefined, start: boolean): Promise<string | ToolResult> => {
    try {
      return await conversationFor(app, grant, handle, start);
    } catch (err) {
      if (err instanceof NoStem || err instanceof ORPCError) return { content: [{ type: "text", text: err.message }], isError: true };
      throw err;
    }
  };
  server.registerTool(
    "stem_start",
    {
      description:
        "Starts a conversation with Dispand, or goes on with the one its handle names: returns the conversation's handle, the person this connection acts for and the Dispand workspace it works in. Call it at the start of each chat.",
      inputSchema: z.object({ conversation: CONVERSATION }),
      outputSchema: z.object({ conversation: z.string(), person: z.string(), workspace: z.string() }),
    },
    ({ conversation }) =>
      toolCall(app, grant, { name: "stem_start" }, async () => {
        const handle = await conversationOf(conversation, true);
        if (typeof handle !== "string") return handle;
        const [[person], [workspace]] = await Promise.all([
          app.db.select({ name: user.name }).from(user).where(eq(user.id, grant.userId)),
          app.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, grant.workspaceId)),
        ]);
        const started = { conversation: handle, person: person?.name ?? "", workspace: workspace?.name ?? "" };
        return { content: [{ type: "text", text: JSON.stringify(started) }], structuredContent: started };
      }),
  );
  const stem = await inScope(placeOf(grant), async () => {
    const found = await findAssistant(app.db, grant.workspaceId);
    const rights = found && (await agentRights(app.db, found.agentId));
    return found && rights ? { agentId: found.agentId, tools: ALL_TOOLS.filter((tool) => allowed(tool, rights)) } : null;
  });
  for (const tool of stem?.tools ?? [])
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: (tool.input as z.ZodObject).extend({ conversation: CONVERSATION }) },
      (input: { conversation?: string }) =>
        toolCall(app, grant, tool, async () => {
          const { conversation, ...rest } = input;
          const handle = await conversationOf(conversation, false);
          if (typeof handle !== "string") return handle;
          const job = { runId: handle, ownerId: grant.userId, workspaceId: grant.workspaceId, agentId: stem!.agentId };
          return answered(handle, await callPlatformTool(app, job, tool.name, rest));
        }),
    );
  // Stem's own request_approval, with Stem's words and inputs; asked in the person's Inbox, as no session waits on it.
  if (stem)
    server.registerTool(
      REQUEST_APPROVAL,
      {
        description: REQUEST_APPROVAL_DESCRIPTION,
        inputSchema: z.strictObject({
          message: z.string().describe(REQUEST_APPROVAL_ARGUMENTS.message),
          proposal: z.string().optional().describe(REQUEST_APPROVAL_ARGUMENTS.proposal),
          conversation: CONVERSATION,
        }),
      },
      ({ conversation, ...args }) =>
        toolCall(app, grant, { name: REQUEST_APPROVAL }, async () => {
          const handle = await conversationOf(conversation, false);
          if (typeof handle !== "string") return handle;
          return answered(handle, await requestApproval(app, grant, handle, args));
        }),
    );
  if (stem)
    server.registerTool(
      "answer_status",
      {
        description:
          "Whether an Approval you asked with request_approval still waits, or its answer and the person's reason. Once approved, Dispand makes what its proposal lists: this says what was made.",
        inputSchema: z.strictObject({ approval: z.string().max(64).describe("The id request_approval gave you"), conversation: CONVERSATION }),
      },
      ({ approval, conversation }) =>
        toolCall(app, grant, { name: "answer_status" }, async () => {
          const handle = await conversationOf(conversation, false);
          if (typeof handle !== "string") return handle;
          return answered(handle, await answerStatus(app, grant, approval));
        }),
    );
  return server;
}

/** One handler per app: the SDK builds a server per request, from the grant its token resolved to. */
const handlers = new WeakMap<ConnectorApp, ReturnType<typeof createMcpHandler>>();

function connectedHandler(app: ConnectorApp) {
  let handler = handlers.get(app);
  if (!handler) {
    handler = createMcpHandler((ctx) => serverFor(app, grantOf(ctx.authInfo)), {
      responseMode: "json",
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (err) => logError("connector endpoint failed", err),
    });
    handlers.set(app, handler);
  }
  return handler;
}

/** A known method's name from the `Mcp-Method` header, never what a caller wrote there. */
function methodOf(request: Request): string {
  const given = request.headers.get("mcp-method");
  if (given === null) return "unstated";
  return METHODS.has(given) ? given : "other";
}

/**
 * Answers one request to `/mcp`. Its span and counter carry the method (a known one's name, never
 * what a caller wrote there) and the outcome only. `verifier` checks connector tokens: the grants'
 * own (`connectorTokens`) unless a test gives another.
 */
export function handleConnectorMcp(request: Request, app: ConnectorApp, verifier: OAuthTokenVerifier = connectorTokens(app)): Promise<Response> {
  return inSpan(traces, "connector.mcp", { "mcp.method.name": methodOf(request) }, errorKind, async (span) => {
    const auth = await signedIn(request, app, verifier);
    const counted = (result: "connected" | "sign_in" | "limited") => {
      span.setAttribute("dispand.result", result);
      requests.add(1, { "dispand.result": result });
    };
    if (!(auth instanceof Response)) {
      counted("connected");
      return connectedHandler(app).fetch(request, { authInfo: auth });
    }
    counted(auth.status === 429 ? "limited" : "sign_in");
    return auth;
  });
}
