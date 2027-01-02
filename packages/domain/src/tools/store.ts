import { ORPCError } from "@orpc/server";
import { IMAP_ENTRY, MAIL_SCHEME, parseMailUrl } from "./mail/address.ts";
import { openAccount } from "./access.ts";
import type { Caller } from "../access/check.ts";
import { isRestricted } from "../access/settings.ts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAgentUpdated } from "../agents/audit.ts";
import { askAgain, endUnlistedRuns } from "../agents/tool-ask.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { type Holder } from "../agents/usage.ts";
import type { Db, Tx } from "../db/client.ts";
import { posix } from "node:path";
import { OPEN_WORLD_PROTOCOL, PluginServer } from "@dispand/runner-protocol";
import { pluginFiles, plugins, runners, type SignInMode, tools as toolsTable, toolSignIns, user } from "../db/schema.ts";
import { holdPlugin, recordCreated } from "../plugins/created.ts";
import type { PluginComponents } from "../plugins/read-plugin.ts";
import { runnerTarget } from "../plugins/runner-servers.ts";
import { isLoopback } from "../harnesses/model.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import type { Engine } from "../engine/engine.ts";
import { emitLog } from "../telemetry/index.ts";
import { type Message, message, plainText, say, stored, type MessageKey, type MessageValues } from "../messages/index.ts";
import { covers, ownWork } from "../runners/grants.ts";
import { type RunnerHub, RunnerRequestFailed } from "../runners/hub.ts";
import { secretAad, type SecretBox, SecretError } from "../secrets.ts";
import { canonicalHash } from "../platform/approvals.ts";
import { hasRole, roleIn } from "../workspace/authorize.ts";
import { can } from "../workspace/permissions.ts";
import { workspaceRefusal } from "../workspace/gate.ts";
import { workspacePeopleRows } from "../workspace/people.ts";
import { catalogEntry, oauthStatusOf, type ProvidesClient, signInOf } from "./catalog.ts";
import { signInAsked, ToolError, type ToolAction, type ToolAuth, type ToolConnector, type ToolTarget, type ToolTransport } from "./mcp.ts";
import { type OAuthStore, ReauthorizeError, secureAddress } from "./oauth-provider.ts";
import { endSignIns, NO_GRANT, oauthStore, openState, ownKey, personStore, signInMark, UNOPENED } from "./oauth-store.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import type { NoSignIn, SignIn } from "./sign-in-for.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { withServed } from "../git/actions.ts";

export type Row = typeof toolsTable.$inferSelect;

/**
 * Where a tool's header `name` is sealed: its AAD names the row, the header and the origin of the
 * tool's `url`, so a header opens only while the tool calls the origin it was entered for. A secret
 * URL's template has the filled URL's origin (a setting goes only in its path or query).
 */
export const headerAad = (toolId: string, name: string, url: string) => secretAad("tools", toolId, `header:${name}`, originOf(url));
/** Where a tool's secret URL is sealed. */
export const urlAad = (toolId: string) => secretAad("tools", toolId, "url");
/** Where a person's own mailbox on a tool is sealed (`tool_sign_ins.settings_sealed`), from its key (`ownKey`): it opens from no one else's row. */
export const mailboxAad = (key: string) => secretAad("tool_sign_ins", key, "settings");
/** A person's own mailbox on a tool of private mailboxes: its address, and the headers it signs in with. */
export type Mailbox = { url: string; headers: Record<string, string> };
export const sealMailbox = (secrets: SecretBox, toolId: string, userId: string, mailbox: Mailbox) =>
  secrets.seal(JSON.stringify(mailbox), mailboxAad(ownKey(toolId, userId)));
export const openMailbox = (secrets: SecretBox, toolId: string, userId: string, sealed: string) =>
  JSON.parse(secrets.open(sealed, mailboxAad(ownKey(toolId, userId)))) as Mailbox;

export const MAX_HEADERS = 20;

/**
 * A URL's origin (scheme, host, port); empty for what isn't a URL. A template's `${VAR}` in the path or query doesn't change it.
 * An address without one (`mail+imap://…`, whose origin is "null") is the whole of it: its IMAP and SMTP servers both.
 */
export const originOf = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed) return "";
  return parsed.origin === "null" ? parsed.href : parsed.origin;
};

export const Name = z.string().trim().min(1).max(100);
export const Url = z.url({ protocol: /^https?$/ }).max(2000);
// RFC 9110 token; stored in lower case (header names are case-insensitive).
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
// No control characters but tab: a value is one header line.
export const oneLine = (v: string) => [...v].every((c) => c === "\t" || (c >= " " && c !== "\u007f"));
export const HeaderValue = z
  .string()
  .trim()
  .max(4000)
  .refine(oneLine, "tools.headerOneLine" satisfies MessageKey);
/** Header name → value. On update, "" removes the header and an absent name keeps it. */
export const Headers = z
  .record(z.string().regex(HEADER_NAME), HeaderValue)
  .refine((h) => Object.keys(h).length <= MAX_HEADERS, "tools.headersMax" satisfies MessageKey);

/** The key of a holder's message when the tool stays on its runner. */
export const STAYS: Record<Holder["key"], MessageKey> = {
  "tools.holder.agent": "tools.holder.stays.agent",
  "tools.holder.anAgent": "tools.holder.stays.anAgent",
  "tools.holder.skill": "tools.holder.stays.skill",
  "tools.holder.workflow": "tools.holder.stays.workflow",
  "tools.holder.privateWorkflows": "tools.holder.stays.privateWorkflows",
  "tools.holder.run": "tools.holder.stays.run",
  "tools.holder.privateRuns": "tools.holder.stays.privateRuns",
  "tools.holder.restricted": "tools.holder.stays.restricted",
};

export function bad(key: MessageKey, values?: MessageValues): never {
  throw new ORPCError("BAD_REQUEST", message(key, values));
}

/**
 * What a tool of private accounts shows besides: the caller's own sign-in (null: none started), with its id, which a page sends back as the
 * account it showed (`AccountShown`; never in a Job's read), why it or their
 * last listing failed and whether what they allowed was kept as they signed in again (`ownState`), and, to a manager
 * only, who is connected, by name: never an account.
 */
type OwnView = {
  mine?: { id?: string; status: OAuthStatus; error: string | null; renewed?: "kept" | "ended" } | null;
  people?: { name: string; connected: boolean }[];
};
type OAuthStatus = (typeof toolSignIns.$inferSelect)["oauthStatus"];

type PluginRef = { id: string; name: string };
/**
 * A plugin's stdio server on a runner, as its page shows it: the plugin's name, the launch
 * entry and the digest the runner must allow, and whether the command is one of the plugin's
 * files (else the runner's record covers the command line, not what it runs).
 */
type PluginServerView = {
  plugin: string;
  server: string;
  entry: NonNullable<PluginComponents["mcpServers"][number]["entry"]>;
  digest: string;
  commandIsFile: boolean;
};

/**
 * The tool's address and what signs in to it, as one token: a page sends back the one it opened on (`unchangedSince`).
 * Every save of a header or a secret URL seals it anew, so the token changes though no value is read. A sign-in that
 * ran out is no one's change; another one, or a first one, is. The URL as views show it: no secret goes in the hash.
 * The client id, which views show too, follows the hash as it is.
 */
export const reviewToken = (row: Row) => {
  const hash = canonicalHash([
    row.url && splitSecretUrl(row.url).url,
    row.urlSealed,
    row.transport,
    row.headersSealed,
    row.auth,
    row.oauthStatus === "connected" || row.oauthStatus === "reauthorize",
  ]);
  return `${hash}:${row.oauthClientId ?? ""}`;
};

/** A `reviewToken` a page sends back: a hash, then a client id (500 characters at most). */
export const Reviewed = z.string().max(600);

/**
 * Refuses a write from a page open since before someone else's: it would drop what they entered, or send there what was
 * typed for another server. `row` is read locked, in the transaction that writes. Without a token nothing is compared.
 */
export function unchangedSince(row: Row, reviewed: string | undefined) {
  if (reviewed !== undefined && reviewed !== reviewToken(row)) throw new ORPCError("CONFLICT", message("tools.changed"));
}

/**
 * The owner's view: header names only, never their values (sealed or not). A secret URL shows
 * as its template, with `urlSet`.
 */
function toView(
  row: Row,
  tools: ProvidesClient,
  plugin: PluginRef | null,
  pluginServer: PluginServerView | null,
  own: OwnView & { connectedByMe: boolean; askToSignIn: Message | null },
) {
  const mine = own.mine && { oauthStatus: own.mine.status };
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    // Checked at use: a URL still holding a secret in plain (one the start-up pass couldn't seal) shows as its template too.
    url: row.url === null ? null : splitSecretUrl(row.url).url,
    urlSet: row.urlSealed !== null,
    reviewed: reviewToken(row),
    transport: row.transport,
    headerNames: Object.keys(row.headersSealed).sort(),
    overridden: row.overridden,
    auth: row.auth,
    // OAuth: connected, needs authorization, or re-authorize (`oauthStatusOf`: on a tool of private accounts, the caller's own); and the client id the owner entered (its secret stays sealed).
    oauthStatus: row.auth === "oauth" ? oauthStatusOf(row, tools, mine) : null,
    enteredClientId: row.oauthClientId,
    signInMode: row.signInMode,
    serverName: serverName(row),
    // Whether the shared account was ever connected: with `authorize`, it was then disconnected (or its address or client changed), else nobody ever signed in to it.
    everConnected: everConnected(row),
    // A tool of private accounts nobody can sign in on until a manager gives it another address (`oauthStatusOf`).
    needsAddress: row.signInMode === "private" && row.oauthStatus === "reauthorize",
    ...own,
    // Whether the install provides a client for its sign-in: never which one.
    providedClient: row.auth === "oauth" && (tools.providesClient?.(row) ?? false),
    // Whether it waits for its owner to sign in, or the caller on a tool of private accounts, and where in the app they do it.
    signIn: signInOf(row, tools, mine),
    signInPath: `/settings/tools?tool=${encodeURIComponent(row.id)}`,
    actions: row.actions,
    disabled: row.disabled,
    actionsError: row.actionsError,
    actionsLeftOut: row.actionsLeftOut,
    refreshedAt: row.refreshedAt,
    catalogId: row.catalogId,
    runnerId: row.runnerId,
    runnerTool: row.runnerTool,
    plugin,
    pluginServer,
    createdAt: row.createdAt,
  };
}
export type ToolView = ReturnType<typeof toView>;

type OwnReader = { secrets: SecretBox; job?: InitialContext["job"] } & Admitted;

/**
 * Why the person's own sign-in or listing last failed, and whether what they allowed was kept or ended as they signed in again
 * (`OAuthState.renewed`): for them only, so never in a Job's read, whose conversation others may read.
 */
function ownState({ secrets, actorId, job }: OwnReader, toolId: string, sealed: string): { error: string | null; renewed?: "kept" | "ended" } {
  if (job) return { error: null };
  try {
    const { failed, renewed } = openState(secrets, toolId, sealed, actorId);
    return { error: failed ?? null, ...(renewed ? { renewed } : {}) };
  } catch (error) {
    if (error instanceof SecretError) return { error: null };
    throw error;
  }
}

/** `OwnView` of each of `rows` of private accounts, by the tool's id, for the caller. */
async function ownViews(db: Db, caller: OwnReader, rows: Row[]): Promise<Map<string, OwnView>> {
  const { actorId, access, job } = caller;
  const ids = rows.filter((r) => r.signInMode === "private").map((r) => r.id);
  if (ids.length === 0) return new Map();
  // Others read what a Job says, but in its person's own, private work: any other Job is told how the tool stands for the workspace.
  const own = job && (await ownWork(db, job.runId));
  if (own && own.person !== actorId) return new Map();
  // Never in a Job's read, as `ownState`.
  const manages = !job && (await can(db, access.workspaceId, access.userId, "tools", access.role));
  const found = await db
    .select({
      id: toolSignIns.id,
      toolId: toolSignIns.toolId,
      userId: toolSignIns.userId,
      status: toolSignIns.oauthStatus,
      // The caller's alone is opened, below.
      sealed: toolSignIns.oauthSealed,
      // A mailbox's, never opened here.
      mailbox: sql<boolean>`${toolSignIns.settingsSealed} is not null`,
    })
    .from(toolSignIns)
    .where(and(inArray(toolSignIns.toolId, ids), manages ? undefined : eq(toolSignIns.userId, actorId)));
  // Whoever may connect one: a reader may not.
  const members = (manages ? await workspacePeopleRows(db, access) : []).filter((p) => p.organizationRole === "owner" || p.workspaceRole !== "reader");
  const signInOn = (id: string, userId: string) => found.find((s) => s.toolId === id && s.userId === userId);
  // One their trigger wasn't opened for is no part of its Job's work.
  const told = ids.filter((id) => !own?.openedFor || covers(own.openedFor, id, signInOn(id, actorId)));
  return new Map(
    told.map((id) => {
      const of = (userId: string) => signInOn(id, userId);
      const mine = of(actorId);
      const people = members.map(({ userId, name }) => ({ name, connected: of(userId)?.status === "connected" }));
      return [
        id,
        {
          mine:
            mine?.sealed || mine?.mailbox
              ? { ...(job ? {} : { id: mine.id }), status: mine.status, ...(mine.sealed ? ownState(caller, id, mine.sealed) : { error: null }) }
              : null,
          ...(manages ? { people } : {}),
        },
      ];
    }),
  );
}

/** The views of `rows` for the caller, with the plugin each came from. */
/** `tools` says whether the install provides a client for a tool's sign-in. */
export async function views({ db, tools, ...caller }: { db: Db; tools: ProvidesClient } & OwnReader, rows: Row[]): Promise<ToolView[]> {
  const own = await ownViews(db, caller, rows);
  const ids = [...new Set(rows.flatMap((r) => (r.pluginId ? [r.pluginId] : [])))];
  const found = ids.length
    ? await db
        .select({ id: plugins.id, name: plugins.name, digest: plugins.digest, components: plugins.components })
        .from(plugins)
        .where(inArray(plugins.id, ids))
    : [];
  return Promise.all(
    rows.map(async (r) => {
      const plugin = found.find((p) => p.id === r.pluginId);
      const entry =
        r.kind === "runner" && r.runnerTool === null
          ? plugin?.components.mcpServers.find((s) => s.type === "stdio" && s.name === r.pluginComponent)?.entry
          : undefined;
      const file = entry?.command.startsWith("./")
        ? await db
            .select({ path: pluginFiles.path })
            .from(pluginFiles)
            .where(and(eq(pluginFiles.pluginId, plugin!.id), eq(pluginFiles.path, posix.normalize(entry.command))))
        : [];
      // Only what its runner would be sent (`PluginServer`): its name and digest go into a command the owner copies.
      const server =
        plugin && PluginServer.safeParse({ tool: r.id, plugin: plugin.name, digest: plugin.digest, entry }).success
          ? { plugin: plugin.name, server: r.pluginComponent!, entry: entry!, digest: plugin.digest!, commandIsFile: file.length > 0 }
          : null;
      return toView(r, tools, plugin ? { id: plugin.id, name: plugin.name } : null, server, {
        ...own.get(r.id),
        // The shared account it holds is the reader's, to disconnect (`tools.disconnectMine`).
        connectedByMe: r.connectedBy === caller.actorId && r.oauthStatus !== "authorize",
        // Why the reader may not sign in to the shared account, and whom to ask; null when they may. A Job never signs in, and is told no name.
        askToSignIn: !caller.job && caller.access.role === "member" ? await askToSignIn(db, r, caller.actorId) : null,
      });
    }),
  );
}

export const view = async (context: Parameters<typeof views>[0], row: Row) => (await views(context, [row]))[0]!;

/** Lower-cased names; two spellings of one name are refused. */
export function normalize(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key in out) bad("tools.headerTwice", { header: key });
    out[key] = value;
  }
  return out;
}

/**
 * The rules the schema can't say alone: credentials go in headers, and headers, a secret URL or
 * an OAuth token only over https (or to this machine).
 */
/** A query parameter whose name says it holds a secret: its value is sealed with the URL. */
const SECRET_PARAM = /key|token|secret|pass|pwd|auth|sig|credential|session|^code$/i;
/** The names that match it but hold no secret, exactly: an author's metadata. Any other `auth` name is one. */
const NOT_SECRET = /^authors?(_?(id|name))?$/i;
const secretName = (name: string) => SECRET_PARAM.test(name) && !NOT_SECRET.test(name);
/** A value already shown as its placeholder (`${name}`), in a template. */
const PLACEHOLDER = /^\$\{[^}]*\}$/;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part.replaceAll("+", " "));
  } catch {
    return part;
  }
};

/**
 * `url` as every reader sees it, and what is sealed in its place when it holds secrets: its user
 * name and password, and the values of its query parameters whose names say they hold one
 * (`SECRET_PARAM`), each shown as a `${name}` placeholder in its template. A secret in the path
 * isn't told apart: a header, or such a parameter, carries one.
 */
export function splitSecretUrl(url: string): { url: string; secretUrl?: { url: string; secrets: string[] } } {
  const parsed = URL.parse(url);
  if (!parsed) return { url };
  // Each as the server gets it on the wire, and decoded: a server echoing either is redacted (`redact`).
  const secrets = [parsed.username, parsed.password].filter(Boolean).flatMap((part) => [part, decoded(part)]);
  const pairs = parsed.search
    .slice(1)
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const [name = "", value] = pair.split(/=(.*)/s);
      if (!value || PLACEHOLDER.test(value) || !secretName(decoded(name))) return pair;
      secrets.push(value, decoded(value));
      return `${name}=\${${name}}`;
    });
  if (secrets.length === 0) return { url };
  const template = `${parsed.origin}${parsed.pathname}${pairs.length ? `?${pairs.join("&")}` : ""}${parsed.hash}`;
  return { url: template, secretUrl: { url, secrets: [...new Set(secrets)] } };
}

export function checkTarget(url: string, hasSecrets: boolean) {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) bad("tools.credentialsInUrl");
  if (hasSecrets && parsed.protocol === "http:" && !isLoopback(parsed)) bad("tools.headersHttps");
}

export async function find(db: Db | Tx, workspaceId: string, id: string, lock = false, viewer?: Caller): Promise<Row> {
  const query = db
    .select()
    .from(toolsTable)
    // With `viewer`, only one they may use (`access/kinds.ts`): any other is the same "not found".
    .where(and(eq(toolsTable.id, id), eq(toolsTable.workspaceId, workspaceId), viewer ? openAccount(viewer) : undefined));
  // No stronger than the write itself: a row that only names the tool (a foreign key) never waits for it.
  const [row] = await (lock ? query.for("no key update") : query);
  if (!row) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  return row;
}

/**
 * Whether the person may sign in on the shared tool `row` now: who may set up tools always, no one who left the workspace. A member,
 * where they connected its account, connected still or not; where nobody ever did, if they made the tool, or a manager did.
 */
export async function maySignIn(db: Db | Tx, row: Row, userId: string): Promise<boolean> {
  const role = await roleIn(db, row.workspaceId, userId);
  if (role === null) return false;
  if (await can(db, row.workspaceId, userId, "tools", role)) return true;
  if (row.oauthStatus !== "authorize" || everConnected(row)) return row.connectedBy === userId;
  return row.ownerId === userId || can(db, row.workspaceId, row.ownerId, "tools");
}

/** Whether anyone ever signed in to the tool's shared account, connected still or not. */
const everConnected = (row: Row) => row.connectedBy !== null || row.signedInAt !== null;

/** What a person calls the server of a tool of private accounts: its catalog entry's name, else its own, without the "(private)" that tells it from the shared ones (`freeName`). */
export const serverName = (row: Pick<Row, "name" | "signInMode" | "catalogId">) =>
  row.signInMode === "private" ? (catalogEntry(row.catalogId)?.name ?? row.name.replace(/ \(private\)( \d+)?$/, "")) : row.name;

/** Whom a person who may not sign in on the shared tool `row` asks (`maySignIn`): who connected it, while they are in the workspace, or a manager. Null for who may. */
export async function askToSignIn(db: Db, row: Row, userId: string): Promise<Message | null> {
  if (row.auth !== "oauth" || row.signInMode !== "shared" || (await maySignIn(db, row, userId))) return null;
  // Never connected: one another member began.
  if (row.oauthStatus === "authorize" && !everConnected(row)) return say("tools.notYourSignIn");
  const [person] = await db
    .select({ name: user.name })
    .from(user)
    .where(and(eq(user.id, row.connectedBy ?? ""), hasRole(db, user.id, row.workspaceId)));
  return person ? say("tools.askToReconnect", { name: person.name }) : say("tools.askManagerToReconnect");
}

export function nameTaken(error: unknown, name: string): never {
  const broken = uniqueConstraint(error);
  if (broken === "tools_private_idx") throw new ORPCError("CONFLICT", message("tools.privateExists"));
  if (broken !== null) throw new ORPCError("CONFLICT", message("tools.exists", { name }));
  throw error;
}

/** The tool's target with its headers opened. Server-only: they go to the tool's URL and nowhere else. */
export function toolTarget(row: Row, secrets: SecretBox): ToolTarget {
  if (row.url === null || row.transport === null) throw new Error(`tool ${row.id} isn't an HTTP tool`);
  const headers = Object.fromEntries(
    Object.entries(row.headersSealed).map(([name, sealed]) => [name, secrets.open(sealed, headerAad(row.id, name, row.url!))]),
  );
  // A catalog entry's sign-in asks for its own scopes, not every one the server supports.
  const entry = row.auth === "oauth" ? catalogEntry(row.catalogId) : undefined;
  // Its catalog entry, which with its address picks the provided client or an in-process server.
  const request = { ...(row.catalogId ? { catalogId: row.catalogId } : {}), ...(entry?.kind === "http" && entry.oauth ? { oauthRequest: entry.oauth } : {}) };
  if (row.urlSealed === null) {
    // Checked at use: one still holding a secret in plain (not sealed yet) has it redacted from what the server sends back.
    const plain = splitSecretUrl(row.url).secretUrl;
    return { url: row.url, transport: row.transport, headers, ...(plain ? { urlSecrets: plain.secrets } : {}), ...request };
  }
  const secret = JSON.parse(secrets.open(row.urlSealed, urlAad(row.id))) as { url: string; secrets: string[] };
  // A URL holding secrets goes only where a new one may (`https`, or this machine): one sealed at start from before fails closed.
  checkTarget(secret.url, true);
  return { url: secret.url, transport: row.transport, headers, urlSecrets: secret.secrets, ...request };
}

/**
 * The target a listing or call connects to, as the sign-in chosen for it (`signInFor`): with an OAuth tool's sealed state,
 * or a person's own, which the connector's provider reads and refreshes. A tool not connected fails here, before any request,
 * so a sign-in that stopped working is never tried again until its owner re-authorizes it.
 */
export async function connectionTarget(db: Db, secrets: SecretBox, { tool: row, mine }: Pick<SignIn, "tool" | "mine">): Promise<ToolTarget> {
  // A person's own mailbox: its address and sign-in are theirs, the tool holds neither. It reaches the private network only
  // while they may set up tools, read at each connection: connecting a mailbox never chooses more than adding a tool does.
  if (mine?.settingsSealed) {
    // Read again as it connects: one disconnected or replaced since it was chosen is never used.
    const [now] = await db
      .select({ settingsSealed: toolSignIns.settingsSealed, oauthStatus: toolSignIns.oauthStatus })
      .from(toolSignIns)
      .where(eq(toolSignIns.id, mine.id));
    if (now?.oauthStatus !== "connected" || now.settingsSealed !== mine.settingsSealed) throw new ToolError("tools.fail.notConnected", { name: row.name });
    const own = openMailbox(secrets, row.id, mine.userId, mine.settingsSealed);
    const publicOnly = !(await can(db, row.workspaceId, mine.userId, "tools"));
    return {
      url: own.url,
      transport: row.transport!,
      headers: own.headers,
      ...(row.catalogId ? { catalogId: row.catalogId } : {}),
      ...(publicOnly ? { publicOnly } : {}),
    };
  }
  const target = toolTarget(row, secrets);
  if (mine) return { ...target, oauth: personStore(db, secrets, row, mine) };
  // A catalog tool added before its key: never called without it (some servers answer keyless).
  if (row.auth !== "oauth" && row.pluginId === null && signInOf(row) === "needed") throw new ToolError("tools.fail.needsSignIn", { name: row.name });
  if (row.auth !== "oauth") return target;
  if (row.oauthStatus === "reauthorize") throw new ToolError("tools.fail.reauthorize");
  if (row.oauthStatus !== "connected") throw new ToolError("tools.fail.notConnected", { name: row.name });
  return { ...target, oauth: oauthStore(db, secrets, row) };
}

/** `userId`'s own sign-in on the tool, connected or not. */
export async function signInBy(db: Db | Tx, toolId: string, userId: string) {
  const [mine] = await db
    .select()
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, userId)));
  return mine;
}

/** Whose own sign-in on which of `rows`, those of private accounts, among `userIds`: found by the tool and the person, for `signInOf`; null for none. */
export async function signInsOf(db: Db | Tx, rows: Row[], userIds: string[]) {
  const ids = rows.filter((r) => r.signInMode === "private").map((r) => r.id);
  const found =
    ids.length && userIds.length
      ? await db
          .select({ toolId: toolSignIns.toolId, userId: toolSignIns.userId, oauthStatus: toolSignIns.oauthStatus })
          .from(toolSignIns)
          .where(and(inArray(toolSignIns.toolId, ids), inArray(toolSignIns.userId, userIds)))
      : [];
  return (toolId: string, userId: string | null | undefined) => found.find((s) => s.toolId === toolId && s.userId === userId) ?? null;
}

/** `userId`'s own sign-in, connected: one they lack, or must make again, is theirs alone to make. */
async function connectedBy(db: Db, row: Row, userId: string) {
  const mine = await signInBy(db, row.id, userId);
  if (mine?.oauthStatus === "reauthorize") throw new ReauthorizeError("tools.fail.reauthorize");
  if (mine?.oauthStatus !== "connected") throw new ReauthorizeError("tools.fail.connectYours");
  return mine;
}

/** The tool's own part of `toolMark`: its address, its headers and its own OAuth sign-in. */
const rowMark = (secrets: SecretBox, row: Row) =>
  canonicalHash([row.url, row.urlSealed, row.transport, row.auth, row.headersSealed, signInMark(secrets, row.id, row.oauthSealed)]);

/**
 * Where a call of the tool goes and as whom, as one mark: its address, its headers and the sign-in chosen for the call, its
 * tokens refreshed or not. An approval is kept with it, and holds only while the call is still that one: a person's own
 * sign-in has another mark than anyone else's, than their next one, and than none.
 */
export function toolMark(secrets: SecretBox, chosen: SignIn | NoSignIn): string {
  const row = rowMark(secrets, chosen.tool);
  if ("refused" in chosen) return canonicalHash([row, null]);
  const { mine } = chosen;
  return mine ? canonicalHash([row, mine.id, signInMark(secrets, mine.toolId, mine.oauthSealed, mine.userId)]) : row;
}

/**
 * Where a call goes and as which account, keyed so that it says nothing of either: its address and headers as opened, and the account
 * its sign-in names (its provider's, else that sign-in's own id). Not its tokens: a refresh, or signing in again as the same account,
 * keeps it. A sign-in no key opens is told from every other.
 */
export function targetMark(
  secrets: SecretBox,
  { tool, mine }: Pick<SignIn, "tool" | "mine">,
  target: Pick<ToolTarget, "url" | "transport" | "headers">,
): string {
  let account: string | null = null;
  if (mine || tool.auth === "oauth") {
    try {
      const state = mine ? openState(secrets, mine.toolId, mine.oauthSealed, mine.userId) : openState(secrets, tool.id, tool.oauthSealed);
      account = state.account ?? state.signIn ?? state.current ?? null;
    } catch (error) {
      if (!(error instanceof SecretError)) throw error;
      account = newId("unopened");
    }
  }
  return secrets.mac("tool effect target", JSON.stringify([target.url, target.transport, target.headers, mine?.userId ?? null, account]));
}

/** Whether a tool read twice is still at the same address, with the same headers and the same sign-in: the same seal, when no key opens it. */
export const sameTool = (secrets: SecretBox, a: Row, b: Row) =>
  rowMark(secrets, a) === rowMark(secrets, b) && (a.oauthSealed === b.oauthSealed || signInMark(secrets, a.id, a.oauthSealed) !== UNOPENED);

/**
 * Stores what a listing of `row` gave, or why it failed, while the tool still stands for what was asked (a runner's, at the
 * permission revision it was asked at too): an answer from a server it has left since, or to a question older than the last one
 * answered, never overwrites what was listed since, nor ends a Run given since. Dropped, the next refresh asks again. The Runs of
 * the actions the server no longer lists end with it, each agent's in its Audit: no one's doing but the server's.
 */
async function storeListing(db: Db, row: Row, asked: Date, values: Partial<Row>, same: (now: Row, tx: Tx) => boolean | Promise<boolean>): Promise<Row> {
  const updated = await db.transaction(async (tx) => {
    const [now] = await tx.select().from(toolsTable).where(eq(toolsTable.id, row.id)).for("update");
    if (!now || !(await same(now, tx)) || (now.refreshedAt && now.refreshedAt > asked)) return now;
    // An action it drops is another one if it comes back: a list reviewed before, approved after, is refused (`attach`).
    const dropped = values.actions && now.actions.some((a) => !now.disabled.includes(a.name) && !values.actions!.some((b) => b.name === a.name));
    const listing = dropped ? { ...values, permissionRevision: sql`${toolsTable.permissionRevision} + 1` } : values;
    const [updated] = await tx.update(toolsTable).set(listing).where(eq(toolsTable.id, row.id)).returning();
    if (!values.actions) return updated;
    const by = { workspaceId: now.workspaceId, ownerId: null, actor: { type: "scheduler" as const } };
    for (const { agentId, reason } of await endUnlistedRuns(tx, updated!)) await recordAgentUpdated(tx, by, agentId, { toolId: row.id, reason });
    return updated;
  });
  // Deleted meanwhile: what was listed belongs to nobody.
  if (!updated) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  return updated;
}

/** What a listing asked at `asked` stores. */
export const listedAt = (asked: Date, listed: ToolAction[], catalogId: string | null): Partial<Row> => ({
  // What Dispand serves on it (`git/actions.ts`) stays listed whatever its server lists.
  actions: withServed(
    catalogId,
    listed.filter((a) => !a.leftOut),
  ),
  actionsLeftOut: listed.flatMap((a) => (a.leftOut ? [a.name] : [])),
  actionsError: null,
  refreshedAt: asked,
});

/**
 * Lists the tool's actions again and stores them, or the reason it failed (the last actions
 * stay). The reason is a `ToolError`'s short text: at most a bounded, redacted line of the server's answer.
 */
export async function refreshActions(db: Db, secrets: SecretBox, connector: ToolConnector, row: Row): Promise<Row> {
  const asked = new Date();
  let values: Partial<Row>;
  try {
    values = listedAt(asked, await connector.listActions(await connectionTarget(db, secrets, { tool: row, mine: null })), row.catalogId);
  } catch (error) {
    if (!(error instanceof ToolError)) logError("tools.refresh failed", error, { ref: row.id });
    values = { actionsError: error instanceof ToolError ? error.stored : stored("tools.fail.listFailed") };
  }
  return storeListing(db, row, asked, values, (now) => sameTool(secrets, now, row));
}

/**
 * Lists the actions of a tool of private accounts, with `userId`'s own sign-in, to check that it works: why it failed is
 * thrown to them (a `ToolError`) and kept in their sealed sign-in until a listing works, never stored for everyone. What it lists
 * is their account's: only with `store` (their Refresh), and while they manage the workspace, does it become the tool's list, as
 * `stored` says. A sign-in ended meanwhile (they disconnected or left) stores nothing: read in the write's transaction.
 */
export async function refreshOwn(
  { db, secrets, tools }: Pick<InitialContext, "db" | "secrets" | "tools">,
  row: Row,
  userId: string,
  store: boolean,
): Promise<{ row: Row; stored: boolean }> {
  const asked = new Date();
  let own: OAuthStore | undefined;
  let mine: Awaited<ReturnType<typeof connectedBy>>;
  let values: Partial<Row>;
  try {
    mine = await connectedBy(db, row, userId);
    const target = await connectionTarget(db, secrets, { tool: row, mine });
    own = target.oauth;
    values = listedAt(asked, await tools.listActions(target), row.catalogId);
  } catch (error) {
    if (!(error instanceof ToolError)) logError("tools.refresh failed", error, { ref: row.id });
    const why = error instanceof ToolError ? error : new ToolError("tools.fail.listFailed");
    await own?.change((state) => void (state.failed = why.stored));
    throw why;
  }
  // A mailbox keeps no failure; it works while its sign-in is still the one read.
  const works = async (tx: Tx) =>
    mine.settingsSealed
      ? (
          await tx
            .select({ id: toolSignIns.id })
            .from(toolSignIns)
            .where(and(eq(toolSignIns.id, mine.id), eq(toolSignIns.oauthStatus, "connected")))
        ).length > 0
      : personStore(tx, secrets, row, mine).change((state) => {
          delete state.failed;
        });
  const now = await storeListing(db, row, asked, values, async (_, tx) => (await works(tx)) && store && can(tx, row.workspaceId, userId, "tools"));
  return { row: now, stored: now.refreshedAt?.getTime() === asked.getTime() };
}

/**
 * Asks the tool's runner to list its actions, and stores them or the reason it failed (the last
 * actions stay). The reason is the runner's own words, or "runner offline".
 */
export async function refreshRunnerActions(db: Db, hub: Pick<RunnerHub, "request">, row: Row): Promise<Row> {
  const asked = new Date();
  let values: Partial<Row>;
  const target = await runnerTarget(db, row);
  if (typeof target === "object" && "error" in target) values = { actionsError: target.error };
  else {
    try {
      const reply = await hub.request(row.runnerId!, { type: "tool.discover", requestId: newId("req"), tool: target });
      const [runner] = await db.select({ protocol: runners.protocolVersion }).from(runners).where(eq(runners.id, row.runnerId!));
      // An older runner also marks read-only an action that reaches the open world: none of its marks count.
      const marked = (runner?.protocol ?? 0) >= OPEN_WORLD_PROTOCOL;
      values = reply.actions
        ? { actions: marked ? reply.actions : reply.actions.map(({ readOnly: _readOnly, ...a }) => a), actionsError: null, refreshedAt: asked }
        : { actionsError: reply.error === undefined ? stored("tools.fail.runnerNoActions") : plainText(reply.error) };
    } catch (error) {
      if (!(error instanceof RunnerRequestFailed)) throw error;
      values = { actionsError: stored(error.message === "timed out" ? "tools.fail.runnerTimeout" : "tools.fail.runnerOffline") };
    }
  }
  return storeListing(db, row, asked, values, (now) => now.permissionRevision === row.permissionRevision);
}

/**
 * The runner tools never listed on `runnerId` (moved to it, or pointed at it, while it was away):
 * listed now that it has connected, each as `tools.refresh` lists one. Before each, a refused
 * organization starts no tool work (its runner still connects: they are listed at its next
 * connection, or by a refresh); after each, running sessions
 * lose the grants the listing ended. One that fails (deleted meanwhile) leaves the others to list.
 */
export async function discoverUnlisted(db: Db, hub: Pick<RunnerHub, "request">, engine: Pick<Engine, "narrowWorkspaceSessions">, runnerId: string) {
  const rows = await db
    .select()
    .from(toolsTable)
    .where(and(eq(toolsTable.kind, "runner"), eq(toolsTable.runnerId, runnerId), isNull(toolsTable.refreshedAt)));
  let listed = 0;
  for (const row of rows) {
    if (await workspaceRefusal(db, row.workspaceId, "work")) break;
    try {
      await refreshRunnerActions(db, hub, row);
      listed++;
      await engine.narrowWorkspaceSessions(row.workspaceId, db);
    } catch (err) {
      logError("runner tool not listed on connect", err, { runnerId, ref: row.id });
    }
  }
  if (rows.length) emitLog("runners", "info", "runner tools listed on connect", { "dispand.runner.id": runnerId, "dispand.count": listed });
}

/** Lists the tool's actions again for the caller, however it is reached. `stored`: the list is now the one their own account gave. */
export async function refreshAny(
  context: Pick<InitialContext, "db" | "secrets" | "tools" | "hub"> & Pick<Admitted, "actorId">,
  row: Row,
): Promise<{ row: Row; stored: boolean }> {
  if (row.signInMode === "private") return refreshOwn(context, row, context.actorId, true);
  const { db, secrets, tools } = context;
  return { row: await (row.kind === "runner" ? refreshRunnerActions(db, context.hub, row) : refreshActions(db, secrets, tools, row)), stored: false };
}

/**
 * Checks that `runnerTool` is an MCP server the owner's runner `runnerId` reported in its last
 * `hello`: a runner tool is only ever one the machine's own config names.
 */
export async function requireRunnerTool(db: Db | Tx, workspaceId: string, runnerId: string, runnerTool: string | null) {
  const [runner] = await db
    .select({ tools: runners.tools })
    .from(runners)
    .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt)));
  if (!runner) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  if (runnerTool !== null && !runner.tools.includes(runnerTool)) {
    bad("tools.runnerNoServer", { runnerTool });
  }
}

export type ToolFields = {
  name: string;
  url: string;
  transport: ToolTransport;
  headers: Record<string, string>;
  /** OAuth: no headers; its owner connects it afterwards. Otherwise it follows from the headers. */
  oauth?: boolean;
  /** Whose account it signs in with: `private` with OAuth only; shared unless said. */
  signInMode?: SignInMode;
  catalogId?: string;
  /** The actions a poll may read (a catalog entry's); absent: the ones the server calls read-only. */
  pollable?: string[];
  disabled?: string[];
  /** The actions it starts with (a catalog entry's), until its first listing. */
  actions?: ToolAction[];
  /** What a listing made before it was added stored (`listedAt`): its actions, what it left out, and when. */
  listed?: ReturnType<typeof listedAt>;
  /** The URL to call when it holds secrets (named in `secrets`); `url` is then its template, shown in its place. */
  secretUrl?: { url: string; secrets: string[] };
  plugin?: { id: string; component: string };
};

export const authOf = (oauth: boolean, headers: Record<string, unknown>): ToolAuth => (oauth ? "oauth" : Object.keys(headers).length > 0 ? "headers" : "none");

/** A tool's OAuth columns cleared: a new server, or another way to sign in, starts over. */
// `NO_GRANT` by its value: read as this module loads, it may come before `oauth-store.ts` in an import cycle.
export const NO_OAUTH = {
  oauthSealed: null,
  oauthStatus: null,
  oauthStateHash: null,
  oauthGrant: "none" satisfies typeof NO_GRANT,
  oauthClientId: null,
  connectedBy: null,
} as const;

/**
 * Saves a new HTTP tool with its headers (and secret URL) sealed. The one way a tool row is
 * written; its actions are listed afterwards (`refreshActions`), outside any transaction.
 */
export async function insertTool(db: Db | Tx, secrets: SecretBox, ownerId: string, workspaceId: string, typed: ToolFields): Promise<Row> {
  // A URL typed with its secrets is sealed, and shown as its template (a plugin's comes split already).
  const input = typed.secretUrl ? typed : { ...typed, ...splitSecretUrl(typed.url) };
  // Every path in (form, catalog, plugin) is held to the form's rules.
  if (!Name.safeParse(input.name).success) bad("tools.name");
  // An IMAP mailbox's reserved address, exactly as it is built, only for its catalog entry.
  // A tool of private mailboxes has only the scheme: each person's own address is on their sign-in (`sealMailbox`).
  const ownMailboxes = input.catalogId === IMAP_ENTRY && input.signInMode === "private" && input.url === MAIL_SCHEME && !input.secretUrl;
  const mailbox = input.catalogId === IMAP_ENTRY && !input.secretUrl && (parseMailUrl(input.url) !== null || ownMailboxes);
  if ((!mailbox && !Url.safeParse(input.secretUrl?.url ?? input.url).success) || input.url.length > 2000) bad("tools.notUrl");
  if (!Headers.safeParse(input.headers).success) bad("tools.headersInvalid");
  const headers = normalize(input.headers);
  for (const [name, value] of Object.entries(headers)) if (!value) bad("tools.headerNoValue", { header: name });
  if (input.signInMode === "private" && !input.oauth && !(ownMailboxes && Object.keys(headers).length === 0)) bad("tools.notOauth");
  if (input.oauth && (Object.keys(headers).length > 0 || input.secretUrl)) bad("tools.oauthNoHeaders");
  checkTarget(input.secretUrl?.url ?? input.url, Object.keys(headers).length > 0 || input.secretUrl !== undefined || input.oauth === true);
  const id = newId("tool");
  const headersSealed = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, secrets.seal(value, headerAad(id, name, input.url))]));
  const [row] = await db
    .insert(toolsTable)
    .values({
      id,
      ownerId,
      workspaceId,
      name: input.name,
      kind: "http",
      url: input.url,
      urlSealed: input.secretUrl === undefined ? null : secrets.seal(JSON.stringify(input.secretUrl), urlAad(id)),
      transport: input.transport,
      headersSealed,
      auth: authOf(input.oauth === true, headers),
      oauthStatus: input.oauth ? "authorize" : null,
      signInMode: input.signInMode ?? "shared",
      catalogId: input.catalogId ?? null,
      pollable: input.pollable ?? null,
      disabled: input.disabled ?? [],
      actions: input.actions ?? [],
      pluginId: input.plugin?.id ?? null,
      pluginComponent: input.plugin?.component ?? null,
      upstream: input.plugin ? { name: input.name, url: input.url, transport: input.transport } : null,
      ...input.listed,
    })
    .returning()
    .catch((e: unknown) => nameTaken(e, input.name));
  return row!;
}

/** The column of a tool's field a plugin sets. */
export const toolColumn = (field: string) => (field === "url" ? toolsTable.url : field === "transport" ? toolsTable.transport : toolsTable.name);

/** Points the tool at a new (plain) URL, under the same rules as `update`; its actions are listed again afterwards. */
export async function retarget(db: Db | Tx, secrets: SecretBox, row: Row, url: string, transport: ToolTransport): Promise<Row> {
  if (!Url.safeParse(url).success) bad("tools.notUrl");
  // As in `update`: another origin or transport starts without the headers.
  const headersSealed = originOf(url) !== originOf(row.url!) || transport !== row.transport ? {} : row.headersSealed;
  checkTarget(url, Object.keys(headersSealed).length > 0 || row.auth === "oauth");
  const [updated] = await db
    .update(toolsTable)
    .set({
      url,
      urlSealed: null,
      transport,
      headersSealed,
      auth: authOf(row.auth === "oauth", headersSealed),
      permissionRevision: sql`${toolsTable.permissionRevision} + 1`,
      actions: [],
      actionsLeftOut: [],
      refreshedAt: null,
      ...(row.auth === "oauth" ? { ...NO_OAUTH, oauthStatus: "authorize" as const } : {}),
    })
    .where(eq(toolsTable.id, row.id))
    .returning();
  if (!updated) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  await db.transaction((tx) => endSignIns(tx, updated.id));
  await askAgain(db, updated.id);
  return updated;
}

/** Records that a tool was made or removed, in the change's transaction: who, which tool and its name, never its address. */
export const recordToolLife = (
  tx: Tx,
  context: Pick<InitialContext, "job"> & Admitted,
  action: "tool.created" | "tool.deleted",
  tool: Pick<Row, "id" | "name"> & { access?: Row["access"] },
) =>
  recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "tool", id: tool.id },
    // A restricted one's deletion says so: its rows stay held back from who couldn't use it (`closedAccount`, `audit/list.ts`).
    details: { toolName: tool.name, ...(tool.access && isRestricted({ access: tool.access }) ? { access: tool.access } : {}) },
  });

export async function createTool(context: Pick<InitialContext, "db" | "secrets" | "tools" | "job" | "pluginRecord"> & Admitted, input: ToolFields) {
  const row = await context.db.transaction(async (tx) => {
    if (context.pluginRecord) await holdPlugin(tx, context.pluginRecord.pluginId);
    const made = await insertTool(tx, context.secrets, context.actorId, context.access.workspaceId, input);
    if (context.pluginRecord) await recordCreated(tx, context.pluginRecord.pluginId, "tool", made.id, context.pluginRecord.from);
    await recordToolLife(tx, context, "tool.created", made);
    return made;
  });
  // A tool waiting for its sign-in (an OAuth tool, a catalog tool without its key) lists its actions once signed in.
  if (row.auth === "oauth" || signInOf(row) === "needed") return view(context, row);
  return view(context, await offerSignIn(context, await refreshActions(context.db, context.secrets, context.tools, row)));
}

/**
 * A new tool given by its address alone, whose first listing the server refused with a sign-in challenge naming its
 * resource metadata (`signInAsked`): saved as an OAuth tool waiting for its sign-in, so it shows Connect at once. Only
 * at an https or loopback address (where an OAuth tool may be), and never a plugin's or a catalog entry's tool.
 */
async function offerSignIn(context: Pick<InitialContext, "db" | "job"> & Admitted, row: Row): Promise<Row> {
  const eligible =
    signInAsked(row.actionsError) &&
    row.auth === "none" &&
    row.urlSealed === null &&
    row.pluginId === null &&
    row.catalogId === null &&
    row.url !== null &&
    secureAddress(new URL(row.url));
  if (!eligible) return row;
  // Only the tool that was challenged, as it was: one edited since (another address or transport, a key) stays as it is now.
  const updated = await context.db.transaction(async (tx) => {
    const [changed] = await tx
      .update(toolsTable)
      .set({ auth: "oauth", oauthStatus: "authorize", actionsError: null })
      .where(
        and(
          eq(toolsTable.id, row.id),
          eq(toolsTable.auth, "none"),
          eq(toolsTable.url, row.url!),
          eq(toolsTable.transport, row.transport!),
          isNull(toolsTable.urlSealed),
          eq(toolsTable.actionsError, row.actionsError!),
        ),
      )
      .returning();
    if (changed)
      await recordAudit(tx, { ...calledBy(context), action: "tool.updated", resource: { type: "tool", id: row.id }, details: { operation: "sign-in-asked" } });
    return changed;
  });
  return updated ?? row;
}
