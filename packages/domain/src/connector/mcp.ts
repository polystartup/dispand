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
import type { BetterAuthRateLimitStorage } from "better-auth";
import { errorKind, logError } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { signInRefused } from "./limits.ts";

// Dispand's MCP server for AI hosts (`/mcp`): stateless, on MCP 2026-07-28 and, for hosts that
// still speak it, 2025-11-25. Only a valid connector token gets past the sign-in gate; every other
// request gets the 401 that points to the protected resource metadata, and nothing else: no tool,
// prompt, resource or listing. The gate reads the headers only, never the body.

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
const requests = meter("connector").counter("dispand.connector.requests", { description: "Requests to /mcp, by outcome" });

/** What `/mcp` needs of the app: where sign-in answers are counted, and the install's own URL. */
export type ConnectorApp = { rateLimits: BetterAuthRateLimitStorage; appUrl: string };

/** No connector token is issued yet: every bearer is refused, so every request gets the sign-in answer. */
export const NO_TOKENS: OAuthTokenVerifier = {
  verifyAccessToken: () => Promise.reject(new OAuthError(OAuthErrorCode.InvalidToken, "Unknown token")),
};

/** `/mcp` on the install's own URL (never the request's `Host`), the resource its tokens are bound to. */
export const resourceUrl = (app: ConnectorApp) => new URL("/mcp", app.appUrl);

/** The protected resource metadata (RFC 9728) of `/mcp`: the authorization server is the install's Better Auth. */
export function protectedResourceMetadata(app: ConnectorApp) {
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
export function protectedResourceMetadataResponse(app: ConnectorApp): Response {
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

/** One handler per app: the SDK builds a server per request; a signed-in request's tools join with the workspace tools. */
const handlers = new WeakMap<ConnectorApp, ReturnType<typeof createMcpHandler>>();

function connectedHandler(app: ConnectorApp) {
  let handler = handlers.get(app);
  if (!handler) {
    handler = createMcpHandler(() => new McpServer({ name: "dispand", version: VERSION }, { capabilities: { tools: {} } }), {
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
 * what a caller wrote there) and the outcome only. `verifier` checks connector tokens; none is
 * issued yet.
 */
export function handleConnectorMcp(request: Request, app: ConnectorApp, verifier: OAuthTokenVerifier = NO_TOKENS): Promise<Response> {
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
