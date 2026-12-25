import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { heldRefusal } from "../workspace/gate.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { connectorGrants, oauthClient, oauthRefreshToken, workspaces } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { endGrant, storedToken, type GrantStores } from "./grants.ts";
import { signInRefused } from "./limits.ts";
import { REFRESH_PREFIX } from "./provider.ts";

// The provider plugin's HTTP surface, gated: of its paths, only those listed in `SERVED` answer
// over HTTP; every other path under its prefixes is refused before Better Auth sees it, so a path a
// plugin upgrade adds stays closed until listed here. Around the token and revocation endpoints,
// the glue sends the grants the plugin's own changes end through the one end path (`endGrant`).

/** Better Auth's base path: the plugin's paths are below it. */
const BASE = "/api/auth";
/** Where the plugin's (and CIMD's) endpoints live, under `BASE`: `served.test.ts` checks every one is. */
export const PLUGIN_PREFIXES = ["/oauth2/", "/admin/oauth2/", "/.well-known/"] as const;
/** The plugin paths served over HTTP. Authorize and consent are Dispand's own (`connector/connect.ts`), which calls the plugin's server-side. */
export const SERVED: ReadonlySet<string> = new Set(["/oauth2/token", "/oauth2/revoke"]);

const traces = tracer("connector");
const requests = meter("connector").counter("dispand.connector.oauth_requests", {
  description: "Requests to the authorization server's token and revocation endpoints, and refused plugin paths",
});

type Endpoint = "token" | "revoke" | "refused";

/** The refresh token's row a request presents, as it was before the plugin acted. */
async function presented(stores: GrantStores, token: string | null) {
  if (!token?.startsWith(REFRESH_PREFIX)) return undefined;
  const [row] = await stores.authDb
    .select({
      id: oauthRefreshToken.id,
      userId: oauthRefreshToken.userId,
      clientId: oauthRefreshToken.clientId,
      referenceId: oauthRefreshToken.referenceId,
      revoked: oauthRefreshToken.revoked,
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, storedToken(token, REFRESH_PREFIX)));
  return row;
}

/**
 * A reused refresh token: the plugin deleted every token of that client and person, so each of
 * their grants still open ends, with its own row.
 */
async function endFamily(stores: GrantStores, userId: string, clientId: string) {
  const open = await inScope(SYSTEM, () =>
    stores.db
      .select({ id: connectorGrants.id })
      .from(connectorGrants)
      .where(and(eq(connectorGrants.userId, userId), eq(connectorGrants.clientId, clientId), isNull(connectorGrants.endedAt))),
  );
  for (const { id } of open) await endGrant(stores, id, "reuse", { type: "scheduler" });
}

/** Whether a grant has not ended. */
async function grantOpen(stores: GrantStores, grantId: string) {
  const [open] = await inScope(SYSTEM, () =>
    stores.db
      .select({ id: connectorGrants.id })
      .from(connectorGrants)
      .where(and(eq(connectorGrants.id, grantId), isNull(connectorGrants.endedAt))),
  );
  return !!open;
}

/** Whether the grant's workspace is held. */
async function grantHeld(stores: GrantStores, grantId: string) {
  const [held] = await inScope(SYSTEM, () =>
    stores.db
      .select({ id: connectorGrants.id })
      .from(connectorGrants)
      .innerJoin(workspaces, eq(workspaces.id, connectorGrants.workspaceId))
      .where(and(eq(connectorGrants.id, grantId), isNotNull(workspaces.heldAt))),
  );
  return !!held;
}

const refused = () => new Response(null, { status: 404 });

/** How long an app is told to wait for a token refused for now: a hold lasts minutes. */
const RETRY_AFTER_S = 60;
/** Never `invalid_grant`, on which an app drops its sign-in: its refresh token stays as it was, and works again later. */
const notNow = () =>
  Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": String(RETRY_AFTER_S), "cache-control": "no-store" } });

/**
 * Better Auth's handler for `/api/auth/*`, with the plugin's paths gated and its token changes
 * glued to the grants. The token and revocation endpoints take form-encoded bodies only (RFC 6749
 * section 3.2, RFC 7009 section 2.1).
 */
export function connectorAuthHandler(handler: (request: Request) => Promise<Response>, stores: GrantStores & { rateLimits: BetterAuthRateLimitStorage }) {
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.slice(BASE.length);
    if (!PLUGIN_PREFIXES.some((prefix) => path.startsWith(prefix))) return handler(request);
    const endpoint: Endpoint = path === "/oauth2/token" ? "token" : path === "/oauth2/revoke" ? "revoke" : "refused";
    return inSpan(traces, "connector.oauth", { "dispand.connector.endpoint": endpoint }, errorKind, async (span) => {
      const answer = (response: Response) => {
        const result = response.ok ? "ok" : "refused";
        span.setAttribute("dispand.result", result);
        requests.add(1, { "dispand.connector.endpoint": endpoint, "dispand.result": result });
        return response;
      };
      if (endpoint === "refused" || !SERVED.has(path)) return answer(refused());
      if (request.method !== "POST" || !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
        return answer(Response.json({ error: "invalid_request", error_description: "form-encoded body required" }, { status: 400 }));
      }
      const form = new URLSearchParams(await request.text());
      // What the plugin reads is what the glue reads: each field once (RFC 6749 section 3.1), a token bare (no
      // scheme, no space), and the client in the body only, as a public client sends it.
      const keys = [...form.keys()];
      if (new Set(keys).size !== keys.length || /\s/.test(form.get("token") ?? "") || /\s/.test(form.get("refresh_token") ?? "")) {
        return answer(Response.json({ error: "invalid_request" }, { status: 400 }));
      }
      // Counted per address before any lookup: Better Auth's own limit runs only once the plugin has the request.
      const wait = await signInRefused(stores.rateLimits, request.headers.get("x-real-ip"), "oauth");
      if (wait !== null) return answer(Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": String(wait) } }));
      // Every token is a stored client's, and only a person's consent stores one: a client unknown here
      // is refused before the plugin looks it up, which would fetch its document on any caller's behalf.
      const clientId = form.get("client_id");
      if (!clientId || !(await stores.authDb.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, clientId))).length) {
        return answer(Response.json({ error: "invalid_client" }, { status: 401 }));
      }
      const before = await presented(stores, endpoint === "token" ? form.get("refresh_token") : form.get("token"));
      // Its workspace held, a refresh is refused before the plugin has it. One held since is refused by the database, as the plugin writes.
      if (endpoint === "token" && before?.referenceId && (await grantHeld(stores, before.referenceId))) return answer(notNow());
      const headers = new Headers(request.headers);
      headers.delete("authorization");
      headers.delete("content-length");
      const response = await handler(new Request(request.url, { method: "POST", headers, body: form.toString() })).catch((err: unknown) => {
        if (endpoint === "token" && heldRefusal(err)) return notNow();
        throw err;
      });
      if (before?.userId) {
        const [after] = await stores.authDb.select({ revoked: oauthRefreshToken.revoked }).from(oauthRefreshToken).where(eq(oauthRefreshToken.id, before.id));
        // A row gone was deleted by the plugin with its whole family when it was a revoked token presented again,
        // or when its grant is still open (the loser of two concurrent rotations); otherwise it went with its grant.
        if (!after && (before.revoked || (before.referenceId && (await grantOpen(stores, before.referenceId)))))
          await endFamily(stores, before.userId, before.clientId);
        else if (after && endpoint === "revoke" && response.ok && !before.revoked && after.revoked && before.referenceId) {
          await endGrant(stores, before.referenceId, "client", { type: "scheduler" });
        }
      }
      return answer(response);
    });
  };
}

/**
 * What the metadata says, and nothing else: the plugin's document lists what this server refuses
 * (introspection, confidential clients' `private_key_jwt`, DPoP), and Claude presents a second,
 * confidential client document when it sees `private_key_jwt`. Only public clients revoke here.
 */
const ADVERTISED = [
  "issuer",
  "authorization_endpoint",
  "token_endpoint",
  "revocation_endpoint",
  "scopes_supported",
  "response_types_supported",
  "response_modes_supported",
  "grant_types_supported",
  "token_endpoint_auth_methods_supported",
  "code_challenge_methods_supported",
  "authorization_response_iss_parameter_supported",
  "client_id_metadata_document_supported",
] as const;

/** The authorization server's metadata (RFC 8414), served at `/.well-known/oauth-authorization-server/api/auth`. */
export async function authServerMetadataResponse(auth: Parameters<typeof oauthProviderAuthServerMetadata>[0], request: Request): Promise<Response> {
  const plugin = await oauthProviderAuthServerMetadata(auth)(request);
  if (!plugin.ok) return plugin;
  const full = (await plugin.json()) as Record<string, unknown>;
  const metadata = Object.fromEntries(ADVERTISED.map((key) => [key, full[key]]));
  // Authorize is Dispand's own page (`connector/connect.ts`): the plugin's stays unserved.
  const authorization_endpoint = new URL("/connect/authorize", String(full.issuer)).href;
  return Response.json(
    { ...metadata, authorization_endpoint, revocation_endpoint_auth_methods_supported: ["none"] },
    { headers: { "cache-control": plugin.headers.get("cache-control") ?? "no-store" } },
  );
}
