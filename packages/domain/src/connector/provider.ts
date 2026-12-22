import { AsyncLocalStorage } from "node:async_hooks";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { oauthProvider } from "@better-auth/oauth-provider";
import { getSessionFromCtx } from "better-auth/api";

// Dispand's authorization server for AI hosts: Better Auth's OAuth provider plugin, with clients
// known only by their Client ID Metadata Document (CIMD). It issues the connector tokens `/mcp`
// checks (`grants.ts`): opaque `dc_` access tokens for one hour and rotating `dcr_` refresh tokens,
// bound to `/mcp`, each naming the grant a Connect press made (`connecting`). Nobody may create,
// change or list clients; only `authorization_code` and `refresh_token`, with `offline_access`.

/** A connector access token's lifetime. */
export const ACCESS_TTL_S = 3600;
/** How long a rotated-out refresh token presented again still gets the same new pair (Claude may retry a slow refresh). */
export const REFRESH_REUSE_S = 60;
/** A code's lifetime: a grant whose code went unexchanged that long ends (`sweepGrants`). */
export const CODE_TTL_S = 600;
export const ACCESS_PREFIX = "dc_";
export const REFRESH_PREFIX = "dcr_";

/** The grant a Connect press is binding: the plugin copies it onto the code and onto every token. */
export const connecting = new AsyncLocalStorage<{ grantId: string }>();

/**
 * Whether a client's document may be fetched: never on the install's own host, and only for a
 * signed-in person or a client already stored, which only a signed-in person's consent makes. An
 * anonymous request naming an unknown client fetches nothing. The plugin's Node transport refuses
 * private and reserved addresses on its own, and follows no redirect.
 */
async function documentAllowed(appUrl: string, clientIdUrl: string, ctx: Parameters<typeof getSessionFromCtx>[0]): Promise<boolean> {
  if (new URL(clientIdUrl).hostname === new URL(appUrl).hostname) return false;
  if (await getSessionFromCtx(ctx)) return true;
  return !!(await ctx.context.adapter.findOne({ model: "oauthClient", where: [{ field: "clientId", value: clientIdUrl }] }));
}

export type ProviderOptions = {
  /** The install's own URL (`BETTER_AUTH_URL`): the resource is its `/mcp`. */
  appUrl: string;
  /** Tests only: how client documents are fetched instead of the plugin's Node transport. */
  fetchClientDocument?: typeof fetchClientMetadataResource;
};

/** The plugins `createAuth` adds for connected mode. */
export function connectorPlugins({ appUrl, fetchClientDocument = fetchClientMetadataResource }: ProviderOptions) {
  const resource = new URL("/mcp", appUrl).href;
  const provider = oauthProvider({
    // Consent is Dispand's own page; a visitor signs in there first.
    loginPage: "/login",
    consentPage: "/connect",
    postLogin: { page: "/connect", shouldRedirect: () => false, consentReferenceId: () => connecting.getStore()?.grantId },
    clientPrivileges: () => false,
    allowDynamicClientRegistration: false,
    allowUnauthenticatedClientRegistration: false,
    grantTypes: ["authorization_code", "refresh_token"],
    scopes: ["offline_access"],
    advertisedMetadata: { scopes_supported: ["offline_access"], claims_supported: [], token_endpoint_auth_methods_supported: ["none"] },
    disableJwtPlugin: true,
    resources: [resource],
    clientRegistrationDefaultResources: [resource],
    prefix: { opaqueAccessToken: ACCESS_PREFIX, refreshToken: REFRESH_PREFIX },
    accessTokenExpiresIn: ACCESS_TTL_S,
    refreshTokenReuseInterval: REFRESH_REUSE_S,
    codeExpiresIn: CODE_TTL_S,
  });
  return [
    // The plugin resumes a signed authorization from any route whose body carries `oauth_query` (its before
    // hook) and after any sign-in (its after hook). Dispand reads that query at its consent only.
    {
      ...provider,
      hooks: {
        before: provider.hooks.before.map((hook) => ({
          ...hook,
          matcher: (ctx: Parameters<typeof hook.matcher>[0]) => ctx.path === "/oauth2/consent" && !!(hook.matcher(ctx) as unknown),
        })),
        after: [],
      },
    },
    cimd({
      fetchClientMetadataResource: fetchClientDocument,
      metadataProfile: "mcp-2026-07-28",
      isMetadataDocumentUrlAllowed: (clientIdUrl, ctx) => documentAllowed(appUrl, clientIdUrl, ctx),
    }),
  ];
}
