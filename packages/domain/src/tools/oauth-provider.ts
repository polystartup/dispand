import { randomBytes } from "node:crypto";
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { isLoopback } from "../harnesses/model.ts";
import { ToolError } from "./errors.ts";
import { GOOGLE_ISSUER, MICROSOFT_ISSUER } from "./provided.ts";
import { countOAuth, emptyState, newSignIn } from "./oauth-store.ts";
import { rememberSecret } from "../telemetry/index.ts";

/**
 * What Dispand keeps of a tool's OAuth sign-in, sealed whole (`tools/oauth.ts`). Client
 * information and tokens are kept per authorization server (its `issuer`), as the SDK hands them.
 */
export type OAuthState = {
  issuers: Record<string, { client?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens }>;
  /** The issuer of the tokens saved last: the transport's per-request read names none. */
  current?: string;
  /** Which sign-in this is: another id once one is made, or ends (`newSignIn`). Absent before the first, and on one made before they had ids. */
  signIn?: string;
  discovery?: OAuthDiscoveryState;
  /**
   * The client the owner entered, for a server that supports neither metadata documents nor
   * registration; bound to the issuer it was first used with, and never sent to another.
   */
  entered?: { client_id: string; client_secret?: string; issuer?: string };
  /** The id of the install's provided client the tokens were obtained with (`ProvidedClient`), never its secret: refreshes use it, or none. */
  provided?: string;
  /** The flow under way: its `state`, PKCE verifier and the discovery made for it, until it expires. */
  /** `userId`: who started the flow; only they may finish it. `runId`: their conversation it started from (a setup card), which the callback returns to. */
  /** `provided`: the id of the install's provided client the flow was started with, which alone may finish it. */
  pending?: { state: string; verifier?: string; discovery?: OAuthDiscoveryState; expiresAt: number; userId?: string; runId?: string; provided?: string };
  /** Whose account it is, where its server or provider says so (`accountOf`, `accountAt`): told apart from another as its person signs in again. */
  account?: string;
  /** A person's own sign-in only, made again in place of one: whether what they allowed on that one was kept (the same account, confirmed) or ended. */
  renewed?: "kept" | "ended";
  /** A person's own sign-in only: why their last sign-in or listing failed (`stored`), theirs to read, until one works. */
  failed?: string;
};

/**
 * The account an ID token names, by its issuer and subject; undefined where the server gave none. Its signature isn't checked: it came from
 * the token endpoint itself (OpenID Connect Core, 3.1.3.7), and is only compared with the one before.
 */
export function accountOf(idToken: string | undefined): string | undefined {
  try {
    const { iss, sub } = JSON.parse(Buffer.from(idToken!.split(".")[1]!, "base64url").toString()) as { iss?: unknown; sub?: unknown };
    return typeof iss === "string" && typeof sub === "string" ? JSON.stringify([iss, sub]) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads and changes a tool's sealed state; `change` runs on the row locked, so two connections never lose a write. */
export type OAuthStore = {
  /** The tool's id: refreshes of one tool run one at a time. */
  key: string;
  /** A person's own sign-in: whose account it is gets compared as they sign in again. */
  person?: true;
  /** None once the sign-in it is bound to ended, or another was made, or its tool moved (`oauthStore`). */
  read(): Promise<OAuthState | undefined>;
  /** Whether it was changed: not for a tool that moved or was signed in otherwise since (`oauthStore`). */
  change(edit: (state: OAuthState) => void): Promise<boolean>;
  /**
   * Writes that a refresh goes, before the provider is asked for tokens (`openCall`), and returns what says it is over:
   * refused while the tool's workspace is held, as what they came to couldn't be kept.
   */
  claim(): Promise<() => Promise<void>>;
  /** The tool's grant stopped working: its owner signs in again (`oauth_status = reauthorize`). */
  reauthorize(): Promise<unknown>;
};

/**
 * `authorize`: Connect or Re-authorize from the tool's page (fresh discovery, no tokens, the flow
 * recorded for the callback). `finish`: the callback, with the flow it consumed. `use`: a listing
 * or a call, which may refresh the tokens but never starts a flow.
 */
/** What a sign-in asks for, where a catalog entry says: these scopes, and these parameters added to the authorization request. */
export type OAuthRequest = { scopes: string[]; params: Record<string, string> };

/** `authorize` with a `request`: its scopes in place of the server's whole list, its parameters on the authorization URL. */
export type OAuthMode = { kind: "authorize"; request?: OAuthRequest } | { kind: "finish"; pending: NonNullable<OAuthState["pending"]> } | { kind: "use" };

/** A listing or call needs its owner to sign in again; the tool is marked so before this is thrown. */
export class ReauthorizeError extends ToolError {
  override name = "ReauthorizeError";
}

/**
 * The refresh under way per tool, in this process. A refresh token is used once (rotation), and a
 * server that sees one used twice may revoke the whole grant: two connections whose token expired
 * together refresh one after the other, the second with the token the first saved.
 */
const refreshes = new Map<string, Promise<void>>();

/**
 * Held around each refresh of a tool (its id), after this process's own turn: resolves once the
 * tool's lock is held, with the function that gives it back. A process that embeds Dispand sets
 * one when other processes refresh the same tools, so they too refresh one after the other. The
 * release is called once and must neither throw nor reject: a lock whose release can fail (over a
 * network) handles that failure itself.
 */
export type RefreshLock = (key: string) => Promise<() => void>;

let refreshLock: RefreshLock | undefined;

/** Sets the lock every later refresh of this process holds, or none (`undefined`): its own turn only. */
export function setRefreshLock(lock: RefreshLock | undefined): void {
  refreshLock = lock;
}

/** Waits for the refresh under way of the sign-in `key` (`OAuthStore.key`), if any, and holds its turn; the function returned gives it back. */
export async function refreshTurn(key: string): Promise<() => void> {
  const before = refreshes.get(key);
  let done!: () => void;
  const mine = new Promise<void>((resolve) => (done = resolve));
  const queued = (before ?? Promise.resolve()).then(() => mine);
  refreshes.set(key, queued);
  await before;
  const giveBack = () => {
    done();
    if (refreshes.get(key) === queued) refreshes.delete(key);
  };
  if (!refreshLock) return giveBack;
  // A lock that fails gives the turn back: the tool's next refresh still runs.
  let unlock: () => void;
  try {
    unlock = await refreshLock(key);
  } catch (err) {
    giveBack();
    throw err;
  }
  return () => {
    try {
      unlock();
    } finally {
      giveBack();
    }
  };
}

/** `turn`, once what the refresh gets can be kept (`OAuthStore.claim`): a used-up token with no successor is a sign-in lost. */
async function claimedTurn(store: OAuthStore): Promise<() => void> {
  const giveBack = await refreshTurn(store.key);
  try {
    const close = await store.claim();
    return () => {
      void close();
      giveBack();
    };
  } catch (err) {
    giveBack();
    throw err;
  }
}

/** How long an ended connection keeps its turn for a refresh already sent. */
export const REFRESH_LIMIT_MS = 30_000;

/** One connection's turn to refresh its tool, held from the SDK's token read until the refresh saves or fails, or the connection ends. */
function connectionTurn(store: OAuthStore) {
  let held: (() => void) | undefined;
  /** Whether the refresh was sent, and neither saved nor failed yet: the server may have used up the token. */
  let sent = false;
  let ended = false;
  const release = () => {
    held?.();
    held = undefined;
    sent = false;
  };
  return {
    release,
    ended: () => ended,
    /** Waits for the turn; one that comes after the connection ended is given back at once, and that SDK attempt stops there. */
    async take() {
      if (held) return;
      const mine = await claimedTurn(store);
      if (ended) {
        mine();
        throw new ToolError("tools.fail.callEnded");
      }
      held = mine;
    },
    /** The connection's fetch, which follows its refresh: never sent once the connection ended, over when it fails or its tokens are saved. */
    refreshing:
      (inner: typeof fetch): typeof fetch =>
      async (input, init) => {
        if (!(init?.body instanceof URLSearchParams) || init.body.get("grant_type") !== "refresh_token") return inner(input, init);
        if (ended) throw new ToolError("tools.fail.callEnded");
        sent = true;
        let renewed = false;
        try {
          const response = await inner(input, init);
          const answer = response.clone().json() as Promise<{ access_token?: unknown } | null>;
          const body = await answer.catch(() => null);
          renewed = response.ok && typeof body?.access_token === "string";
          return response;
        } finally {
          if (!renewed) {
            sent = false;
            if (ended) release();
          }
        }
      },
    /**
     * The connection ended: its turn is given back, but after the refresh it sent, if any
     * (`REFRESH_LIMIT_MS` at most): a waiter would send the same token.
     */
    end() {
      ended = true;
      if (sent) setTimeout(release, REFRESH_LIMIT_MS).unref();
      else release();
    },
  };
}

/** Refreshes under way or waiting, all tools together (tests). */
export const refreshTurns = () => refreshes.size;

/** How long a started flow stays valid. */
export const FLOW_TTL_MS = 10 * 60_000;

export const CALLBACK_PATH = "/oauth/callback";
export const CLIENT_DOCUMENT_PATH = "/oauth/metadata";

/** Dispand's client id where an authorization server takes a metadata document's URL. */
export const clientDocumentUrl = (appUrl: string) => new URL(CLIENT_DOCUMENT_PATH, appUrl).href;

/** The client Dispand presents to an authorization server: what its metadata document says, and what it registers. */
export function clientMetadata(appUrl: string): OAuthClientMetadata & { redirect_uris: [string] } {
  return {
    client_name: "Dispand",
    redirect_uris: [new URL(CALLBACK_PATH, appUrl).href],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * Whether an address of a sign-in may be used: https, or plain http to this machine, as for a
 * tool's URL with credentials; elsewhere an observer could read or change what goes there. The
 * flow's requests check it in `httpsOnly`; the authorization endpoint, where the browser goes
 * instead (the owner's sign-in page), in `redirectToAuthorization`.
 */
export const secureAddress = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url));

/** The authorization URL the browser is sent to, refused unless it is a secure address. */
function authorizationUrl(url: URL): URL {
  if (!secureAddress(url)) throw new ToolError("tools.fail.notHttps", { host: url.host });
  return new URL(url);
}

/**
 * An OAuth client an install's operator provides for a vendor (`<prefix>_OAUTH_CLIENT_ID` and `_SECRET`,
 * `PROVIDED_CLIENTS` in `catalog.ts`): the client of that vendor's catalog entries when the workspace
 * entered none. The connector hands it only to a connection to such an entry's address (`providedClass`),
 * with the vendor's issuer, and the provider only to that issuer, checked as the SDK asks for it; never
 * saved in a tool's state.
 */
export type ProvidedClient = { client_id: string; client_secret: string };

/** A provided client with the issuer of its vendor, the only one it goes to. */
export type BoundClient = ProvidedClient & { issuer: string };

export { GOOGLE_ISSUER, MICROSOFT_ISSUER };

/** The address of the catalog's Gmail server (`catalog.ts`). */
export const GMAIL_URL = "https://gmailmcp.googleapis.com/mcp/v1";

/** The address of the catalog's Microsoft mail entry: Microsoft Graph for the signed-in person, served in process (`graph-mail.ts`). */
export const GRAPH_URL = "https://graph.microsoft.com/v1.0/me";

/**
 * Microsoft's sign-in, fixed here rather than discovered: Graph publishes no resource metadata, and
 * the `common` metadata names a per-tenant issuer (`{tenantid}`) no token response matches. Nothing
 * of it is fetched. Its metadata says nothing of PKCE, which Microsoft supports; the form post is the
 * client authentication it documents.
 */
export const MICROSOFT_DISCOVERY: OAuthDiscoveryState = {
  authorizationServerUrl: MICROSOFT_ISSUER,
  resourceMetadata: { resource: GRAPH_URL, authorization_servers: [MICROSOFT_ISSUER] },
  authorizationServerMetadata: {
    issuer: MICROSOFT_ISSUER,
    authorization_endpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token_endpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_post"],
  },
};

/** Where a provider, which gives no ID token without another scope, says whose account a token is for, and where in its answer. */
type AccountAt = { url: string; path: readonly string[] };

/**
 * The catalog's sign-ins an install may provide a client for: each entry at its exact address, the one issuer its client goes to, and
 * what the scopes it asks for already let it read of the account (`AccountAt`): the calendar's can't read `/me`, only whose calendar it is.
 */
const PROVIDED_FOR = {
  gmail: { url: GMAIL_URL, issuer: GOOGLE_ISSUER, account: { url: "https://gmail.googleapis.com/gmail/v1/users/me/profile", path: ["emailAddress"] } },
  "microsoft-mail": { url: GRAPH_URL, issuer: MICROSOFT_ISSUER, account: { url: `${GRAPH_URL}?$select=id`, path: ["id"] } },
  "microsoft-calendar": { url: GRAPH_URL, issuer: MICROSOFT_ISSUER, account: { url: `${GRAPH_URL}/calendar?$select=owner`, path: ["owner", "address"] } },
} as const;

/** Which provided client a tool's sign-in is offered: the catalog's entry at its address, exactly; a custom tool, or one moved elsewhere, none. */
export function providedKind(tool: { catalogId?: string | null; url: string | null }): keyof typeof PROVIDED_FOR | undefined {
  const id = tool.catalogId as keyof typeof PROVIDED_FOR | undefined;
  return id && Object.hasOwn(PROVIDED_FOR, id) && PROVIDED_FOR[id].url === tool.url ? id : undefined;
}

/** Where the provider of a catalog entry at its address says whose account it is; none for any other tool, whose server may give an ID token. */
export function accountAt(tool: { catalogId?: string | null; url: string | null }): AccountAt | undefined {
  const kind = providedKind(tool);
  return kind && PROVIDED_FOR[kind].account;
}

/** The issuer an entry's provided client is bound to. */
export const providedIssuer = (kind: keyof typeof PROVIDED_FOR) => PROVIDED_FOR[kind].issuer;

/** The catalog's Microsoft entries at their address sign in at Microsoft's fixed endpoints, whatever client they use; any other tool discovers. */
export function fixedDiscovery(tool: { catalogId?: string | null; url: string | null }) {
  const kind = providedKind(tool);
  return kind && providedIssuer(kind) === MICROSOFT_ISSUER ? MICROSOFT_DISCOVERY : undefined;
}

/** The issuer of the tokens saved last, or the one an SDK call names. */
const issuerOf = (state: OAuthState, ctx?: OAuthClientInformationContext) => ctx?.issuer ?? state.current;

/** Every secret of the state, which the server may send back: tokens and client secrets. */
export function stateSecrets(state: OAuthState): string[] {
  const found = [state.entered?.client_secret];
  for (const { client, tokens } of Object.values(state.issuers)) found.push(client?.client_secret, tokens?.access_token, tokens?.refresh_token);
  return found.filter((s): s is string => typeof s === "string" && s.length > 0);
}

/**
 * Drops what the authorization server refused (`scope`, the SDK's). Of the tokens, only those that were `refused`: another
 * connection may have refreshed meanwhile (rotation), and a callback whose code is refused used none of them.
 */
function discard(
  state: OAuthState,
  scope: Parameters<NonNullable<OAuthClientProvider["invalidateCredentials"]>>[0],
  refused: (tokens: StoredOAuthTokens) => boolean,
): void {
  const entry = state.issuers[state.current ?? ""];
  if ((scope === "all" || scope === "tokens") && entry?.tokens && refused(entry.tokens)) delete entry.tokens;
  if (scope === "all" || scope === "client") for (const each of Object.values(state.issuers)) delete each.client;
  if (scope === "all" || scope === "discovery") delete state.discovery;
}

/**
 * The provided client, for a tool with no entered client: to its vendor's issuer only. A sign-in
 * starts with it; a callback finishes with it only when its flow started with this one; a refresh
 * uses it only when the tokens were obtained with this one, and otherwise the tool asks to sign in
 * again (the setting was changed or removed since). Stamped with its issuer, so the SDK neither
 * saves it nor sends it to another (SEP-2352).
 */
/** A sign-in's authorization URL and the flow to record, once the SDK handed it; `provided`: the install's client it started with. */
function startedFlow(flow: { state?: string; verifier?: string; discovery?: OAuthDiscoveryState; url?: URL }, provided: string | undefined) {
  if (!flow.url || !flow.state) return undefined;
  const pending = { state: flow.state, verifier: flow.verifier, discovery: flow.discovery, expiresAt: Date.now() + FLOW_TTL_MS, provided };
  return { url: flow.url, pending };
}

/** Redacted from what the server sends back, and from telemetry, as a secret opened from the box is. */
function redactProvided(provided: ProvidedClient, secrets: Set<string>) {
  secrets.add(provided.client_secret);
  rememberSecret(provided.client_secret);
}

async function providedFor(
  store: OAuthStore,
  mode: OAuthMode,
  provided: BoundClient | undefined,
  state: OAuthState,
  ctx: OAuthClientInformationContext | undefined,
) {
  if (mode.kind === "use" && state.provided !== undefined && state.provided !== provided?.client_id) {
    countOAuth("refresh", "reauthorize");
    await store.reauthorize();
    throw new ReauthorizeError("tools.fail.reauthorize");
  }
  if (!provided || !ctx) return undefined;
  const fits = mode.kind === "authorize" || (mode.kind === "finish" ? mode.pending.provided : state.provided) === provided.client_id;
  if (!fits) return undefined;
  // Tokens obtained from its issuer never go to another authorization server the server names later.
  if (ctx.issuer.replace(/\/$/, "") !== provided.issuer) {
    if (mode.kind === "use") throw new ToolError("tools.fail.otherAuthServer");
    return undefined;
  }
  return { client_id: provided.client_id, client_secret: provided.client_secret, issuer: ctx.issuer };
}

/**
 * The SDK's `OAuthClientProvider` over a tool's sealed state. The SDK runs discovery, the client
 * metadata document or registration, PKCE, the resource indicator, the issuer checks and the
 * refresh; this only keeps what it hands over. `secrets` collects every token and client secret
 * it read or saved, so what the server sends back is redacted of them.
 */
/** `provided`: the install's client, bound to its issuer. `fixed`: a sign-in whose authorization server is fixed (`fixedDiscovery`), never discovered, with no resource indicator. */
/** `account`: asks whose account a sign-in's access token is for, in place of its ID token (`accountAt`); it never rejects. */
export type ProviderOptions = { provided?: BoundClient; fixed?: OAuthDiscoveryState; account?: (accessToken: string) => Promise<string | undefined> };

export function createOAuthProvider(
  store: OAuthStore,
  mode: OAuthMode,
  appUrl: string,
  secrets: Set<string>,
  { provided, fixed, account: askAccount }: ProviderOptions = {},
) {
  const request = mode.kind === "authorize" ? mode.request : undefined;
  // An entry with no scope to ask for (the server decides) registers none, rather than an empty one.
  const metadata = { ...clientMetadata(appUrl), ...(request?.scopes.length ? { scope: request.scopes.join(" ") } : {}) };
  // The SDK refuses a metadata document's URL that isn't https: it registers instead (development).
  const documentUrl = new URL(appUrl).protocol === "https:" ? clientDocumentUrl(appUrl) : undefined;
  const keep = (tokens: StoredOAuthTokens | undefined) => {
    if (tokens?.access_token) secrets.add(tokens.access_token);
    if (tokens?.refresh_token) secrets.add(tokens.refresh_token);
    return tokens;
  };
  /** The refresh token this connection read, so it only discards tokens no other connection replaced since. */
  let used: string | undefined;
  /** Authorize only: the flow, recorded once the SDK hands the authorization URL. */
  const flow: { state?: string; verifier?: string; discovery?: OAuthDiscoveryState; url?: URL } = {};
  /** Whether this connection handed the provided client: the tokens it saves were obtained with it. */
  let handed = false;
  if (provided) redactProvided(provided, secrets);
  let discovered = fixed !== undefined;
  let client = false;
  const own = connectionTurn(store);
  /** What the store holds. A listing or call whose sign-in is gone stops here: it never goes on without a token, nor with another's. */
  const read = async () => {
    const state = await store.read();
    if (state) return state;
    if (mode.kind === "use") throw new ToolError("tools.fail.signInEnded");
    return emptyState();
  };

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return metadata.redirect_uris[0];
    },
    ...(documentUrl ? { clientMetadataUrl: documentUrl } : {}),
    get clientMetadata() {
      return metadata;
    },
    state() {
      flow.state = randomBytes(32).toString("base64url");
      return flow.state;
    },
    async clientInformation(ctx) {
      const state = await read();
      const issuer = issuerOf(state, ctx);
      const { entered } = state;
      if (entered) {
        client = true;
        // Entered for one authorization server: its secret never goes to another the server names later.
        if (entered.issuer && issuer && entered.issuer !== issuer) {
          throw new ToolError("tools.fail.otherAuthServer");
        }
        if (entered.client_secret) secrets.add(entered.client_secret);
        if (entered.issuer || !ctx) return entered;
        // First use: bound to this issuer now, and handed stamped so the SDK's issuer check applies (SEP-2352).
        await store.change((state) => {
          if (state.entered?.client_id === entered.client_id) state.entered.issuer ??= ctx.issuer;
        });
        return { ...entered, issuer: ctx.issuer };
      }
      const use = await providedFor(store, mode, provided, state, ctx);
      if (use) client = handed = true;
      if (use) return use;
      const info = state.issuers[issuer ?? ""]?.client;
      if (info) client = true;
      if (info?.client_secret) secrets.add(info.client_secret);
      return info;
    },
    async saveClientInformation(info, ctx) {
      client = true;
      // The provided client is the install's: never kept in a tool's state, where it would outlive the setting.
      if (provided && info.client_id === provided.client_id) return;
      if (info.client_secret) secrets.add(info.client_secret);
      await store.change((state) => {
        const issuer = issuerOf(state, ctx);
        if (!issuer) return;
        // The entered client stays the owner's: it is bound to the issuer it is first used with.
        if (state.entered?.client_id === info.client_id) {
          state.entered.issuer ??= issuer;
          return;
        }
        state.issuers[issuer] = { ...state.issuers[issuer], client: info };
      });
    },
    async tokens(ctx) {
      // Connect and Re-authorize start over: no stored token is sent or refreshed.
      if (mode.kind === "authorize") return undefined;
      // With `ctx`, the SDK is about to refresh: after any refresh under way, with what it saved.
      if (ctx && mode.kind === "use") await own.take();
      const state = await read();
      const tokens = keep(state.issuers[issuerOf(state, ctx) ?? ""]?.tokens);
      used = tokens?.refresh_token;
      return tokens;
    },
    async saveTokens(tokens, ctx) {
      keep(tokens);
      if (mode.kind === "use") countOAuth("refresh", "ok");
      used = tokens.refresh_token;
      // Before the write, which holds the row; a refresh never asks: its account is the one signed in to.
      const account = mode.kind === "finish" ? await (askAccount ? askAccount(tokens.access_token) : accountOf(tokens.id_token)) : undefined;
      const saved = store.change((state) => {
        const issuer = issuerOf(state, ctx) ?? tokens.issuer;
        // A callback whose deadline passed was told as failed: it connects nothing. A refresh always saves, as its token is used up.
        if (!issuer || (own.ended() && mode.kind === "finish")) return;
        state.issuers[issuer] = { ...state.issuers[issuer], tokens };
        state.current = issuer;
        if (mode.kind !== "finish") return;
        newSignIn(state);
        state.account = account;
        // Which client obtained them: refreshes use that one, or the tool asks to sign in again.
        state.provided = handed ? provided!.client_id : undefined;
        if (mode.pending.discovery) state.discovery = mode.pending.discovery;
      });
      await saved.finally(own.release);
    },
    async redirectToAuthorization(url) {
      own.release();
      if (mode.kind === "authorize") {
        flow.url = authorizationUrl(url);
        for (const [name, value] of Object.entries(request?.params ?? {})) flow.url.searchParams.set(name, value);
        return;
      }
      if (mode.kind === "use") {
        // The SDK got here because no token works: refresh refused (its tokens discarded), or none to refresh with.
        const state = await read();
        const tokens = state.issuers[state.current ?? ""]?.tokens;
        if (!tokens?.refresh_token) {
          countOAuth("refresh", "reauthorize");
          await store.reauthorize();
          throw new ReauthorizeError("tools.fail.reauthorize");
        }
      }
      if (mode.kind === "use") countOAuth("refresh", "failed");
      throw new ToolError("tools.fail.renewFailed");
    },
    saveCodeVerifier(verifier) {
      if (mode.kind === "authorize") flow.verifier = verifier;
    },
    codeVerifier() {
      if (mode.kind !== "finish" || !mode.pending.verifier) throw new ToolError("tools.fail.noSignIn");
      return mode.pending.verifier;
    },
    ...(fixed ? { validateResourceURL: async () => undefined } : {}), // Microsoft's token endpoint refuses a `resource` parameter.
    async saveDiscoveryState(discovery) {
      discovered = true;
      if (fixed) return;
      if (mode.kind === "authorize") flow.discovery = discovery;
      else if (mode.kind === "use") {
        await store.change((state) => {
          state.discovery = discovery;
        });
      }
    },
    async discoveryState() {
      if (fixed) return fixed;
      if (mode.kind === "authorize") return undefined;
      if (mode.kind === "finish") return mode.pending.discovery;
      return (await read()).discovery;
    },
    async invalidateCredentials(scope) {
      await store.change((state) => discard(state, scope, (tokens) => mode.kind === "use" && tokens.refresh_token === used));
    },
  };

  return {
    provider,
    /** Authorize only: the authorization URL and the flow to record, once the SDK handed it. */
    started: () => startedFlow(flow, handed ? provided?.client_id : undefined),
    /** Discovery succeeded but no client could be had: the server supports neither metadata documents nor registration. */
    needsClient: () => discovered && !client,
    refreshing: own.refreshing,
    /** The connection ended (`connectionTurn`). */
    release: () => own.end(),
  };
}
