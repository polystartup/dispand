import { ORPCError, os, ValidationError } from "@orpc/server";
import { storable } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { type AccountShown, type Permission, PERMISSIONS, runs } from "../db/schema.ts";
import { can } from "../workspace/permissions.ts";
import { inScope, refusalOf, refuses } from "../db/scope.ts";
import { organizationRefusal } from "../workspace/gate.ts";
import {
  type Access,
  authorize,
  authorizeOrganization,
  authorizeReading,
  type ReadingRole,
  type Role,
  ORGANIZATION_HEADER,
  placeOfRun,
  resolveWorkspace,
} from "../workspace/authorize.ts";
import type { BetterAuthRateLimitStorage } from "better-auth";
import type { Auth, providerNames } from "../auth.ts";
import type { DataEvents } from "../data/events.ts";
import type { Choice } from "../data/fields.ts";
import type { FileStore } from "../data/file-store.ts";
import type { Db, Tx } from "../db/client.ts";
import type { Engine } from "../engine/engine.ts";
import type { NoticeEmail } from "../notifications/settings.ts";
import { startedByHand } from "../engine/routing.ts";
import type { Scheduler } from "../engine/scheduler.ts";
import { heldRefusal, refuseOrganization } from "../workspace/gate.ts";
import { logError } from "../log.ts";
import { external, isMessageKey, type Message, message, type MessageValues, SayError } from "../messages/index.ts";
import type { RunnerHub } from "../runners/hub.ts";
import type { SecretBox } from "../secrets.ts";
import { annotate, meter, recordError, tracer } from "../telemetry/index.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import type { PrimitiveDefinition } from "../plugins/definitions.ts";
import type { TableScope } from "../platform/bundles.ts";
import type { DropKinds } from "../triggers/drops.ts";
import type { SkillsDirectory } from "../plugins/skills-directory.ts";
import type { PluginScans } from "../plugins/scans.ts";

/** An invitation as `inviteEmail` is given it: one per invitation, however many workspaces it is for. */
export type InvitationEmail = {
  /** The invited address. */
  email: string;
  organizationName: string;
  workspaces: { workspaceName: string; role: "manager" | "member" | "reader" }[];
  /** `language`: the page language they chose, null when it follows their browser's. */
  inviter: { id: string; name: string; language: string | null };
  /** The invitation page with the raw token: only the invited address may get it. */
  link: string;
  expiresAt: Date;
};

/** What the web server gives every request. */
export type InitialContext = {
  db: Db;
  /** Better Auth's tables (`user`, `account`, `session`, `verification`): `db` itself, or another login on it. */
  authDb: Db;
  auth: Auth;
  hub: RunnerHub;
  /** The setup code `auth.setup` and `auth.resetPassword` require. */
  setupCode: string;
  /** False when another flow creates the people and organizations: `auth.setup` and `auth.resetPassword` are refused. Default true. */
  setup?: boolean;
  /** The identity providers this install offers at sign-in, by id and name (`providerNames`); none when absent. */
  providers?: ReturnType<typeof providerNames>;
  /**
   * Where password guesses are counted: through `profile.linkProvider`, not counted when absent (tests); and an export's
   * confirmation (`exports/confirm.ts`), in this process's memory when absent.
   */
  rateLimits?: BetterAuthRateLimitStorage;
  /** True where the install offers deleting a workspace (`organization.deleteWorkspace`); off by default: an install of one workspace never does. */
  deleteWorkspaces?: boolean;
  /** What plugin content was found to do (`plugins/scans.ts`); absent, nothing is asked or checked. */
  pluginScans?: PluginScans;
  /** How a notice goes by e-mail, where the install sends mail (`notifications/settings.ts`); absent, e-mail is not offered. */
  noticeEmail?: NoticeEmail;
  /**
   * Sends an invitation by e-mail, for an edition that sends mail; unset, the inviter hands the link over. Called once the
   * invitation is committed, and awaited by the inviter's request. `limited`: a daily limit of the sender's (the inviter's
   * or the address's) is reached and nothing was sent.
   *
   * `allowance` names the daily allowance the e-mail counts against. `"inviter"` (the default): the inviter's own. `"move"`:
   * an invitation sent at the end of a workspace move, which the caller counts against the move's own allowance, so the
   * sender skips the inviter's count but keeps any limit per address.
   */
  inviteEmail?: (invitation: InvitationEmail, allowance?: "inviter" | "move") => Promise<"sent" | "limited" | "failed">;
  engine: Engine;
  /** This process's scheduler, for how long ago it last ticked (`system.status`); absent where none is given. */
  scheduler?: Pick<Scheduler, "sinceTick">;
  /** Row and schema changes per table, for `rows.stream`. */
  dataEvents: DataEvents;
  /** Where attachment files' bytes live (`data/file-store.ts`). */
  files: FileStore;
  /** Seals and opens secrets stored in the database (`secrets.ts`). */
  secrets: SecretBox;
  /** Development only (e2e fixtures): lets plugin marketplaces be `file://` Git URLs. Never set in production. */
  gitFileUrls?: boolean;
  /** Calls MCP servers over HTTP (`tools/mcp.ts`); in production, never Dispand's own addresses. */
  tools: ToolConnector;
  /** The skill directory `skills_search` reaches (`DISPAND_SKILLS_DIRECTORY`); absent, the search is off. */
  skillsDirectory?: SkillsDirectory;
  /** Where a trace is opened, with `{traceId}` in it (`DISPAND_TRACE_URL`): the Audit page links trace ids there. */
  traceUrl?: string;
  /** The commit this server was built from (`DISPAND_COMMIT`), if its build recorded one: names the runner image Settings gives (`runners/image.ts`). */
  commit?: string;
  /** Where an export's pieces wait, encrypted (`exports/start.ts`): on a disk with room for the largest; the system's own folder when absent. */
  exportsDir?: string;
  /** The clock schedules are computed from (tests set it); the system clock when absent. */
  now?: () => Date;
  /** How often an idle stream asks the install again about its organization (tests set it); `ORGANIZATION_RECHECK_MS` when absent. */
  organizationRecheckMs?: number;
  /** How long `rows.summary` may take (tests set it); 5 seconds when absent. */
  summaryTimeoutMs?: number;
  /**
   * The Job a tool call is made for (`platform/call.ts`): the procedure then runs as the Job's
   * owner, without a session. Set only there, after the call was authorized: nothing built from
   * a request ever carries it.
   */
  job?: { runId: string; ownerId: string; workspaceId: string; agentId: string };
  /**
   * A plugin's update by itself (`plugins/auto-update.ts`): the call runs as `by`, the manager who turned it on, without a
   * session, in the workspace `headers` name (set there); `member` reads their role there live. The update applies only
   * while, under the plugin's lock, it is still set to update as `by` and still holds `contentDigest`, the installed
   * content its preview was compared with, and only to `to`, the commit that preview read. Never a person's own act
   * (`notJob` refuses it). Server-owned; never built from request input.
   */
  autoUpdate?: { by: string; contentDigest: string | null; to?: string };
  /**
   * A fix Stem drafted from a plugin's release notes that its person approved (`plugins/release-notes-job.ts`): the call runs
   * as `by`, the approver, without a session, in the workspace `headers` name; `member` and the procedure read their rights
   * there live, as for their own edit. Never a person's own act (`notJob` refuses it). Server-owned; never built from request input.
   */
  approvedFix?: { by: string };
  /**
   * The change a page asked, made as `by` when they approve it (`pages/requests.ts`): set on the context of their own answer, whose
   * session the gate read already, so the change's call reads their rights in the workspace `headers` name, in the answer's
   * transaction, without reading the session again. Server-owned; never built from request input.
   */
  pageApprover?: { by: string };
  /**
   * The person a procedure already admitted from their session, whose call makes things through other procedures in its own
   * transaction (`plugins/from-template.ts`): `member` reads their role there live, without a second session lookup outside
   * it. Their own act. Server-owned; never built from request input.
   */
  admitted?: { by: string };
  /** Server-owned bindings of a reviewed agent grant; never built from request input. */
  approvedToolTargets?: { toolId: string; target: string; strictTarget?: string }[];
  /** The workflow as it was when the item that saves it was proposed (`workflows_save`): the save refuses one changed since. Server-owned. */
  approvedOver?: { version: number; name: string; digest?: string };
  /** Since when a person held the trigger as the item that changes, deletes or releases it was proposed (`ProposalItem.overHold`). Server-owned. */
  approvedOverHold?: string;
  /** The kinds the item's card named to its approver: it drops no other of its trigger (`triggers/drops.ts`). Server-owned. */
  approvedDropKinds?: DropKinds;
  /** The private accounts the item's card showed its approver: it opens its trigger for no other (`privateUseAfter`). Server-owned. */
  approvedAccounts?: AccountShown[];
  /**
   * The person who approved the proposal item a Job's call makes (`platform/call.ts`), from the
   * approval's answer: `manager` re-checks their role. Server-owned; never built from request input.
   */
  approvedBy?: string;
  /**
   * The plugin's element a create makes (`plugins/setup.ts`): the row is the plugin's from its
   * insert, under this name in it. Server-owned; never built from request input.
   */
  pluginElement?: { pluginId: string; component: string; definition?: PrimitiveDefinition };
  /** The choices a plugin's update gives the field it makes a single select (`plugins/table-apply.ts`). Server-owned; never built from request input. */
  pluginChoices?: Choice[];
  /**
   * The plugin that lists what a create makes, under its definition's key (`plugins/created.ts`): written in the
   * transaction that makes it, so a setup cut in between finds it. Server-owned; never built from request input.
   */
  /** `sha`: the plugin's commit the setup read its definitions at, checked again with the plugin held (`holdPlugin`). */
  pluginRecord?: { pluginId: string; from: string; sha?: string };
  /**
   * A write that holds only while one field still has this value (a Stem decision,
   * `plugins/resolve.ts`): the element's update checks it under its row lock and refuses with
   * CONFLICT otherwise. Server-owned; never built from request input.
   */
  expectField?: { field: string; value: unknown };
  /**
   * The plugin's new values of the element an update changes (`plugins/update-procedures.ts`): kept underneath by that
   * same write, which reads what differs from them as its owner's. Server-owned; never built from request input.
   */
  pluginUpstream?: Record<string, unknown>;
  /**
   * A write that holds only while the whole element is as its caller read it (an approved fix of Stem's,
   * `plugins/release-notes-job.ts`): the `canonicalHash` of its input as read, which an agent's update and a workflow's
   * save check under their row lock, refusing with CONFLICT otherwise. Server-owned; never built from request input.
   */
  expectState?: string;
  /** The built page whose code makes the call (`pages/use.ts`): what it starts isn't started by hand. Server-owned; never built from request input. */
  fromPage?: string;
  /** The tables that page's approved version declares for the call (`pages/use.ts`): what it writes is checked against them as it writes (`tablesOfCaller`). Server-owned. */
  pageTables?: TableScope;
  /**
   * The Audit row of the call that makes this change (a page's `page.used`, `pages/use.ts`; a Job's `platform.call`,
   * `platform/call.ts`), written in the transaction that makes it, given the id the procedure's output names (a start's run):
   * the row commits with the change or not at all. Each procedure a page or a Job may call to change a table, a field or a
   * row, and each start a page may make, calls it as its transaction's last statement. Server-owned.
   */
  auditCall?: (tx: Tx, id?: string, counts?: { items: number }) => Promise<void>;
  /**
   * A page's act through a procedure (`pages/acts.ts`): what it checks, with the item it changes (`id`) locked, and its Audit row,
   * in the transaction that changes it, as its last statement: refused, nothing changes. Server-owned.
   */
  pageAct?: (tx: Tx, id: string) => Promise<void>;
  /** A page's plugin update (`pages/plugin-acts.ts`): the installed commit and content its checks passed on, held again under the plugin's lock. Server-owned. */
  pluginFrom?: { sha: string | null; contentDigest: string | null };
  /**
   * A plugin update that applies only as its preview showed it (`reviewed`), whatever it changes: a page's and an update by
   * itself, whose checks passed on that preview. Server-owned.
   */
  asPreviewed?: boolean;
  /** A page's change of a tool permission: the action's permission as the page showed it, held to under the write's locks. Server-owned. */
  permissionSeen?: "run" | "ask" | "off";
  headers: Headers;
  /** Headers the web server adds to the response (refreshed session cookies). */
  resHeaders: Headers;
};

/** What an authenticated procedure sees. */
export type Context = { db: Db; ownerId: string; secrets: SecretBox };

const procedures = tracer("rpc");
const durations = meter("rpc").histogram("dispand.rpc.duration", { unit: "ms", description: "How long a procedure took" });

/** What a procedure ended as: "ok", the code of the error it answered with, or "error". */
const resultOf = (err: unknown) => (err instanceof ORPCError ? (err.code as string) : "error");

/**
 * Every procedure in a span named after it, called from a request or by a Job's tool alike: its
 * path and how it ended, never its input or its output. The person is added once known.
 */
const traced = os.$context<InitialContext>().middleware(({ path, next }) => {
  // A call in process (a test) may name no path.
  const method = path.join(".") || "rpc";
  const started = performance.now();
  return procedures.startActiveSpan(method, { attributes: { "rpc.method": method } }, async (span) => {
    let result = "ok";
    try {
      return await next();
    } catch (err) {
      result = resultOf(err);
      recordError(span, result);
      // The page gets only "Internal server error" (oRPC hides the rest): its summary goes to the logs.
      if (!(err instanceof ORPCError)) logError("procedure failed", err);
      throw err;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
      durations.record(performance.now() - started, { "rpc.method": method, "dispand.result": result });
    }
  });
});

/** Zod's issue, as oRPC's ValidationError carries it (`issues` are Zod's own). */
type Issue = {
  code: string;
  message?: string;
  path: PropertyKey[];
  origin?: string;
  minimum?: unknown;
  maximum?: unknown;
  divisor?: unknown;
  keys?: string[];
  values?: unknown[];
  params?: MessageValues;
};

/** An input its schema rejected, as the message of its first issue: `validation.<code>`, the field's path and limits as values. */
export function validationKey(issue: Issue): Message {
  const field = issue.path.map(String).join(".") || "input";
  const limit = (bound: unknown) => (typeof bound === "bigint" ? Number(bound) : typeof bound === "number" ? bound : String(bound));
  switch (issue.code) {
    case "too_small":
    case "too_big": {
      const bound = limit(issue.code === "too_small" ? issue.minimum : issue.maximum);
      const of = issue.origin === "string" ? "string" : issue.origin === "array" || issue.origin === "set" ? "array" : "number";
      if (of !== "number") return { key: `validation.${issue.code}.${of}`, values: { field, count: bound } };
      return { key: `validation.${issue.code}.number`, values: issue.code === "too_small" ? { field, minimum: bound } : { field, maximum: bound } };
    }
    case "not_multiple_of":
      return { key: "validation.not_multiple_of", values: { field, divisor: limit(issue.divisor) } };
    case "unrecognized_keys":
      return { key: "validation.unrecognized_keys", values: { field, keys: (issue.keys ?? []).join(", ") } };
    case "invalid_value":
      return { key: "validation.invalid_value", values: { field, values: (issue.values ?? []).map(String).join(", ") } };
    case "invalid_type":
    case "invalid_format":
    case "invalid_union":
    case "invalid_key":
    case "invalid_element":
      return { key: `validation.${issue.code}`, values: { field } };
    default:
      return { key: "validation.custom", values: { field } };
  }
}

/** A rejected input answers with the keyed message of its first issue, in every language the page speaks. */
export const validation = os.$context<object>().middleware(async ({ next }) => {
  try {
    return await next();
  } catch (err) {
    const cause: unknown = err instanceof ORPCError && err.code === "BAD_REQUEST" ? err.cause : undefined;
    const issue = cause instanceof ValidationError ? (cause.issues[0] as Issue | undefined) : undefined;
    if (!issue) throw err;
    // A refinement's own message (a key, or words of an area not yet keyed) is kept; zod's default is not one.
    if (issue.code === "custom" && issue.message && issue.message !== "Invalid input") {
      if (isMessageKey(issue.message)) throw new ORPCError("BAD_REQUEST", message(issue.message, issue.params));
      throw new ORPCError("BAD_REQUEST", external(issue.message));
    }
    const { key, values } = validationKey(issue);
    throw new ORPCError("BAD_REQUEST", message(key, values));
  }
});

/**
 * A refusal of the workspace limit (`dispand_workspace_limit()`, SQLSTATE P0D01) as FORBIDDEN with
 * its message, when the database names a known message key; anything else is left as it is.
 */
export function limitRefusal(error: unknown): ORPCError<"FORBIDDEN", unknown> | undefined {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | undefined)?.cause;
  if (cause?.code !== "P0D01" || typeof cause.message !== "string" || !isMessageKey(cause.message)) return undefined;
  return new ORPCError("FORBIDDEN", message(cause.message));
}

/** Every procedure answers a limit refusal, and a held workspace's (`heldRefusal`), with its message, whichever write hit it. */
const limits = os.$context<InitialContext>().middleware(async ({ next }) => {
  try {
    return await next();
  } catch (err) {
    throw limitRefusal(err) ?? heldRefusal(err) ?? err;
  }
});

/** How deep an input may nest: no procedure's input comes near it, and the walk below holds at most this many containers. */
const MAX_INPUT_DEPTH = 1000;

/**
 * Why `input` can't go on to its schema, as the message naming the field: a string or a key
 * PostgreSQL can't store (`storable`: a NUL, a lone surrogate), or a container nested deeper than
 * `MAX_INPUT_DEPTH`; undefined if neither. No schema has read the input yet and anyone may have
 * sent it: the walk keeps its own stack of the containers it is in, each at its next entry, and
 * refuses a container past that depth, so whatever the input's shape it holds no more than that
 * many. A file has no entries: an upload passes.
 */
export function inputRefusal(input: unknown): Message | undefined {
  type Open = { value: Record<string, unknown>; keys: string[] | undefined; size: number; next: number };
  const open: Open[] = [];
  const path = () => open.map((o) => o.keys?.[o.next - 1] ?? o.next - 1).join(".") || "input";
  const unstorable = (): Message => ({ key: "validation.unstorable", values: { field: path() } });
  let value = input;
  for (;;) {
    if (typeof value === "string" && !storable(value)) return unstorable();
    if (typeof value === "object" && value !== null) {
      if (open.length === MAX_INPUT_DEPTH) return { key: "validation.tooDeep", values: { field: path(), maximum: MAX_INPUT_DEPTH } };
      const keys = Array.isArray(value) ? undefined : Object.keys(value);
      // For a key, the path of the object holding it.
      if (keys && !keys.every(storable)) return unstorable();
      open.push({ value: value as Record<string, unknown>, keys, size: keys ? keys.length : (value as unknown[]).length, next: 0 });
    }
    let top = open.at(-1);
    while (top && top.next === top.size) {
      open.pop();
      top = open.at(-1);
    }
    if (!top) return undefined;
    value = top.value[top.keys ? top.keys[top.next]! : top.next];
    top.next += 1;
  }
}

/**
 * Refuses what PostgreSQL can't store before any schema or query reads it, wherever it is in the
 * input: a plain `z.string()` id would reach its query and fail there, a 500. The rule the runner
 * protocol holds every string to (`storable`).
 */
/** A failure that carries its message for a person (`SayError`) as the error that answers with its code and that message; any other as it is. */
export const saidError = (err: unknown): unknown => (err instanceof SayError ? new ORPCError(err.code, message(err.say.key, err.say.values)) : err);
/** Answers with it from anywhere in a procedure, but a stream's own body, which goes on after it. */
const said = os.$context<InitialContext>().middleware(async ({ next }) => {
  try {
    return await next();
  } catch (err) {
    throw saidError(err);
  }
});

export const storableInput = os.$context<object>().middleware(({ next }, input) => {
  const refused = inputRefusal(input);
  if (refused) throw new ORPCError("BAD_REQUEST", message(refused.key, refused.values));
  return next();
});

export const base = os.$context<InitialContext>().use(traced).use(said).use(validation).use(storableInput).use(limits);

type Place = { organizationId: string; workspaceId: string };
/** What `signedIn` adds: who calls, and for a Job, where its run is. */
type SignedIn = Pick<Context, "ownerId"> & { actorId: string; jobPlace: Place | undefined };
/** What `member` and `manager` give a procedure: who acts and where, never an owner to filter by. */
export type Admitted<R extends ReadingRole = Role> = { actorId: string; jobPlace: Place | undefined; access: Access<R> };

const noWorkspace = () => new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));
const readOnly = () => new ORPCError("FORBIDDEN", message("workspace.readOnly"));

/**
 * Who calls: a trusted Job (set by `platform/call.ts`), placed from its run row under SYSTEM, or the
 * session's person. Opens no scope.
 */
async function identify(context: InitialContext): Promise<{ ownerId: string; jobPlace: Place | undefined }> {
  if (context.job) {
    annotate({ "dispand.owner.id": context.job.ownerId, "dispand.job.id": context.job.runId });
    // The Job's run row places it (read under SYSTEM, as its token was): its call runs in that workspace, never in its person's.
    const placed = await placeOfRun(context.db, context.job.runId);
    if (placed?.workspaceId !== context.job.workspaceId) throw noWorkspace();
    return { ownerId: context.job.ownerId, jobPlace: placed };
  }
  if (context.autoUpdate) {
    annotate({ "dispand.owner.id": context.autoUpdate.by });
    return { ownerId: context.autoUpdate.by, jobPlace: undefined };
  }
  if (context.approvedFix) {
    annotate({ "dispand.owner.id": context.approvedFix.by });
    return { ownerId: context.approvedFix.by, jobPlace: undefined };
  }
  if (context.pageApprover) {
    annotate({ "dispand.owner.id": context.pageApprover.by });
    return { ownerId: context.pageApprover.by, jobPlace: undefined };
  }
  if (context.admitted) return { ownerId: context.admitted.by, jobPlace: undefined };
  const { headers, response: session } = await context.auth.api.getSession({
    headers: context.headers,
    returnHeaders: true,
  });
  for (const cookie of headers.getSetCookie()) context.resHeaders.append("set-cookie", cookie);
  if (!session) throw new ORPCError("UNAUTHORIZED", message("auth.signIn"));
  annotate({ "dispand.owner.id": session.user.id });
  return { ownerId: session.user.id, jobPlace: undefined };
}

/**
 * Resolves a session or trusted Job identity. Each scoped procedure checks its own resource. A
 * person alone: their own memberships, until a middleware below admits them to a workspace; a Job
 * in its run's workspace.
 */
export const signedIn = os.$context<InitialContext>().middleware(async ({ context, next }) => {
  const { ownerId, jobPlace } = await identify(context);
  return inScope({ userId: ownerId, ...jobPlace }, () => next({ context: { ownerId, actorId: ownerId, jobPlace } satisfies SignedIn }));
});

/**
 * The gate `member` and `reader` are, by whom `roleIn` gives a role.
 * Admits a person with a role in the workspace the request names (`resolveWorkspace`), read live
 * on every call. A Job is admitted in its run's workspace as a member, whatever the request says,
 * with no membership join: a removed starter's Job keeps going. What follows gets the access and
 * the actor, never an owner: data is the workspace's, whoever made it. Once admitted, an
 * organization the install refuses answers its refusal (`workspace/gate.ts`). Refused, a person who
 * only reads the workspace is told so; anyone else, that it isn't found.
 */
const gate = <R extends ReadingRole>(roleIn: (...asked: Parameters<typeof authorizeReading>) => Promise<R | null>) =>
  os.$context<InitialContext>().middleware(async ({ context, next }) => {
    const { ownerId: actorId, jobPlace } = await identify(context);
    if (jobPlace) {
      refuseOrganization(context.db, jobPlace.organizationId);
      const admitted: Admitted<R | "member"> = { actorId, jobPlace, access: { ...jobPlace, userId: actorId, role: "member" } };
      return inScope({ userId: actorId, ...jobPlace }, () => next({ context: admitted }));
    }
    const [named, role, reads] = await inScope({ userId: actorId }, async () => {
      const named = await resolveWorkspace(context.db, actorId, context.headers);
      const role = named && (await roleIn(context.db, actorId, named.organizationId, named.workspaceId));
      const reads = named && !role && (await authorizeReading(context.db, actorId, named.organizationId, named.workspaceId)) === "reader";
      return [named, role, reads] as const;
    });
    if (reads) throw readOnly();
    if (!named || !role) throw noWorkspace();
    refuseOrganization(context.db, named.organizationId);
    const admitted: Admitted<R | "member"> = { actorId, jobPlace, access: { ...named, userId: actorId, role } };
    return inScope({ userId: actorId, ...named }, () => next({ context: admitted }));
  });

/** A person with a role there, a reader never, or a Job (`gate`). */
export const member = gate(authorize);

/** `member`, and a person who only reads the workspace: only for the procedures of `READER_PROCEDURES`. */
export const reader = gate(authorizeReading);

/**
 * Every procedure on the `reader` gate, by its path (`rpc/scopes.test.ts` holds the two equal). Before one joins: what it
 * returns names no agent, tool address, conversation, Job or person's contact to a reader, and it changes nothing
 * but what is the reader's own.
 */
export const READER_PROCEDURES: string[] = [
  "tables.list",
  "tables.get",
  "rows.list",
  "rows.summary",
  "rows.get",
  "rows.stream",
  // The pages open to them, without the agent's name or id.
  "pages.list",
  "pages.get",
  // The call a page's code makes passes its own procedure's gate: a reader's write is refused there.
  "pages.use",
  // Only the pages open to them, and tables.
  "search.resources",
  // Only their own access tokens, to see and revoke.
  "accessTokens.list",
  "accessTokens.revoke",
];

/**
 * The person a Job acts for, read from how it started, whatever its agent: the one who started it
 * themselves (`startedByHand`); what a schedule, a poll, an event, a consult or a page's code fired, for no one.
 */
async function personBehind(db: Db, runId: string): Promise<string | null> {
  const [row] = await db.select({ cause: runs.cause, ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
  return row && startedByHand(row.cause) ? row.ownerId : null;
}

/**
 * A member who manages the workspace: its manager or the organization's owner. We decided a Job has
 * the rights of the person it acts for, read at each call: it passes while the person who started it,
 * or the approver of the proposal item it makes (`approvedBy`), manages the workspace. Changes that
 * need a proposal still do (`platform/call.ts`, a tool's `grant`).
 */
export const manager = member.concat(async ({ context, next }) => {
  if (!(await manages(context))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
  return next();
});

/** Whether `manager` admits a caller `member` did: for a member's read that gives a manager more. */
export async function manages(context: Pick<InitialContext, "db" | "job" | "approvedBy"> & Admitted): Promise<boolean> {
  const managing = (role: Access["role"]) => role === "owner" || role === "manager";
  const { organizationId, workspaceId } = context.access;
  const personManages = async (userId: string) => managing(await inScope({ userId }, () => authorize(context.db, userId, organizationId, workspaceId)));
  // A Job has the rights of the person it acts for (`personBehind`), read now, or of whoever
  // approved the proposal item it makes. A run with no person behind it has none.
  const persons = [context.job ? await personBehind(context.db, context.job.runId) : null, context.approvedBy].filter((id): id is string => !!id);
  if (!context.jobPlace) return managing(context.access.role);
  for (const userId of persons) if (await personManages(userId)) return true;
  return false;
}

/**
 * A member who holds `permission` now (`can`, `workspace/permissions.ts`). As for `manager`, a Job holds what the person
 * it acts for holds, read at each call, or the approver of the proposal item it makes.
 */
// Named, so the record's type is its own: the packed declarations then compile on their own (`check-declarations.mjs`).
const permit = (permission: Permission) =>
  os.$context<InitialContext & Admitted>().middleware(async ({ context, next }) => {
    if (!(await holds(context, permission))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    return next();
  });
export const permitted = Object.fromEntries(PERMISSIONS.map((permission) => [permission, permit(permission)])) as Record<Permission, ReturnType<typeof permit>>;
/**
 * `permitted` for a Job alone: a person changes their own items as the procedure checks, a Job (its tool) only while its
 * person or approver holds `permission`, as before anyone could add their own (`harnesses.setLimit`).
 */
const permitJob = (permission: Permission) =>
  os.$context<InitialContext & Admitted>().middleware(async ({ context, next }) => {
    if (context.jobPlace && !(await holds(context, permission))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    return next();
  });
export const jobPermitted = Object.fromEntries(PERMISSIONS.map((permission) => [permission, permitJob(permission)])) as Record<
  Permission,
  ReturnType<typeof permitJob>
>;

/** Whether the caller holds `permission` as the request admitted them, a Job as the member it is, a Read-only person holding nothing: `can` with the role already read. */
export const allowed = (
  context: Pick<InitialContext, "db"> & { access: Pick<Access<ReadingRole>, "workspaceId" | "userId" | "role"> },
  permission: Permission,
): Promise<boolean> =>
  can(context.db, context.access.workspaceId, context.access.userId, permission, context.access.role === "reader" ? null : context.access.role);

/** Whether `permitted[permission]` admits a caller `member` did: for a member's read that gives more to whoever holds it. */
export async function holds(context: Pick<InitialContext, "db" | "job" | "approvedBy"> & Admitted, permission: Permission): Promise<boolean> {
  const { organizationId, workspaceId } = context.access;
  if (!context.jobPlace) return can(context.db, workspaceId, context.access.userId, permission, context.access.role);
  const persons = [context.job ? await personBehind(context.db, context.job.runId) : null, context.approvedBy].filter((id): id is string => !!id);
  for (const userId of persons) {
    // Their role read under them alone, as `manages` does; their teams in the run's workspace.
    const role = await inScope({ userId }, () => authorize(context.db, userId, organizationId, workspaceId));
    if (await can(context.db, workspaceId, userId, permission, role)) return true;
  }
  return false;
}

/**
 * The owner of the organization the request names, read live under the person alone; what follows
 * runs in the organization's scope, with no workspace. Never a Job. Once admitted, an organization
 * the install refuses answers its refusal.
 */
export const orgOwner = signedIn.concat(async ({ context, next }) => {
  const organizationId = context.headers.get(ORGANIZATION_HEADER);
  if (context.job || !organizationId || !(await inScope({ userId: context.ownerId }, () => authorizeOrganization(context.db, context.ownerId, organizationId))))
    throw noWorkspace();
  refuseOrganization(context.db, organizationId);
  return inScope({ userId: context.ownerId, organizationId }, () =>
    next({ context: { access: { organizationId, userId: context.ownerId, role: "owner" as const } } }),
  );
});

/**
 * Refuses a Job: what follows is a person's own act, from their own session, never an agent's (nor an automatic one, `autoUpdate`).
 * It comes after the gate that admits the caller, so whoever may not call at all gets that gate's
 * answer first. The one way a procedure refuses a Job as such (`rpc/scopes.test.ts`).
 */
export const notJob = os.$context<InitialContext>().middleware(({ context, next }) => {
  if (context.job) throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
  if (context.autoUpdate || context.approvedFix) throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
  return next();
});

// Each procedure starts from the base named for whom it admits, so its gate reads where it is defined.
/** Anyone signed in, a person or a Job (`signedIn`): the procedure checks its own resource. */
export const signedInProcedure = base.use(signedIn);
/** Someone who may read the workspace the request names, a reader included, or a Job in its run's (`reader`). */
export const readerProcedure = base.use(reader);
/** A member of the workspace the request names, or a Job in its run's (`member`). */
export const memberProcedure = base.use(member);
/** A member who manages the workspace, or a Job while the person behind it does (`manager`): a managers-only table's own gates, until tables take access lists. */
export const managerProcedure = base.use(manager);
/** A member who holds `permission`, or a Job while the person behind it does (`member`, then `permitted`). Not a base of its own: one per permission. */
export const permittedTo = (permission: Permission) => base.use(member).use(permitted[permission]);
/** The owner of the organization the request names, never a Job (`orgOwner`). */
export const orgOwnerProcedure = base.use(orgOwner);

/**
 * A stream's body runs in whoever calls `next()`, with no scope, long after the middlewares
 * returned: each of its reads re-admits the caller first. The session must still be the one that
 * opened the stream (a Job's call has none to check), then `admit`, under the person alone, gives
 * the workspace the read runs in, or throws. So a stream ends on its next read once either is gone.
 * Once a first `admit` admitted the person to a workspace, a later one may re-admit them in that
 * workspace's scope (`runs.stream`, in one statement). `read` gets what `admit` gave.
 */
export async function inStreamScope<T, P extends Place>(
  context: InitialContext & { ownerId: string },
  admit: () => Promise<P>,
  read: (admitted: P) => Promise<T>,
): Promise<T> {
  if (!context.job) {
    // Checked, never renewed: a stream can't hand the browser a refreshed cookie.
    const session = await context.auth.api.getSession({ headers: context.headers, query: { disableRefresh: true } });
    if (session?.user.id !== context.ownerId) throw new ORPCError("UNAUTHORIZED", message("auth.signIn"));
  }
  const placed = await inScope({ userId: context.ownerId }, admit);
  // Only once admitted: an outsider keeps getting what `admit` answers.
  const refused = organizationRefusal(context.db, placed.organizationId, "stream");
  if (refused) throw refused;
  return inScope({ userId: context.ownerId, organizationId: placed.organizationId, workspaceId: placed.workspaceId }, () => read(placed));
}

/** How often an open stream asks the install again whether its organization is refused, while no event comes. */
export const ORGANIZATION_RECHECK_MS = 30_000;

/**
 * A stream's `wait` for its next event, unless the install refuses `organizationId()` first: the
 * hook alone is asked every `ORGANIZATION_RECHECK_MS` meanwhile (no read, no yield). Once it
 * refuses, `readmit` (the stream's `inStreamScope` with nothing to read) runs, so someone removed
 * meanwhile gets `admit`'s answer, and a member the refusal: the stream ends with it, not as done,
 * and its `finally` ends its subscription. Without a refusal on the install, `wait` as it is: no timer.
 */
export async function untilRefused<T>(context: InitialContext, organizationId: () => string, readmit: () => Promise<unknown>, wait: Promise<T>): Promise<T> {
  if (!refuses(context.db)) return wait;
  let waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refused = new Promise<never>((_, reject) => {
    const tick = () => {
      if (waiting)
        timer = setTimeout(() => {
          if (refusalOf(context.db, organizationId())) void readmit().then(tick, reject);
          else tick();
        }, context.organizationRecheckMs ?? ORGANIZATION_RECHECK_MS);
    };
    tick();
  });
  try {
    return await Promise.race([wait, refused]);
  } finally {
    waiting = false;
    clearTimeout(timer);
  }
}

/**
 * Runs `read` in the workspace `placed` names, read under SYSTEM from the row a procedure was
 * asked about, once the caller is admitted there: a Job in its own run's workspace only, a person
 * whom `authorize` (under the person alone) gives a role there. Otherwise `notFound`, as for a row
 * that isn't there. Once admitted, an organization the install refuses answers its refusal.
 */
export async function inPlacedScope<T>(
  context: InitialContext & { ownerId: string },
  placed: Place | undefined,
  notFound: () => ORPCError<string, unknown>,
  read: () => Promise<T>,
): Promise<T> {
  const admitted =
    placed &&
    (context.job
      ? placed.workspaceId === context.job.workspaceId
      : await inScope({ userId: context.ownerId }, () => authorize(context.db, context.ownerId, placed.organizationId, placed.workspaceId)));
  if (!admitted) throw notFound();
  refuseOrganization(context.db, placed.organizationId);
  return inScope({ userId: context.ownerId, ...placed }, read);
}
