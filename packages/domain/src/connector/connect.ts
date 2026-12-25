import { randomBytes } from "node:crypto";
import { and, eq, isNotNull, or } from "drizzle-orm";
import type { Auth } from "../auth.ts";
import { recordAudit } from "../audit/record.ts";
import { inScope, refusalOf } from "../db/scope.ts";
import { connectorGrants, harnesses, oauthClient, oauthConsent, organizationMembers, user, workspaceMembers } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import type { SecretBox } from "../secrets.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { authorize, listAuthorized } from "../workspace/authorize.ts";
import { heldRefusal } from "../workspace/gate.ts";
import type { GrantStores } from "./grants.ts";
import { clientLabel, KNOWN_LABELS, labelKind } from "./model.ts";
import { connecting } from "./provider.ts";

// Connecting an AI host: Dispand's own authorize step and consent. Authorize checks the request's
// shape and keeps it in a sealed cookie of its own, named by a random handle and scoped to
// `/connect`, for an hour; the browser goes to `/connect/<handle>`, so no URL carries the request.
// The consent page asks the plugin to verify it (the client's document fetched for the signed-in
// person, the redirect matched in it) and shows it. Connect, a same-origin POST, records the grant
// and has the plugin issue a code bound to it (`connecting`). The handle names the grant
// (`cg_<handle>`), so a request grants once.

/** Where the pending requests' cookies are sent, and nothing else. */
export const CONNECT_PATH = "/connect";
const COOKIE = "dispand_connect_";
/** How long a pending request lasts. */
const PENDING_S = 3600;
/** How many pending requests a browser keeps: the newest, so no page can grow the Cookie header without bound. */
export const KEPT = 3;
/** The longest `state`, client id and redirect URI kept. */
export const MAX_FIELD = 512;
const HANDLE = /^[A-Za-z0-9_-]{22}$/;

const traces = tracer("connector");
const steps = meter("connector").counter("dispand.connector.connect_steps", {
  description: "Connect steps by outcome: authorize kept or refused a request, the page's view, the press",
});
const made = meter("connector").counter("dispand.connector.grants_made", { description: "Connector grants made at the Connect press, by client label" });

/** An authorization request, as authorize checked it. */
type Pending = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope?: string;
  state?: string;
  /** When authorize kept it, in milliseconds. */
  at: number;
};

/** `value` when it is an address a client may have, or be sent back to: over https, with no fragment. */
export const httpsAddress = (value: string | null) => {
  if (!value || value.length > MAX_FIELD) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.hash ? value : undefined;
  } catch {
    return undefined;
  }
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A redirect the browser may be sent to: https, or http to a program on this computer; never another scheme. */
const backTo = (value: string | null) => {
  if (!value || value.length > MAX_FIELD || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)) ? value : undefined;
};

/**
 * The authorization request's shape, before anything is fetched: a code with PKCE S256 for this
 * install's `/mcp`, at most `offline_access`, a redirect over https or to loopback, every field once
 * and bounded. Whether the client and its redirect exist is the plugin's to say, at the consent page.
 */
export function parseAuthorize(url: URL, appUrl: string): Omit<Pending, "at"> | undefined {
  const params = url.searchParams;
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return undefined;
  const clientId = httpsAddress(params.get("client_id"));
  const redirectUri = backTo(params.get("redirect_uri"));
  const codeChallenge = params.get("code_challenge");
  const state = params.get("state") ?? undefined;
  const scope = params.get("scope") ?? undefined;
  if (
    params.get("response_type") !== "code" ||
    !clientId ||
    !redirectUri ||
    params.get("code_challenge_method") !== "S256" ||
    !codeChallenge ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(codeChallenge) ||
    params.get("resource") !== new URL("/mcp", appUrl).href ||
    (state !== undefined && state.length > MAX_FIELD) ||
    (scope !== undefined && scope !== "" && scope !== "offline_access")
  ) {
    return undefined;
  }
  return { clientId, redirectUri, codeChallenge, resource: params.get("resource")!, ...(scope ? { scope } : {}), ...(state !== undefined ? { state } : {}) };
}

const cookiesOf = (header: string | null) =>
  (header ?? "")
    .split(";")
    .map((part) => {
      const at = part.indexOf("=");
      return { name: part.slice(0, at).trim(), value: part.slice(at + 1).trim() };
    })
    .filter(({ name, value }) => name.startsWith(COOKIE) && value)
    .map(({ name, value }) => ({ handle: name.slice(COOKIE.length), value }));

const cookie = (appUrl: string, handle: string, value: string, maxAge: number) =>
  `${COOKIE}${handle}=${value}; Path=${CONNECT_PATH}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${appUrl.startsWith("https:") ? "; Secure" : ""}`;

/** The Set-Cookie that drops a pending request. */
export const dropPending = (appUrl: string, handle: string) => cookie(appUrl, handle, "", 0);

/** The pending request a handle names in this browser's cookies, if it is still fresh. */
function opened(secrets: SecretBox, cookieHeader: string | null, handle: string, now = Date.now()): Pending | undefined {
  if (!HANDLE.test(handle)) return undefined;
  const sealed = cookiesOf(cookieHeader).find((c) => c.handle === handle)?.value;
  if (!sealed) return undefined;
  try {
    const pending = JSON.parse(secrets.open(sealed, `connect:${handle}`)) as Pending;
    return now - pending.at < PENDING_S * 1000 ? pending : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Authorize: the request kept under a new handle, and the Set-Cookie headers that keep it and drop
 * all but the newest of the others. Undefined when the request's shape is wrong: the caller renders
 * the refusal on Dispand's own page, never at the client's redirect, as nothing about it is verified.
 */
export function beginConnect(app: { secrets: SecretBox; appUrl: string }, url: URL, cookieHeader: string | null) {
  const request = parseAuthorize(url, app.appUrl);
  steps.add(1, { "dispand.connector.step": "authorize", "dispand.result": request ? "kept" : "refused" });
  if (!request) return undefined;
  const now = Date.now();
  const handle = randomBytes(16).toString("base64url");
  const others = cookiesOf(cookieHeader)
    .map(({ handle: other }) => ({ handle: other, at: opened(app.secrets, cookieHeader, other, now)?.at ?? 0 }))
    .sort((a, b) => b.at - a.at);
  const sealed = app.secrets.seal(JSON.stringify({ ...request, at: now } satisfies Pending), `connect:${handle}`);
  return {
    handle,
    setCookies: [cookie(app.appUrl, handle, sealed, PENDING_S), ...others.slice(KEPT - 1).map((other) => dropPending(app.appUrl, other.handle))],
  };
}

type Verified = { kind: "ready"; signedQuery: string } | { kind: "refused"; url: string } | { kind: "broken" };

/**
 * The plugin's own authorize, for the signed-in person: it fetches the client's document and
 * matches the redirect in it. Ready, it gives the signed query its consent takes; past that
 * check, a refusal goes back to the client (with `iss`); before it, the request is broken and
 * nothing goes back.
 */
async function verify(auth: Auth, pending: Pending, headers: Headers): Promise<Verified> {
  const { at: _at, clientId, redirectUri, codeChallenge, ...rest } = pending;
  const query = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    ...rest,
  };
  const answer = await auth.api.oauth2Authorize({ query, body: {}, headers, asResponse: true });
  const location = answer.status === 302 ? answer.headers.get("location") : null;
  if (location?.startsWith(`${CONNECT_PATH}?`)) return { kind: "ready", signedQuery: location.slice(CONNECT_PATH.length + 1) };
  // Only an error goes back from here: a code is issued at Connect, bound to its grant, never at this check.
  const back = location?.startsWith(redirectUri) ? new URL(location) : undefined;
  if (back?.searchParams.has("error") && !back.searchParams.has("code")) return { kind: "refused", url: location! };
  return { kind: "broken" };
}

/** What the consent page shows for a pending request, for the request's browser. */
export type ConnectView =
  | { state: "lost" }
  | { state: "signIn"; client: string }
  | { state: "broken"; client: string }
  | { state: "refused"; url: string }
  | {
      state: "ready";
      client: string;
      /** Its document's `client_name`, for a client Dispand doesn't know: shown in quotes only. */
      calls?: string;
      known: boolean;
      redirectHost: string;
      loopback: boolean;
      workspaces: { workspaceId: string; name: string; manages: boolean; hasModel: boolean; managers: string[] }[];
    };

export type ConnectApp = GrantStores & { auth: Auth; secrets: SecretBox; appUrl: string };

/** The workspaces the person has a role in, each with whether it has a model yet and, for a member, who manages it. */
async function openable(app: ConnectApp, userId: string) {
  // An organization the install refuses offers nothing to connect.
  const mine = (await inScope({ userId }, () => listAuthorized(app.db, userId))).filter(({ organizationId }) => !refusalOf(app.db, organizationId));
  return Promise.all(
    mine.map(({ organizationId, workspaceId, name, role }) =>
      inScope({ userId, organizationId, workspaceId }, async () => {
        const [harness] = await app.db.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.workspaceId, workspaceId)).limit(1);
        const manages = role !== "member";
        // A member asks those who manage it: its managers and the organization's owners.
        const managers = manages
          ? []
          : (
              await app.db
                .selectDistinct({ name: user.name })
                .from(user)
                .leftJoin(
                  workspaceMembers,
                  and(eq(workspaceMembers.userId, user.id), eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, "manager")),
                )
                .leftJoin(
                  organizationMembers,
                  and(eq(organizationMembers.userId, user.id), eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.role, "owner")),
                )
                .where(or(isNotNull(workspaceMembers.userId), isNotNull(organizationMembers.userId)))
                .orderBy(user.name)
            ).map((m) => m.name);
        return { organizationId, workspaceId, name: name ?? "", manages, hasModel: !!harness, managers };
      }),
    ),
  );
}

/** The consent page's view of the request `handle` names in this browser. */
export async function describeConnect(app: ConnectApp, handle: string, headers: Headers): Promise<ConnectView> {
  const view = await describe(app, handle, headers);
  steps.add(1, { "dispand.connector.step": "view", "dispand.result": view.state });
  return view;
}

async function describe(app: ConnectApp, handle: string, headers: Headers): Promise<ConnectView> {
  const pending = opened(app.secrets, headers.get("cookie"), handle);
  if (!pending) return { state: "lost" };
  const client = clientLabel(pending.clientId);
  const session = await app.auth.api.getSession({ headers });
  if (!session) return { state: "signIn", client };
  const verified = await verify(app.auth, pending, headers);
  if (verified.kind === "broken") return { state: "broken", client };
  if (verified.kind === "refused") return { state: "refused", url: verified.url };
  const known = (KNOWN_LABELS as readonly string[]).includes(client);
  const [stored] = known ? [] : await app.authDb.select({ name: oauthClient.name }).from(oauthClient).where(eq(oauthClient.clientId, pending.clientId));
  const redirect = new URL(pending.redirectUri);
  return {
    state: "ready",
    client,
    ...(stored?.name ? { calls: stored.name } : {}),
    known,
    redirectHost: redirect.host,
    loopback: LOOPBACK.has(redirect.hostname),
    workspaces: (await openable(app, session.user.id)).map(({ organizationId: _o, ...w }) => w),
  };
}

/** What the press answers: where the browser goes next, or why it can't. */
export type PressResult = { url: string } | { refused: "origin" | "lost" | "signIn" | "broken" | "workspace" | "held" | "model" | "used" };

/**
 * The Connect or Cancel press, a same-origin POST from the consent page. Connect records the grant
 * (pending until its code is exchanged), with its `connector.granted` row, and has the plugin issue
 * a code bound to it; the plugin's consent record, which would let a later navigation skip this
 * page, is deleted. Cancel sends the client `access_denied`. Either way the handle's cookie goes.
 */
export async function pressConnect(app: ConnectApp, handle: string, headers: Headers, press: { workspaceId: string } | { cancel: true }): Promise<PressResult> {
  return inSpan(traces, "connector.connect", { "dispand.connector.step": "cancel" in press ? "cancel" : "connect" }, errorKind, async (span) => {
    const result = await press_(app, handle, headers, press);
    const outcome = "url" in result ? "ok" : result.refused;
    span.setAttribute("dispand.result", outcome);
    steps.add(1, { "dispand.connector.step": "cancel" in press ? "cancel" : "connect", "dispand.result": outcome });
    return result;
  });
}

async function press_(app: ConnectApp, handle: string, headers: Headers, press: { workspaceId: string } | { cancel: true }): Promise<PressResult> {
  if (headers.get("origin") !== new URL(app.appUrl).origin) return { refused: "origin" };
  const pending = opened(app.secrets, headers.get("cookie"), handle);
  if (!pending) return { refused: "lost" };
  const session = await app.auth.api.getSession({ headers });
  if (!session) return { refused: "signIn" };
  const verified = await verify(app.auth, pending, headers);
  if (verified.kind === "broken") return { refused: "broken" };
  if (verified.kind === "refused") return { url: verified.url };
  const consent = (accept: boolean) => app.auth.api.oauth2Consent({ body: { accept, oauth_query: verified.signedQuery }, headers }) as Promise<{ url: string }>;
  if ("cancel" in press) return { url: (await consent(false)).url };

  const userId = session.user.id;
  const place = (await openable(app, userId)).find((w) => w.workspaceId === press.workspaceId);
  if (!place) return { refused: "workspace" };
  if (!place.hasModel) return { refused: "model" };
  const { organizationId, workspaceId } = place;
  const label = clientLabel(pending.clientId);
  const grantId = `cg_${handle}`;
  const created = await inScope({ userId, organizationId, workspaceId }, () =>
    app.db.transaction(async (tx) => {
      // The role read in the transaction that writes.
      if (!(await authorize(tx, userId, organizationId, workspaceId))) return "workspace" as const;
      const [grant] = await tx
        .insert(connectorGrants)
        .values({ id: grantId, userId, organizationId, workspaceId, clientId: pending.clientId, label })
        .onConflictDoNothing()
        .returning({ id: connectorGrants.id });
      if (!grant) return "used" as const;
      await recordAudit(tx, {
        workspaceId,
        ownerId: userId,
        actor: { type: "user", userId },
        action: "connector.granted",
        resource: { type: "connector", id: grantId },
        details: { clientLabel: label },
      });
      return "made" as const;
    }),
  ).catch((err: unknown) => {
    if (heldRefusal(err)) return "held" as const;
    throw err;
  });
  if (created !== "made") return { refused: created };
  made.add(1, { "dispand.connector.client": labelKind(label) });
  const { url } = await connecting.run({ grantId }, () => consent(true));
  await app.authDb.delete(oauthConsent).where(eq(oauthConsent.referenceId, grantId));
  return { url };
}
