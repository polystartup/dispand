import { ORPCError } from "@orpc/server";
import { and, asc, eq, exists, inArray, isNull, ne, not, or, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";
import { whoToAsk } from "./who-to-ask.ts";
import { beforeRemoval } from "../agents/audit.ts";
import { askAgain } from "../agents/tool-ask.ts";
import { toolHolder } from "../agents/usage.ts";
import { McpServerName } from "@dispand/runner-protocol";
import {
  agentTools,
  agents,
  questions,
  runs,
  SETUP_STEP_STATES,
  SIGN_IN_MODES,
  type SignInMode,
  tools as toolsTable,
  toolSignInAgents,
  toolSignIns,
  triggers,
  workspaceMembers,
} from "../db/schema.ts";
import { roleIn } from "../workspace/authorize.ts";
import { privatePerson } from "../workspace/private-person.ts";
import type { AuditDetails } from "../audit/model.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { recordSignedIn } from "../audit/tool-call.ts";
import { isServed, withServed } from "../git/actions.ts";
import type { Tx } from "../db/client.ts";
import { lockAgents, lockTriggers } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { logError } from "../log.ts";
import { external, message, type MessageKey, SayError } from "../messages/index.ts";
import { allowed, holds, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { hasLevel, ownerNow } from "../access/items.ts";
import { editsAccount, fixedAccount, openAccount } from "./access.ts";
import { blocksSetup, setupReadiness } from "../platform/readiness.ts";
import { postponeSetup } from "../platform/setup-inbox.ts";
import { tickStep } from "../platform/setup-steps.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import type { Db } from "../db/client.ts";

/** Who asks, for a tool lookup: a tool whose shared account they can't use reads as missing. */
const seen = (context: Parameters<typeof triggerReader>[0] extends infer C ? Omit<C, "db"> : never, db: Db | Tx) => triggerReader({ ...context, db });

/**
 * Refuses a change to the tool to whoever may not make it, on an account they can use (one they can't reads as missing): Set up
 * tools, as `holds` reads it. A rename alone, of a shared account, also to a person who connected it or owns it (`editsAccount`):
 * where its calls go and with which credentials stays with who sets up tools.
 */
async function refuseEdit(context: Pick<InitialContext, "job" | "approvedBy"> & Admitted & { db: Db | Tx }, toolId: string, renameOnly = false) {
  const { workspaceId } = context.access;
  if (!(await hasLevel(seen(context, context.db), workspaceId, { kind: "account", id: toolId }, "view")))
    throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  if (await holds(context, "tools")) return;
  const renames = renameOnly && !context.jobPlace && !(await fixedAccount(context.db, toolId));
  if (!renames || !(await editsAccount(context.db, workspaceId, context.actorId, toolId))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
}
import { readableRun, runNotFound, stillReadable } from "../workspace/access.ts";
import { can } from "../workspace/permissions.ts";
import { CATALOG, catalogEntry, declaredActions, defaultDisabled, fillHeaders, MissingSetting, runnerSnippet, searchCatalog } from "./catalog.ts";
import { IMAP_ENTRY, MAIL_SCHEME, mailTool } from "./mail/address.ts";
import { AUTHS, ToolError, TRANSPORTS } from "./mcp.ts";
import {
  emptyState,
  endOwn,
  endSignIns,
  enteredClient,
  newSignIn,
  noSignIn,
  oauthStep,
  oauthStore,
  openState,
  ownKey,
  personStore,
  replaceOwn,
  sameTarget,
  sealOwn,
  sealState,
  signInChange,
} from "./oauth-store.ts";
import { refreshTurn } from "./oauth-provider.ts";
import { pollableActions, pollableNames } from "./pollable.ts";
import { endAskedApart } from "./ask-later.ts";
import { renewChats } from "./sign-in-for.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import type { SecretBox } from "../secrets.ts";
import { overriddenAfter, refuseOwnDelete } from "../plugins/overrides.ts";
import { refuseMoveOnPersonsHold } from "../triggers/procedures.ts";
import { freeName } from "../plugins/names.ts";
import {
  Row,
  headerAad,
  MAX_HEADERS,
  originOf,
  Name,
  Url,
  oneLine,
  HeaderValue,
  Headers,
  STAYS,
  bad,
  ToolView,
  views,
  view,
  normalize,
  checkTarget,
  find,
  askToSignIn,
  nameTaken,
  toolTarget,
  refreshActions,
  refreshRunnerActions,
  refreshAny,
  signInBy,
  recordToolLife,
  openMailbox,
  sealMailbox,
  type Mailbox,
  requireRunnerTool,
  authOf,
  NO_OAUTH,
  toolColumn,
  createTool,
  insertTool,
  retarget,
  splitSecretUrl,
  urlAad,
  listedAt,
  Reviewed,
  reviewToken,
  unchangedSince,
} from "./store.ts";

/** A tool's sealed URL, or null when it no longer opens. */
function openedUrl(row: Row, secrets: SecretBox): string | null {
  try {
    return (JSON.parse(secrets.open(row.urlSealed!, urlAad(row.id))) as { url: string }).url;
  } catch {
    return null;
  }
}

/** Whose account a new tool signs in with, for good, shared unless said: private ones only for one that signs in with OAuth. */
const signInMode = z.enum(SIGN_IN_MODES).optional();
/** What a catalog entry's settings form sends (`entryTarget`). */
const Settings = z.record(z.string().max(64), HeaderValue).refine((s) => Object.keys(s).length <= MAX_HEADERS, "tools.settingsMax" satisfies MessageKey);

const RunnerTool = z.object({
  kind: z.literal("runner"),
  name: Name,
  runnerId: z.string().max(100),
  runnerTool: McpServerName,
  /** The runner entry of the catalog it was set up from: its flags, the actions a poll may read and its poll preset. */
  catalogId: z
    .string()
    .max(64)
    .refine((id) => catalogEntry(id)?.kind === "runner", "tools.notRunnerEntry" satisfies MessageKey)
    .optional(),
  signInMode,
});

/** Saves a runner tool, once its runner reports the server; its actions are then listed by the runner. */
async function createRunnerTool(context: Pick<InitialContext, "db" | "hub" | "job" | "secrets" | "tools"> & Admitted, input: z.infer<typeof RunnerTool>) {
  if (input.signInMode === "private") bad("tools.notOauth");
  await requireRunnerTool(context.db, context.access.workspaceId, input.runnerId, input.runnerTool);
  const entry = catalogEntry(input.catalogId);
  const row = await context.db.transaction(async (tx) => {
    const [made] = await tx
      .insert(toolsTable)
      .values({
        id: newId("tool"),
        ownerId: context.actorId,
        workspaceId: context.access.workspaceId,
        name: input.name,
        kind: "runner",
        runnerId: input.runnerId,
        runnerTool: input.runnerTool,
        catalogId: entry?.id ?? null,
        pollable: entry?.pollable ?? null,
        disabled: defaultDisabled(entry ?? {}),
      })
      .returning()
      .catch((e: unknown) => nameTaken(e, input.name));
    await recordToolLife(tx, context, "tool.created", made!);
    return made!;
  });
  return view(context, await refreshRunnerActions(context.db, context.hub, row));
}

const create = permittedTo("tools")
  .input(
    z.union([
      RunnerTool,
      z.object({
        kind: z.literal("http").optional(),
        name: Name,
        url: Url,
        transport: z.enum(TRANSPORTS),
        headers: Headers,
        auth: z.enum(AUTHS).optional(),
        signInMode,
      }),
    ]),
  )
  .handler(({ input, context }) => {
    if (input.kind === "runner") return createRunnerTool(context, input);
    const { name, url, transport, headers, auth, signInMode } = input;
    return createTool(context, { name, url, transport, headers, oauth: auth === "oauth", signInMode });
  });

/**
 * Adds a tool by its address alone: a name, a URL without credentials, a transport. What an
 * agent may propose (a person approves the address before anything is fetched from it); the
 * owner enters the server's headers afterwards, on the tool's page.
 */
const add = permittedTo("tools")
  .input(
    z.strictObject({
      name: Name,
      // An agent never handles a tool's credentials: no user name and password, nor a query parameter holding a secret.
      url: Url.refine((u) => URL.canParse(u) && splitSecretUrl(u).secretUrl === undefined, "tools.urlCredentials" satisfies MessageKey),
      transport: z.enum(TRANSPORTS),
    }),
  )
  .handler(({ input, context }) => createTool(context, { ...input, headers: {} }));

/** The catalog's entries, searched by name and description. Templates and setting names only: no value. */
const catalog = memberProcedure.input(z.object({ query: z.string().max(100).optional() })).handler(({ input }) => searchCatalog(input.query));

type HttpEntry = Extract<(typeof CATALOG)[number], { kind: "http" }>;

/** A tool's fields from an HTTP entry: its address, the actions it declares, and what polls may read. */
const fromEntry = (entry: HttpEntry, name: string | undefined) => ({
  name: name ?? entry.name,
  url: entry.url,
  transport: entry.transport,
  headers: {},
  catalogId: entry.id,
  pollable: entry.pollable,
  disabled: defaultDisabled(entry),
  actions: withServed(entry.id, declaredActions(entry)),
});

/** A listing's failure as the caller's refusal, in Dispand's words. */
function refused(error: unknown): never {
  if (error instanceof ToolError) bad(error.say.key, error.say.values);
  throw error;
}

/**
 * An HTTP entry's address and headers from what was entered: its own address and its header
 * templates filled, or for an IMAP mailbox, the address built from its servers and its user and
 * password as headers (`mail/address.ts`), with the mailbox's address as the tool's name.
 */
function entryTarget(entry: HttpEntry, settings: Record<string, string>): { url: string; headers: Record<string, string>; name?: string } {
  if (entry.id === IMAP_ENTRY) {
    const mail = mailTool(settings);
    if ("key" in mail) bad(mail.key, "values" in mail ? mail.values : undefined);
    if (!mail.password.trim()) bad("tools.settingMissing", { label: entry.settings.find((s) => s.key === "password")!.label });
    return { url: mail.url, headers: { address: mail.name, user: mail.user, password: mail.password }, name: mail.name };
  }
  try {
    return { url: entry.url, headers: fillHeaders(entry, settings) };
  } catch (error) {
    if (error instanceof MissingSetting) bad("tools.settingMissing", { label: error.label });
    throw error;
  }
}

/**
 * Installs a catalog entry: an HTTP entry becomes a tool with its headers filled from `settings`
 * (and sealed); a runner entry only gives the snippet to add to the runner's config, with
 * placeholders, since its keys stay on the owner's machine.
 */
const installFromCatalog = permittedTo("tools")
  .input(
    z.object({
      catalogId: z.string().max(64),
      name: Name.optional(),
      settings: Settings,
      signInMode,
    }),
  )
  .handler(async ({ input, context }): Promise<{ tool: ToolView } | { runnerSnippet: string }> => {
    const entry = CATALOG.find((e) => e.id === input.catalogId);
    if (!entry) throw new ORPCError("NOT_FOUND", message("tools.notInCatalog"));
    // Before a mailbox signs in, below.
    // A mailbox's sign-in is each person's own too: their address and app password (`saveOwnMailbox`).
    if (input.signInMode === "private" && (entry.kind === "runner" || (!entry.oauth && entry.id !== IMAP_ENTRY))) bad("tools.notOauth");
    if (entry.kind === "runner") return { runnerSnippet: runnerSnippet(entry) };
    // An OAuth entry is connected afterwards, on the tool's page, with the owner's own client.
    if (entry.oauth) return { tool: await createTool(context, { ...fromEntry(entry, input.name), oauth: true, signInMode: input.signInMode }) };
    const { url, headers, name } = entryTarget(entry, input.settings);
    // A mailbox signs in before it is added: a refused password or server is said on the form, and nothing is left half made.
    const asked = new Date();
    const listed =
      entry.id === IMAP_ENTRY ? await context.tools.listActions({ url, transport: entry.transport, headers, catalogId: entry.id }).catch(refused) : [];
    // The workspace's one tool of private mailboxes, holding no mailbox: the installer's own is theirs, as each member's will be.
    if (input.signInMode === "private") {
      const row = await context.db.transaction(async (tx) => {
        // Who may add it, read again now that the mailbox answered.
        if (!(await can(tx, context.access.workspaceId, context.actorId, "tools"))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
        const taken = await tx.select({ name: toolsTable.name }).from(toolsTable).where(eq(toolsTable.workspaceId, context.access.workspaceId));
        const named = input.name ?? freeName(new Set(taken.map((t) => t.name.toLowerCase())), entry.name, "private");
        // What the mailbox just listed, stored as any listing is (`listedAt`): when, and what the install left out, such as sending.
        const made = await insertTool(tx, context.secrets, context.actorId, context.access.workspaceId, {
          ...fromEntry(entry, named),
          signInMode: "private",
          listed: listedAt(asked, listed, entry.id),
        });
        await recordToolLife(tx, context, "tool.created", made);
        await saveOwnMailbox(tx, context, made, { url, headers });
        return made;
      });
      return { tool: await view(context, row) };
    }
    const tool = await createTool(context, { ...fromEntry(entry, input.name ?? name), url, headers });
    return { tool };
  });

/**
 * Adds a catalog entry's tool with no credential: what an agent may propose. An HTTP entry is
 * added with the actions its entry declares, so their flags and poll triggers can be set before
 * its owner signs in on the tool's page (`signInPath`): enters its settings, or connects it. A
 * runner entry is refused when proposed, with the snippet its owner adds on their machine.
 */
const addFromCatalog = permittedTo("tools")
  .input(
    z.strictObject({
      catalogId: z
        .string()
        .max(64)
        .superRefine((id, ctx) => {
          const entry = catalogEntry(id);
          if (!entry) ctx.addIssue({ code: "custom", message: "tools.catalogNotListed" satisfies MessageKey });
          else if (entry.id === IMAP_ENTRY)
            ctx.addIssue({ code: "custom", message: "tools.mail.onlyPerson" satisfies MessageKey, params: { name: entry.name } });
          else if (entry.kind === "runner" && entry.server.sandbox)
            // No snippet: an older runner refuses its whole config with it; the catalog shows it once a runner takes it.
            ctx.addIssue({ code: "custom", message: "tools.catalogOnMachineImage" satisfies MessageKey, params: { name: entry.name } });
          else if (entry.kind === "runner") {
            ctx.addIssue({
              code: "custom",
              message: "tools.catalogOnMachine" satisfies MessageKey,
              params: { name: entry.name, snippet: runnerSnippet(entry) },
            });
          }
        }),
      name: Name.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const entry = catalogEntry(input.catalogId) as HttpEntry;
    return createTool(context, { ...fromEntry(entry, input.name), headers: {}, oauth: entry.oauth !== undefined });
  });

/**
 * Fills a catalog tool's settings (its key), sealed in its headers as its entry says, then
 * lists its actions: the first listing that succeeds replaces the ones it was added with.
 */
const fillSettings = memberProcedure
  .input(
    z.object({
      id: z.string(),
      settings: Settings,
      /** The caller's conversation whose setup card saves them: its agent carries on once the step is done. */
      runId: z.string().max(100).optional(),
      /** The tool's `reviewed` as the page opened on it: refused when its address or sign-in changed since. */
      reviewed: Reviewed.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.runId !== undefined) await ownRun(context, input.runId);
    await refuseEdit(context, input.id);
    const current = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
    const entry = catalogEntry(current.catalogId);
    if (current.kind !== "http" || entry?.kind !== "http" || entry.settings.length === 0 || current.auth === "oauth") bad("tools.noSettings");
    const { url, headers } = entryTarget(entry, input.settings);
    // Still at the address the settings give (a tool pointed elsewhere loses its entry), and only there.
    if (current.url !== url || current.transport !== entry.transport || current.urlSealed !== null) bad("tools.addressChanged");
    checkTarget(url, true);
    const headersSealed = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name, context.secrets.seal(value, headerAad(current.id, name, url))]),
    );
    const row = await context.db.transaction(async (tx) => {
      unchangedSince(await find(tx, context.access.workspaceId, current.id, true, seen(context, tx)), input.reviewed);
      const [row] = await tx
        .update(toolsTable)
        .set({ headersSealed, auth: authOf(false, headersSealed) })
        // Only while it still calls the address checked above: a change meanwhile saves nothing.
        .where(
          and(
            eq(toolsTable.id, current.id),
            eq(toolsTable.workspaceId, context.access.workspaceId),
            eq(toolsTable.url, url),
            isNull(toolsTable.urlSealed),
            eq(toolsTable.transport, entry.transport),
            eq(toolsTable.catalogId, entry.id),
            ne(toolsTable.auth, "oauth"),
          ),
        )
        .returning();
      if (row) await recordSignedIn(tx, calledBy(context), row.id);
      return row;
    });
    if (!row) throw new ORPCError("CONFLICT", message("tools.changed"));
    const fresh = await refreshActions(context.db, context.secrets, context.tools, row);
    // A step of the conversation's setup just done: its agent carries on. A wake that fails never fails the save.
    if (input.runId && blocksSetup(current, context.tools) && !blocksSetup(fresh, context.tools))
      await context.engine
        .wakeChat(input.runId, { kind: "event", event: "settings-saved", toolId: row.id, name: row.name }, context.actorId)
        .catch((error: unknown) => logError("setup wake failed", error, { ref: input.runId }));
    return view(context, fresh);
  });

/** Records that a tool was changed, in the change's transaction: who, which tool and what kind of change, never its address. */
export const recordToolUpdated = (
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  toolId: string,
  details: Pick<AuditDetails, "address" | "permissions" | "content" | "operation" | "polls" | "action" | "status" | "userId" | "toolId">,
) => recordAudit(tx, { ...calledBy(context), action: "tool.updated", resource: { type: "tool", id: toolId }, details });

/** Records who ended the tool's OAuth sign-in, if `was` had one, or people's own (`own`): the next one may never be made. */
async function signedOut(tx: Tx, context: Parameters<typeof calledBy>[0], was: Pick<Row, "id" | "oauthStatus">, own: boolean) {
  if (was.oauthStatus !== "connected" && was.oauthStatus !== "reauthorize" && !own) return false;
  await recordToolUpdated(tx, context, was.id, { operation: "signed-out" });
  return true;
}

/** The tool calls another server from now on. */
async function repointed(tx: Tx, context: Parameters<typeof calledBy>[0] & Pick<InitialContext, "job" | "approvedBy">, toolId: string) {
  await askAgain(tx, toolId);
  await refuseMoveOnPersonsHold(tx, context, toolId);
  await recordToolUpdated(tx, context, toolId, { address: "changed" });
}

/**
 * Renames a runner tool, or points it at another runner or server name, which that runner must
 * report. While an agent or a skill uses it, it stays on its runner: the agent's harness runs there.
 */
async function updateRunnerTool(
  tx: Tx,
  context: Pick<InitialContext, "job" | "pluginUpstream" | "approvedBy"> & Admitted,
  current: Row,
  input: { name?: string; runnerId?: string; runnerTool?: string },
) {
  const runnerId = input.runnerId ?? current.runnerId;
  const runnerTool = input.runnerTool ?? current.runnerTool;
  const moved = runnerId !== current.runnerId || runnerTool !== current.runnerTool;
  if (moved) {
    // A plugin's stdio server (no `runnerTool`) runs on any of the owner's runners that allows it.
    if (runnerId === null || (runnerTool === null && current.pluginComponent === null)) bad("tools.pickRunner");
    await requireRunnerTool(tx, context.access.workspaceId, runnerId, runnerTool);
    if (runnerId !== current.runnerId) {
      const holder = await toolHolder(triggerReader({ ...context, db: tx }), context.access.workspaceId, current.id);
      if (holder) throw new ORPCError("CONFLICT", message(STAYS[holder.key], holder.values));
    }
    // One tool per runner for a plugin's stdio server, as adding one checks (`addRunnerServer`).
    // shortcut: not under the plugin's lock (the tool's is held already, and plugin updates lock the plugin first), so a move and an add at once may leave two copies on a runner; lock in that order if it matters.
    if (runnerTool === null && current.pluginId !== null && current.pluginComponent !== null) {
      const [copy] = await tx
        .select({ id: toolsTable.id })
        .from(toolsTable)
        .where(
          and(
            eq(toolsTable.pluginId, current.pluginId),
            eq(toolsTable.pluginComponent, current.pluginComponent),
            eq(toolsTable.runnerId, runnerId),
            isNull(toolsTable.runnerTool),
            ne(toolsTable.id, current.id),
          ),
        );
      if (copy) throw new ORPCError("CONFLICT", message("tools.alreadyOnRunner"));
    }
  }
  const [row] = await tx
    .update(toolsTable)
    .set({
      name: input.name ?? current.name,
      runnerId,
      runnerTool,
      upstream: context.pluginUpstream ?? current.upstream,
      ...(moved ? { actions: [], actionsLeftOut: [], refreshedAt: null, catalogId: null, permissionRevision: sql`${toolsTable.permissionRevision} + 1` } : {}),
    })
    .where(eq(toolsTable.id, current.id))
    .returning();
  if (moved) await repointed(tx, context, current.id);
  // A new name alone leaves a row with no detail, as an agent's does.
  else if (row!.name !== current.name) await recordToolUpdated(tx, context, current.id, {});
  return { row: row!, moved };
}

const update = memberProcedure
  .input(
    z.object({
      id: z.string(),
      name: Name.optional(),
      url: Url.optional(),
      transport: z.enum(TRANSPORTS).optional(),
      headers: Headers.optional(),
      auth: z.enum(AUTHS).optional(),
      runnerId: z.string().max(100).optional(),
      runnerTool: McpServerName.optional(),
      /** The tool's `reviewed` as the page opened on it: refused when its address or sign-in changed since. */
      reviewed: Reviewed.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const { current, row, moved, own } = await context.db
      .transaction(async (tx) => {
        // The server's private tool follows its address: every tool of the server locked before this one, in one order (`toolsOfServer`).
        const alike =
          input.url !== undefined || input.transport !== undefined
            ? await toolsOfServer(tx, await find(tx, context.access.workspaceId, input.id, false, seen(context, tx)))
            : [];
        // Locked: what the change keeps (the address, headers, the sign-in) is what is stored now, never what another save just replaced.
        const current = await find(tx, context.access.workspaceId, input.id, true, seen(context, tx));
        const { id: _id, name: _name, reviewed: _reviewed, ...changes } = input;
        // An empty header map changes no header (the page always sends one).
        const renameOnly = Object.entries(changes).every(([key, v]) => v === undefined || (key === "headers" && Object.keys(v as object).length === 0));
        await refuseEdit({ ...context, db: tx }, current.id, renameOnly);
        unchangedSince(current, input.reviewed);
        if (current.kind === "runner") {
          if (input.url !== undefined || input.transport !== undefined || input.headers !== undefined || input.auth !== undefined) {
            bad("tools.runnerNoUrl");
          }
          return { current, own: undefined, ...(await updateRunnerTool(tx, context, current, input)) };
        }
        if (input.runnerId !== undefined || input.runnerTool !== undefined) bad("tools.httpNoRunner");
        // Its template sent back unchanged keeps the sealed URL; a new URL typed with secrets is sealed, and shown as its template.
        // Unchanged: as stored, or as views show it (`toView`, checked at use).
        const kept = input.url === undefined || input.url === current.url || (current.url !== null && input.url === splitSecretUrl(current.url).url);
        // A changed URL that still shows a secret's placeholder would seal the placeholder in its place.
        if (!kept && /\$\{[^}]*\}/.test(input.url!)) bad("tools.urlPlaceholder");
        const split = kept ? null : splitSecretUrl(input.url!);
        const url = split?.url ?? current.url!;
        const transport = input.transport ?? current.transport!;
        // Headers are for the server they were entered for: at another origin, or over another
        // transport, the tool starts without them, and only those given with the change are kept.
        const elsewhere = originOf(url) !== originOf(current.url!) || transport !== current.transport;
        const oauth = (input.auth ?? current.auth) === "oauth";
        // A tool of private mailboxes keeps its scheme alone, no header and no OAuth: only its name changes.
        const mailboxTool = current.catalogId === IMAP_ENTRY && current.signInMode === "private" && current.url === MAIL_SCHEME;
        const mailboxes = mailboxTool && !oauth && kept && transport === current.transport && !Object.keys(input.headers ?? {}).length;
        if (mailboxTool ? !mailboxes : !oauth && current.signInMode === "private") bad("tools.privateOauth");
        // An OAuth tool sends no header (they would reach its authorization server too); "none" drops them.
        const headersSealed = elsewhere || oauth || input.auth === "none" ? {} : { ...current.headersSealed };
        for (const [name, value] of Object.entries(normalize(input.headers ?? {}))) {
          if (value && (oauth || input.auth === "none")) bad("tools.oauthOrNoneNoHeaders");
          if (value) headersSealed[name] = context.secrets.seal(value, headerAad(current.id, name, url));
          else delete headersSealed[name];
        }
        if (Object.keys(headersSealed).length > MAX_HEADERS) bad("tools.headersMax");
        const urlSealed = kept ? current.urlSealed : split!.secretUrl ? context.secrets.seal(JSON.stringify(split!.secretUrl), urlAad(current.id)) : null;
        if (oauth && urlSealed !== null) bad("tools.oauthNoSecretUrl");
        const target = kept ? (urlSealed === null ? url : toolTarget(current, context.secrets).url) : (split!.secretUrl?.url ?? url);
        checkTarget(target, Object.keys(headersSealed).length > 0 || urlSealed !== null || oauth);
        // The URL it calls, not its template: another token on the same template is another target.
        // One that no longer opens (another key) is replaced as another target.
        const was = current.urlSealed === null ? current.url : openedUrl(current, context.secrets);
        const moved = target !== was || transport !== current.transport;
        // A sign-in is for the server it was made with: another server, or another way, starts over.
        const upstream = context.pluginUpstream ?? current.upstream;
        const oauthColumns = !oauth ? NO_OAUTH : current.auth !== "oauth" || moved ? noSignIn(context.secrets, current.id) : {};
        const [row] = await tx
          .update(toolsTable)
          .set({
            name: input.name ?? current.name,
            url,
            urlSealed,
            transport,
            // A plugin's tool: what now differs from the plugin's values is the owner's override.
            upstream,
            overridden: overriddenAfter("tool", { ...current, upstream }, { name: input.name ?? current.name, url, transport }),
            headersSealed,
            auth: authOf(oauth, headersSealed),
            ...oauthColumns,
            // Another server's actions don't describe this one, nor does the catalog entry it came from.
            ...(moved
              ? { actions: [], actionsLeftOut: [], refreshedAt: null, catalogId: null, permissionRevision: sql`${toolsTable.permissionRevision} + 1` }
              : {}),
          })
          // A write that holds only while a field is as it was read (a Stem decision): compared in the write itself.
          .where(
            and(
              eq(toolsTable.id, current.id),
              ...(context.expectField ? [eq(toolColumn(context.expectField.field), context.expectField.value as string)] : []),
            ),
          )
          .returning();
        if (!row) throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
        let recorded = true;
        const own = moved && oauth && current.auth === "oauth" ? privateBeside(alike, current) : undefined;
        if (moved) {
          await endSignIns(tx, row.id);
          await repointed(tx, context, row.id);
        }
        if (own) await follow(tx, context, own, row);
        // An empty value takes a header away: no other account gets what its agents send.
        else if (Object.values(input.headers ?? {}).some(Boolean)) await recordSignedIn(tx, calledBy(context), row.id);
        else recorded = !oauth && (await signedOut(tx, context, current, false));
        // A new name, another way to sign in or fewer headers, with no sign-in or move to say it: a row with no detail.
        if (
          !recorded &&
          (row.name !== current.name || row.auth !== current.auth || Object.keys(headersSealed).length !== Object.keys(current.headersSealed).length)
        )
          await recordToolUpdated(tx, context, row.id, {});
        return { current, row, moved, own };
      })
      .catch((e: unknown) => nameTaken(e, input.name ?? ""));
    if (moved) await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
    if (moved && row.signInMode === "private") await renewChats(context.db, { toolId: row.id });
    if (own) await renewChats(context.db, { toolId: own.id });
    if (row.kind === "runner") return view(context, moved ? await refreshRunnerActions(context.db, context.hub, row) : row);
    const changed = moved || (input.headers !== undefined && Object.keys(input.headers).length > 0) || row.auth !== current.auth;
    // An OAuth tool lists its actions once connected.
    const listable = row.auth !== "oauth" || row.oauthStatus === "connected";
    return view(context, changed && listable ? await refreshActions(context.db, context.secrets, context.tools, row) : row);
  });

/** The tools of the server `from` calls, locked in the one order everything that locks several takes: of two at once, the second finds what the first wrote. */
const toolsOfServer = (tx: Tx, from: Row) =>
  from.kind === "http" ? tx.select().from(toolsTable).where(sameServer(from)).orderBy(asc(toolsTable.id)).for("no key update") : Promise.resolve([]);

/** Of a server's tools, the one of private accounts that follows a change of the shared tool `row`. */
const privateBeside = (alike: Row[], row: Row) => (row.signInMode === "shared" ? alike.find((t) => t.signInMode === "private") : undefined);

/** The server's private tool calls the address its shared one was just given (`to`): everyone's sign-in on it ends. */
async function follow(tx: Tx, context: Parameters<typeof calledBy>[0] & Pick<InitialContext, "secrets">, own: Row, to: Row) {
  await retarget(tx, context.secrets, own, to.url!, to.transport!);
  await tx.update(toolsTable).set({ catalogId: null }).where(eq(toolsTable.id, own.id));
  await recordToolUpdated(tx, context, own.id, { address: "changed" });
}

/** The client a person enters for a tool's sign-in, as its authorization server gave it to them. */
export const OAuthClient = z.object({
  clientId: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(oneLine, "tools.oneLine" satisfies MessageKey),
  clientSecret: z
    .string()
    .trim()
    .max(2000)
    .refine(oneLine, "tools.oneLine" satisfies MessageKey)
    .optional(),
});

/** The client id (and secret) an authorization server gave the owner; null removes it. */
const Client = OAuthClient.nullable();
type Client = z.infer<typeof Client>;

/** Gives the tool, held locked, another client: every sign-in made with the last one ends. Undefined when it calls another server than `row` says. */
async function setClient(tx: Tx, context: Pick<InitialContext, "secrets" | "job"> & Admitted, row: Row, client: Client): Promise<Row | undefined> {
  const saved = await oauthStore(tx, context.secrets, row).change((state) => {
    // Another client: what was had with the last one (its client information, its tokens) goes, and nothing under way brings it back.
    newSignIn(state);
    state.issuers = {};
    delete state.current;
    if (client) state.entered = { client_id: client.clientId, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}) };
    else delete state.entered;
  });
  if (!saved) return undefined;
  await signedOut(tx, context, row, await endSignIns(tx, row.id));
  const [ended] = await tx.update(toolsTable).set({ oauthStatus: "authorize", connectedBy: null }).where(sameTarget(row)).returning();
  return ended;
}

/** Only who may set up tools gives a tool another client: it ends the sign-ins the whole workspace uses. */
async function requireSetsUpTools(context: Pick<InitialContext, "db"> & Admitted) {
  if (!(await allowed(context, "tools"))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
}

/** A manager's change (`requireSetsUpTools`) of the client of `row`, and of its server's private tool with it: kept, whatever becomes of the sign-in that follows. */
async function saveClient(context: Pick<InitialContext, "db" | "secrets" | "job"> & Admitted, row: Row, client: Client, reviewed?: string): Promise<Row> {
  const { now, own } = await context.db.transaction(async (tx) => {
    const own = privateBeside(await toolsOfServer(tx, row), row);
    const was = await find(tx, context.access.workspaceId, row.id, true, seen(context, tx));
    unchangedSince(was, reviewed);
    const now = await setClient(tx, context, { ...row, oauthStatus: was.oauthStatus, oauthSealed: was.oauthSealed }, client);
    if (!now) throw new ORPCError("CONFLICT", message("tools.changed"));
    if (own) await setClient(tx, context, own, client);
    return { now, own };
  });
  for (const changed of [now, own]) if (changed?.signInMode === "private") await renewChats(context.db, { toolId: changed.id });
  return now;
}

/** `failed`, to the page whose client was saved though the sign-in after it failed: it goes on from its own write (`reviewed`). */
function withReviewed(error: unknown, saved: Row | undefined): unknown {
  if (saved && error instanceof ORPCError) Object.assign(error.data as object, { reviewed: reviewToken(saved) });
  return error;
}

/**
 * Starts an OAuth tool's sign-in (Connect, Re-authorize) and gives the URL to send the owner to.
 * Any member connects: a shared tool nobody's account is on yet, or, on one of private accounts, their own. Someone else's
 * shared account is theirs or a manager's to sign in to again. `client` is the client id (and secret) the authorization server gave the
 * owner, for one that supports neither client metadata documents nor registration; null removes
 * it. Either one erases the tokens the whole workspace uses (everyone's own too), so only a manager sends `client`, as
 * only a manager changes the tool's other settings (`update`). The flow's `state` and verifier
 * stay sealed here, for the callback.
 */
const authorize = memberProcedure
  .input(
    z.object({
      id: z.string(),
      client: Client.optional(),
      /** The caller's conversation the sign-in starts from (a setup card): the callback returns there. */
      runId: z.string().max(100).optional(),
      /** The tool's `reviewed` as the page shows it, with `client`: refused when its address or sign-in changed since. */
      reviewed: Reviewed.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.runId !== undefined) await ownRun(context, input.runId);
    if (input.client !== undefined) await requireSetsUpTools(context);
    const row = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
    requireOauth(row);
    if (row.signInMode === "shared") await requireOwnShared(context, row);
    const saved = input.client === undefined ? undefined : await saveClient(context, row, input.client, input.reviewed);
    return startSignIn(context, saved ?? row, input.runId).catch((error: unknown) => {
      throw withReviewed(error, saved);
    });
  });

/** Refuses a shared tool whose account is someone else's, saying whom to ask (`askToSignIn`), or that another member is signing in to, but to a manager. */
async function requireOwnShared(context: Pick<InitialContext, "db" | "secrets"> & Admitted, row: Row) {
  if (await allowed(context, "tools")) return;
  const { pending } = openState(context.secrets, row.id, row.oauthSealed);
  // A manager's holds nobody off: entering the tool's client starts one, for others to connect after.
  const others =
    pending?.userId !== undefined &&
    pending.userId !== context.actorId &&
    pending.expiresAt > Date.now() &&
    !(await can(context.db, row.workspaceId, pending.userId, "tools"));
  const ask = await askToSignIn(context.db, row, context.actorId);
  if (ask) throw new ORPCError("FORBIDDEN", message(ask.key, ask.values));
  if (others) throw new ORPCError("FORBIDDEN", message("tools.notYourSignIn"));
}

/** Refuses a tool that can't sign in with OAuth. */
function requireOauth(row: Row) {
  if (row.kind !== "http" || row.auth !== "oauth") bad("tools.notOauth");
  // An OAuth tool can't hold a secret URL, sealed at start or still in plain: it stops until a manager gives it another.
  if (row.urlSealed !== null || splitSecretUrl(row.url!).secretUrl) bad("tools.oauthNoSecretUrl");
}

/** Starts the caller's sign-in on `row`, the tool's or their private one, and gives the URL to send them to; the callback finishes it. */
async function startSignIn(context: Pick<InitialContext, "db" | "secrets" | "tools"> & Admitted, row: Row, runId?: string): Promise<{ url: string }> {
  const mine = row.signInMode === "private" ? await ownSignIn(context, row) : undefined;
  const store = mine ? personStore(context.db, context.secrets, row, mine) : oauthStore(context.db, context.secrets, row);
  return oauthStep("authorize", row.id, async () => {
    // Before its server registers Dispand.
    const close = await store.claim();
    let started;
    try {
      started = await context.tools.authorize({ ...toolTarget(row, context.secrets), oauth: store });
    } finally {
      await close();
    }
    if (!started) bad("tools.noSignIn", { host: new URL(row.url!).host });
    // The person who started it: the callback takes it only from their session.
    const pending = { ...started.pending, userId: context.actorId, ...(runId ? { runId } : {}) };
    const saved = await store.change((state) => {
      state.pending = pending;
      delete state.failed;
    });
    if (!saved) throw new ORPCError("CONFLICT", message("tools.changed"));
    return { url: started.url.href };
  }).catch((error: unknown) => {
    throw error instanceof SayError ? new ORPCError(error.code, message(error.say.key, error.say.values)) : error;
  });
}

/** Another tool of the server `from` calls, at its address and transport, with its client, its entry, what is turned off or polled, and no sign-in: its catalog entry's actions, or none listed yet. */
async function toolLike(tx: Tx, context: Pick<InitialContext, "secrets" | "job"> & Admitted, from: Row, name: string, mode: SignInMode): Promise<Row> {
  const entry = catalogEntry(from.catalogId);
  const made = await insertTool(tx, context.secrets, context.actorId, context.access.workspaceId, {
    ...(entry?.kind === "http" ? fromEntry(entry, name) : {}),
    name,
    url: from.url!,
    transport: from.transport!,
    headers: {},
    oauth: true,
    signInMode: mode,
    // The first tool's own, whatever its entry says now, or if the catalog has it no more.
    catalogId: from.catalogId ?? undefined,
    disabled: from.disabled,
    pollable: from.pollable ?? undefined,
  });
  const [row] = await tx
    .update(toolsTable)
    .set({ ...noSignIn(context.secrets, made.id, enteredClient(context.secrets, from.id, from.oauthSealed)) })
    .where(eq(toolsTable.id, made.id))
    .returning();
  await recordToolLife(tx, context, "tool.created", row!);
  return row!;
}

/** The tools of the server `from` calls, in its workspace: of its catalog entry, or at its address and transport. */
const sameServer = (from: Row) =>
  and(
    eq(toolsTable.workspaceId, from.workspaceId),
    from.catalogId === null
      ? and(isNull(toolsTable.catalogId), eq(toolsTable.url, from.url!), eq(toolsTable.transport, from.transport!))
      : eq(toolsTable.catalogId, from.catalogId),
  );

/** The workspace's one private tool of the server `from` calls, made from it the first time. */
async function privateToolLike(tx: Tx, context: Pick<InitialContext, "secrets" | "job"> & Admitted, from: Row): Promise<{ row: Row; made: boolean }> {
  // Whichever each person starts from: of two first accounts at once, the second finds the first's tool.
  const held = await toolsOfServer(tx, from);
  const now = held.find((t) => t.id === from.id);
  if (!now) throw new ORPCError("CONFLICT", message("tools.changed"));
  requireOauth(now);
  const [row] = await tx
    .select()
    .from(toolsTable)
    .where(and(sameServer(from), eq(toolsTable.signInMode, "private")));
  if (row) return { row, made: false };
  const taken = await tx.select({ name: toolsTable.name }).from(toolsTable).where(eq(toolsTable.workspaceId, from.workspaceId));
  const name = freeName(new Set(taken.map((t) => t.name.toLowerCase())), catalogEntry(from.catalogId)?.name ?? from.name, "private");
  return { row: await toolLike(tx, context, now, name, "private"), made: true };
}

/** The shared tools this person made that nobody ever signed in to: theirs to connect again, or to delete. */
const neverConnected = (userId: string) =>
  and(eq(toolsTable.signInMode, "shared"), eq(toolsTable.ownerId, userId), eq(toolsTable.oauthStatus, "authorize"), isNull(toolsTable.signedInAt));

/** As `authorize`'s. */
const ConnectWith = { client: Client.optional(), reviewed: Reviewed.optional(), runId: z.string().max(100).optional() };

/**
 * Connects an account on a server the workspace already has a tool of, which a manager added (`id`): the caller's private one,
 * on that server's one private tool, or a shared one, a tool of its own that no agent has yet (the one they began under that name and never finished, if any). Any member's; what they send
 * names no address, the tool's. A manager may enter the tool's client with it (`client`, `reviewed`: as `authorize`), saved first and used by the account made.
 * Gives the URL to send them to, as `authorize`, whose callback finishes it.
 */
const connect = memberProcedure
  .input(
    z.discriminatedUnion("account", [
      z.object({ id: z.string(), account: z.literal("private"), ...ConnectWith }),
      z.object({ id: z.string(), account: z.literal("shared"), name: Name, ...ConnectWith }),
    ]),
  )
  .handler(async ({ input, context }) => {
    if (input.runId !== undefined) await ownRun(context, input.runId);
    if (input.client !== undefined) await requireSetsUpTools(context);
    const at = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
    requireOauth(at);
    const saved = input.client === undefined ? undefined : await saveClient(context, at, input.client, input.reviewed);
    return connectAccount(context, input).catch((error: unknown) => {
      throw withReviewed(error, saved);
    });
  });

/** `connect`, once its client is saved. */
async function connectAccount(
  context: InitialContext & Admitted,
  input: { id: string; runId?: string | undefined } & ({ account: "private" } | { account: "shared"; name: string }),
) {
  const { row, made } = await context.db.transaction(async (tx) => {
    const from = await find(tx, context.access.workspaceId, input.id, input.account === "shared", seen(context, tx));
    requireOauth(from);
    if (input.account === "private") return privateToolLike(tx, context, from);
    const [begun] = await tx
      .select()
      .from(toolsTable)
      .where(and(sameServer(from), neverConnected(context.actorId), sql`lower(${toolsTable.name}) = lower(${input.name})`, isNull(toolsTable.pluginId)));
    return begun ? { row: begun, made: false } : { row: await toolLike(tx, context, from, input.name, "shared"), made: true };
  });
  try {
    return { toolId: row.id, ...(await startSignIn(context, row, input.runId)) };
  } catch (error) {
    // A sign-in that couldn't start (no client in place, a server away) leaves no tool made for it, unless someone uses it already.
    if (made)
      await context.db
        .transaction((tx) => deleteUnused(tx, context, row.id))
        .catch((e: unknown) => logError("tools.connect cleanup failed", e, { ref: row.id }));
    throw error;
  }
}

/** Removes a tool `connect` just made, but for one someone else started to sign in on. */
async function deleteUnused(tx: Tx, context: Pick<InitialContext, "job"> & Admitted, id: string) {
  await find(tx, context.access.workspaceId, id, true, seen(context, tx));
  const [other] = await tx
    .select({ id: toolSignIns.id })
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, id), ne(toolSignIns.userId, context.actorId)))
    .limit(1);
  if (!other) await deleteTool(tx, context, id);
}

/** The caller's own sign-in on `row`, a tool of private accounts: the one they have, or a new one not made yet. */
async function ownSignIn(context: Pick<InitialContext, "db" | "secrets"> & Admitted, row: Row) {
  return context.db.transaction(async (tx) => {
    // The tool locked: another address meanwhile leaves no sign-in behind it.
    const [now] = await tx.select().from(toolsTable).where(sameTarget(row)).for("no key update");
    if (now?.signInMode !== "private") throw new ORPCError("CONFLICT", message("tools.changed"));
    const state = emptyState();
    newSignIn(state);
    const userId = context.actorId;
    await tx
      .insert(toolSignIns)
      .values({
        id: newId("signin"),
        workspaceId: now.workspaceId,
        toolId: now.id,
        userId,
        ...sealOwn(context.secrets, now.id, userId, state),
        oauthStatus: "authorize",
      })
      .onConflictDoNothing({ target: [toolSignIns.toolId, toolSignIns.userId] });
    return (await signInBy(tx, now.id, userId))!;
  });
}

/** Ends the account of a shared tool, held locked, for the person who connected or shared it, who alone may connect it again but for a manager (`maySignIn`). */
async function disconnectShared(tx: Tx, context: Pick<InitialContext, "secrets" | "job"> & Admitted, row: Row): Promise<Row> {
  if (row.auth !== "oauth") bad("tools.notOauth");
  if (row.connectedBy !== context.actorId || row.oauthStatus === "authorize") throw new ORPCError("FORBIDDEN", message("tools.notYourAccount"));
  const [ended] = await tx
    .update(toolsTable)
    // What its last listing failed on goes with it.
    .set({ ...noSignIn(context.secrets, row.id, enteredClient(context.secrets, row.id, row.oauthSealed)), connectedBy: row.connectedBy, actionsError: null })
    .where(eq(toolsTable.id, row.id))
    .returning();
  await signedOut(tx, context, row, false);
  return ended!;
}

/** A tool of private mailboxes (`sealMailbox`): its catalog entry. */
function ownMailboxes(row: Row): HttpEntry {
  const entry = catalogEntry(row.catalogId);
  if (row.signInMode !== "private" || row.auth === "oauth" || entry?.id !== IMAP_ENTRY || entry.kind !== "http") bad("tools.noSettings");
  return entry;
}

/**
 * Saves the caller's own mailbox on `row`, a tool of private mailboxes `tx` holds, in place of the one they had: the same address, server and
 * user is the same sign-in, and keeps what they allowed on it; anything else is another account, as an OAuth one made to another account
 * (`replaceOwn`). Says whether one was replaced.
 */
async function saveOwnMailbox(tx: Tx, context: Parameters<typeof calledBy>[0] & Pick<InitialContext, "secrets">, row: Row, mailbox: Mailbox) {
  const userId = context.actorId;
  // Still in the workspace, held until this commits: a removal waits for it, then ends what it saved; one that went first leaves nothing to save.
  const [member] = await tx
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, row.workspaceId), eq(workspaceMembers.userId, userId)))
    .for("share");
  // The organization's owner is one whatever their row says, Read-only included (`roleOf`).
  if ((!member || member.role === "reader") && (await roleIn(tx, row.workspaceId, userId)) !== "owner")
    throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  const own = and(eq(toolSignIns.toolId, row.id), eq(toolSignIns.userId, userId));
  await tx
    .insert(toolSignIns)
    .values({ id: newId("signin"), workspaceId: row.workspaceId, toolId: row.id, userId, oauthStatus: "authorize" })
    .onConflictDoNothing({ target: [toolSignIns.toolId, toolSignIns.userId] });
  const [mine] = await tx.select().from(toolSignIns).where(own).for("update");
  const before = mine!.settingsSealed ? openMailbox(context.secrets, row.id, userId, mine!.settingsSealed) : undefined;
  const same =
    mine!.oauthStatus !== "authorize" &&
    before?.url === mailbox.url &&
    (["address", "user"] as const).every((key) => before.headers[key] === mailbox.headers[key]);
  const id = same ? mine!.id : await replaceOwn(tx, mine!);
  await tx
    .update(toolSignIns)
    .set({
      settingsSealed: sealMailbox(context.secrets, row.id, userId, mailbox),
      oauthStatus: "connected",
      updatedAt: new Date(),
      ...(same ? {} : { createdAt: new Date() }),
    })
    .where(eq(toolSignIns.id, id));
  await recordSignedIn(tx, calledBy(context), row.id, { userId });
  return mine!.oauthStatus !== "authorize" && !same;
}

/**
 * Connects the caller's own mailbox on a tool of private mailboxes a manager added (`id`), or another in place of theirs: any member's. It signs
 * in before it is saved: a refused password or server is said on the form, and nothing is kept.
 */
const connectMailbox = memberProcedure
  .input(
    z.object({
      id: z.string(),
      settings: Settings,
      /** The caller's conversation whose setup card connects it: its agent carries on once the step is done. */
      runId: z.string().max(100).optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.runId !== undefined) await ownRun(context, input.runId);
    const current = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
    const entry = ownMailboxes(current);
    const before = (await signInBy(context.db, current.id, context.actorId)) ?? null;
    const { url, headers } = entryTarget(entry, input.settings);
    // Read now, not as the request was admitted: this connection is the first one made with it.
    const publicOnly = !(await can(context.db, context.access.workspaceId, context.actorId, "tools"));
    await context.tools.listActions({ url, transport: entry.transport, headers, catalogId: entry.id, ...(publicOnly ? { publicOnly } : {}) }).catch(refused);
    const { row, replaced } = await context.db.transaction(async (tx) => {
      const row = await find(tx, context.access.workspaceId, input.id, true, seen(context, tx));
      ownMailboxes(row);
      return { row, replaced: await saveOwnMailbox(tx, context, row, { url, headers }) };
    });
    // What their chats run unasked was allowed on the one replaced: they ask again (`renewChats`), as after an OAuth account's.
    if (replaced) await renewChats(context.db, { toolId: row.id, userId: context.actorId });
    // A step of the conversation's setup just done: its agent carries on, as after an OAuth sign-in, only where nobody else reads that
    // it is this person's own. A wake that fails never fails the connection.
    if (
      input.runId &&
      blocksSetup(current, context.tools, before) &&
      !blocksSetup(row, context.tools, { oauthStatus: "connected" }) &&
      (await privatePerson(context.db, input.runId)).length > 0
    )
      await context.engine
        .wakeChat(input.runId, { kind: "event", event: "signed-in", toolId: row.id, name: row.name }, context.actorId)
        .catch((error: unknown) => logError("setup wake failed", error, { ref: input.runId }));
    return view(context, row);
  });

/**
 * Ends the account the caller connected: their private one, a flow not finished included, or a shared tool's, if they connected
 * or shared it. Never anyone else's: a manager removes the tool. The tool stays, on its agents too, with its client.
 */
const disconnectMine = memberProcedure.input(z.object({ id: z.string() })).handler(({ input, context }) =>
  signInChange("disconnect", input.id, async () => {
    const row = await context.db.transaction(async (tx) => {
      const row = await find(tx, context.access.workspaceId, input.id, true, seen(context, tx));
      if (row.signInMode === "shared") return disconnectShared(tx, context, row);
      const [ended] = await endOwn(tx, and(eq(toolSignIns.toolId, row.id), eq(toolSignIns.userId, context.actorId)));
      if (ended && ended.oauthStatus !== "authorize") await recordToolUpdated(tx, context, row.id, { operation: "signed-out", userId: context.actorId });
      return row;
    });
    await renewChats(context.db, { toolId: row.id, userId: context.actorId });
    return view(context, row);
  }),
);

/** The person's polls of the tool whose private use they opened, for the account they have there or one that ended, on or off. */
const openedPolls = (toolId: string, userId: string) =>
  and(eq(triggers.kind, "poll"), sql`${triggers.config} ->> 'toolId' = ${toolId}`, eq(triggers.ownerId, userId), eq(triggers.privateOpenedBy, userId));

/** The caller's polls of the tool that read their private account, while the use they opened holds (`ownTrigger`), on or off. */
const ownPolls = (db: InitialContext["db"] | Tx, toolId: string, userId: string) => {
  // As `covers`, in SQL.
  const names = (id: SQLWrapper) => sql`${triggers.privateOpenedFor} @> to_jsonb(${id})`;
  const covered = and(names(toolSignIns.toolId), names(toolSignIns.id));
  const signIn = db
    .select({ id: toolSignIns.id })
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, userId), covered));
  return and(openedPolls(toolId, userId), exists(signIn));
};

/**
 * The agents that use the caller's private account on a tool, by name: those they allowed, and those whose triggers' polls read it, which
 * ask nothing. Never one they removed. Theirs alone to read, never a manager's nor a Job's.
 */
const allowedAgents = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string() }))
  .handler(async ({ input, context }) => {
    const row = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
    const polling = context.db
      .select({ id: triggers.agentId })
      .from(triggers)
      .where(ownPolls(context.db, row.id, context.actorId));
    return context.db
      .select({ id: agents.id, name: agents.name })
      .from(toolSignIns)
      .innerJoin(agents, and(eq(agents.workspaceId, toolSignIns.workspaceId), openAgent(triggerReader(context))))
      .leftJoin(toolSignInAgents, and(eq(toolSignInAgents.signInId, toolSignIns.id), eq(toolSignInAgents.agentId, agents.id)))
      .where(
        and(
          eq(toolSignIns.toolId, row.id),
          eq(toolSignIns.userId, context.actorId),
          ne(toolSignIns.oauthStatus, "authorize"),
          or(
            and(eq(toolSignInAgents.removed, false), eq(toolSignInAgents.declined, false)),
            and(sql`${toolSignInAgents.removed} is not true`, inArray(agents.id, polling)),
          ),
        ),
      )
      .orderBy(asc(agents.name), asc(agents.id));
  });

/**
 * Takes back what the caller allowed an agent with their private account: its next call with it asks them again, and until they allow it
 * the polls of its triggers read nothing there (`pollSignIn`, `engine/scheduler.ts`). They then start from the present.
 */
const removeAllowedAgent = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string(), agentId: z.string().max(100) }))
  .handler(({ input, context }) =>
    signInChange("remove-agent", input.id, async () => {
      const removed = await context.db.transaction(async (tx) => {
        const row = await find(tx, context.access.workspaceId, input.id, false, seen(context, tx));
        // The agent before what names it, as its deletion takes them.
        await lockAgents(tx, eq(agents.id, input.agentId), "share");
        // Then its polls of theirs, before their sign-in, as they leave the workspace (`endPersonSignIns`). One that records meanwhile holds its
        // trigger, and is let finish; any later one reads this.
        const theirs = and(eq(triggers.agentId, input.agentId), openedPolls(row.id, context.actorId));
        const polls = await lockTriggers(tx, theirs, "no key update");
        const mine = tx
          .select({ id: toolSignIns.id })
          .from(toolSignIns)
          .where(and(eq(toolSignIns.toolId, row.id), eq(toolSignIns.userId, context.actorId)));
        // What a trigger's Job asked and still waits goes, to be asked anew.
        // The sign-in held: one that ends meanwhile keeps this removal (`endOwn`), or is ended before it.
        const held = await mine.for("no key update");
        await endAskedApart(tx, { signIns: held.map((s) => s.id), agents: [input.agentId] });
        // What was asked or approved before allows nothing after. First: an approval taken meanwhile (`takeApproval`) has kept its row by then.
        await tx
          .update(questions)
          .set({ consumedAt: new Date() })
          .where(
            and(
              isNull(questions.consumedAt),
              eq(questions.kind, "approval"),
              inArray(
                questions.runId,
                tx
                  .select({ id: runs.id })
                  .from(runs)
                  .where(and(eq(runs.ownerId, context.actorId), eq(runs.agentId, input.agentId))),
              ),
              inArray(sql`${questions.remember} -> 'subject' ->> 'signIn'`, mine),
            ),
          );
        const gone = await tx
          .update(toolSignInAgents)
          .set({ removed: true })
          .where(
            and(
              inArray(toolSignInAgents.signInId, mine),
              eq(toolSignInAgents.agentId, input.agentId),
              eq(toolSignInAgents.removed, false),
              eq(toolSignInAgents.declined, false),
            ),
          )
          .returning({ agentId: toolSignInAgents.agentId });
        // One that only polls: nobody was asked about it, or they said no to its Jobs, so its removal is kept here.
        // Though the account they were opened for just ended: it stays removed on the next.
        if (!gone.length && polls.length && held.length)
          gone.push(
            ...(await tx
              .insert(toolSignInAgents)
              .values(held.map(({ id }) => ({ signInId: id, agentId: input.agentId, removed: true })))
              .onConflictDoUpdate({
                target: [toolSignInAgents.signInId, toolSignInAgents.agentId],
                set: { removed: true },
                setWhere: eq(toolSignInAgents.removed, false),
              })
              .returning({ agentId: toolSignInAgents.agentId })),
          );
        // Managers read the Audit: it says that one was removed, never which.
        if (gone.length) await recordToolUpdated(tx, context, row.id, { operation: "agent-removed", userId: context.actorId });
        if (gone.length)
          await tx
            .update(triggers)
            .set({ pollCursor: null, lastCheckedAt: null })
            .where(
              inArray(
                triggers.id,
                polls.map((t) => t.id),
              ),
            );
        return gone.length > 0;
      });
      // A CLI session under way can't ask for it (its calls are refused): that person's next message starts one that does.
      if (removed) await renewChats(context.db, { toolId: input.id, userId: context.actorId, agentId: input.agentId });
    }),
  );

/**
 * Makes the caller's private account a shared one: a tool of its own with the name they give, that no agent has yet, which takes
 * their tokens sealed for it as their private sign-in goes. Their own only: nobody else, a manager included, shares it.
 */
const shareMine = memberProcedure.input(z.object({ id: z.string(), name: Name })).handler(({ input, context }) =>
  signInChange("share", input.id, async () => {
    // A refresh under way saves its new tokens first: the ones it used up would be all the shared tool got.
    const giveBack = await refreshTurn(ownKey(input.id, context.actorId));
    const row = await context.db.transaction((tx) => shareSignIn(tx, context, input)).finally(giveBack);
    await renewChats(context.db, { toolId: input.id, userId: context.actorId });
    return view(context, await refreshActions(context.db, context.secrets, context.tools, row));
  }),
);

async function shareSignIn(tx: Tx, context: Pick<InitialContext, "secrets" | "job"> & Admitted, { id, name }: { id: string; name: string }): Promise<Row> {
  const from = await find(tx, context.access.workspaceId, id, true, seen(context, tx));
  if (from.signInMode !== "private") bad("tools.notPrivate");
  // A mailbox is shared by adding it as one: its password is the person's own.
  requireOauth(from);
  const [mine] = await endOwn(tx, and(eq(toolSignIns.toolId, from.id), eq(toolSignIns.userId, context.actorId)));
  if (mine?.oauthStatus === "reauthorize") bad("tools.fail.reauthorize");
  if (mine?.oauthStatus !== "connected") bad("tools.fail.notConnected", { name: from.name });
  const made = await toolLike(tx, context, from, name, "shared");
  const { failed: _failed, renewed: _renewed, ...state } = openState(context.secrets, from.id, mine.oauthSealed, context.actorId);
  newSignIn(state);
  const entered = enteredClient(context.secrets, made.id, made.oauthSealed);
  const [row] = await tx
    .update(toolsTable)
    .set({
      ...sealState(context.secrets, made.id, { ...state, ...(entered ? { entered } : {}) }),
      oauthStatus: "connected",
      signedInAt: new Date(),
      signedInBy: context.actorId,
      connectedBy: context.actorId,
    })
    .where(eq(toolsTable.id, made.id))
    .returning();
  await recordToolUpdated(tx, context, from.id, { operation: "shared", userId: context.actorId, toolId: made.id });
  await recordSignedIn(tx, calledBy(context), made.id);
  return row!;
}

/** The caller's own conversation in this workspace, as they may read it; not found otherwise, alike. */
export async function ownRun(context: Pick<InitialContext, "db" | "job"> & Admitted, runId: string): Promise<void> {
  const [row] = await context.db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.workspaceId, context.access.workspaceId),
        eq(runs.ownerId, context.actorId),
        readableRun({ db: context.db, job: context.job, ownerId: context.actorId }),
      ),
    );
  if (!row) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
}

/**
 * A conversation's setup card: what its applied proposals made that can't run yet
 * (`platform/readiness.ts`), for whoever reads the conversation; what clears a step stays each
 * action's own right. A person's read, never a Job's: a Job reads it through `setup_readiness`.
 */
const setupReadinessOf = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(100) }))
  .handler(({ input, context }) => {
    const reader = { db: context.db, ownerId: context.actorId };
    return stillReadable(reader, input.runId, async () => {
      const [read] = await context.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, input.runId), eq(runs.workspaceId, context.access.workspaceId), readableRun(reader)));
      if (!read) throw runNotFound();
      return setupReadiness(context, context.access.workspaceId, input.runId, context.actorId);
    });
  });

/**
 * Ticks or unticks a step the agent asked of the conversation's person (`platform/setup-steps.ts`), or says they can't do it: theirs alone, whoever
 * reads the conversation. It approves nothing: once no required step is left, the agent carries on.
 */
const tickSetupStep = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(100), stepId: z.string().max(100), state: z.enum(SETUP_STEP_STATES) }))
  .handler(async ({ input, context }) => {
    await ownRun(context, input.runId);
    if (!(await tickStep(context, calledBy(context), input))) throw runNotFound();
  });

/**
 * Sends a manager's step of the caller's conversation to a manager they pick (`platform/manager-steps.ts`): theirs alone,
 * whoever reads the conversation. It approves nothing: the manager does, in their Inbox.
 */
const sendSetupStep = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(100), stepId: z.string().max(100), managerId: z.string().max(100) }))
  .handler(async ({ input, context }) => {
    await ownRun(context, input.runId);
    // Loaded here: the platform's tools read the router, which holds this procedure.
    const { sendManagerStep } = await import("../platform/manager-steps.ts");
    const refused = await sendManagerStep(context, { runId: input.runId, stepId: input.stepId, to: input.managerId, by: context.actorId });
    if (refused && "text" in refused) throw new ORPCError("BAD_REQUEST", external(refused.text));
    if (refused) throw new ORPCError("BAD_REQUEST", message(refused.key, refused.values));
  });

/** "Not now" on a conversation's setup in its person's Inbox (`platform/setup-inbox.ts`): theirs alone, and the conversation stays as it is. */
const postponeSetupOf = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(100) }))
  .handler(async ({ input, context }) => {
    await ownRun(context, input.runId);
    await postponeSetup(context, calledBy(context), input.runId);
  });

const refresh = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  // On a tool of private accounts, why the caller's own listing failed is said to them.
  const { row, stored } = await refreshAny(context, await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db))).catch(
    refused,
  );
  // A new listing ends the grants of what it no longer lists and, under strict permissions, a failed one ends them all: running sessions lose them too.
  await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
  // `storedFromMine`: a manager's, on a tool of private accounts, made their own account's actions the tool's. A page knows it
  // beforehand from `signInMode` and `people`, which only a manager is given.
  return { ...(await view(context, row)), ...(stored ? { storedFromMine: true as const } : {}) };
});

// Agents, skill packages and Tool steps hold a tool: `toolHolder`. `openOnly`: a private agent the caller can't open loses it instead, and they aren't told.
async function deleteTool(tx: Tx, context: Pick<InitialContext, "job"> & Admitted, id: string, openOnly = false) {
  const [row] = await tx
    .select({ id: toolsTable.id, name: toolsTable.name, pluginId: toolsTable.pluginId, access: toolsTable.access })
    .from(toolsTable)
    .where(and(eq(toolsTable.id, id), eq(toolsTable.workspaceId, context.access.workspaceId)))
    .for("update");
  if (!row) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
  await refuseOwnDelete(tx, row.pluginId);
  const holder = await toolHolder(triggerReader({ ...context, db: tx }), context.access.workspaceId, row.id, openOnly);
  if (holder) throw new ORPCError("CONFLICT", message(holder.key, holder.values));
  const recordLoss = await beforeRemoval(tx, { tools: [row.id] });
  await tx.delete(agentTools).where(eq(agentTools.toolId, row.id));
  await tx.delete(toolsTable).where(eq(toolsTable.id, row.id));
  await recordLoss(calledBy(context));
  await recordToolLife(tx, context, "tool.deleted", row);
}

// Set up tools, whether or not they can use it: who sets up tools sees each account there (`closed`), and may remove one.
const remove = permittedTo("tools")
  .input(z.object({ id: z.string() }))
  .handler(({ input, context }) => context.db.transaction((tx) => deleteTool(tx, context, input.id)));

/** Deletes a shared account the caller began to connect and never finished: theirs alone, as any other tool is a manager's to delete (`remove`). */
const deleteMine = memberProcedure.input(z.object({ id: z.string() })).handler(({ input, context }) =>
  context.db.transaction(async (tx) => {
    const own = and(eq(toolsTable.id, input.id), eq(toolsTable.workspaceId, context.access.workspaceId), neverConnected(context.actorId));
    // The agents that have it first, as their saves take them before their tools.
    const having = tx.select({ id: agentTools.agentId }).from(agentTools).where(eq(agentTools.toolId, input.id));
    await lockAgents(tx, and(eq(agents.workspaceId, context.access.workspaceId), inArray(agents.id, having)), "no key update");
    const [begun] = await tx.select({ id: toolsTable.id }).from(toolsTable).where(own).for("update");
    if (!begun) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    await deleteTool(tx, context, input.id, true);
  }),
);

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select()
    .from(toolsTable)
    .where(and(eq(toolsTable.workspaceId, context.access.workspaceId), openAccount(seen(context, context.db))))
    .orderBy(asc(toolsTable.createdAt), asc(toolsTable.id));
  return views(context, rows);
});

/**
 * The shared accounts the caller can't use, to who sets up tools: that each is there, whose it is (its owner, or the organization's
 * owner once they left) and since when; never its name, address or actions.
 */
const closed = permittedTo("tools").handler(async ({ context }) => {
  const { workspaceId } = context.access;
  const rows = await context.db
    .select({ id: toolsTable.id, ownerId: toolsTable.ownerId, createdAt: toolsTable.createdAt })
    .from(toolsTable)
    .where(and(eq(toolsTable.workspaceId, workspaceId), not(openAccount(seen(context, context.db)))))
    .orderBy(asc(toolsTable.createdAt), asc(toolsTable.id));
  return Promise.all(rows.map(async (r) => ({ id: r.id, owner: (await ownerNow(context.db, workspaceId, r.ownerId))?.name ?? null, createdAt: r.createdAt })));
});

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
  return view(context, row);
});

/**
 * Whom to ask for an account an agent or a trigger can't use for its person (`whoToAsk`), to who manages that agent or
 * trigger: the account named only when they can use it themselves. The item must be one that uses it.
 */
const askFor = memberProcedure
  .input(z.object({ toolId: z.string(), item: z.object({ kind: z.enum(["agent", "trigger"]), id: z.string() }) }))
  .handler(async ({ input, context }) => {
    const { workspaceId, organizationId } = context.access;
    const reader = seen(context, context.db);
    const [used] =
      input.item.kind === "trigger"
        ? await context.db
            .select({ id: triggers.id })
            .from(triggers)
            .where(and(eq(triggers.id, input.item.id), sql`${triggers.config}->>'toolId' = ${input.toolId}`))
        : await context.db
            .select({ id: agentTools.agentId })
            .from(agentTools)
            .where(and(eq(agentTools.agentId, input.item.id), eq(agentTools.toolId, input.toolId)));
    if (!used || !(await hasLevel(reader, workspaceId, input.item, "manage"))) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
    const [tool] = await context.db
      .select({ name: toolsTable.name, open: sql<boolean>`${openAccount(reader)}` })
      .from(toolsTable)
      .where(and(eq(toolsTable.id, input.toolId), eq(toolsTable.workspaceId, workspaceId)));
    if (!tool) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
    return { account: tool.open ? tool.name : null, people: await whoToAsk(context.db, { organizationId, workspaceId }, input.toolId) };
  });

/** Each action of a tool with whether a poll may read it, and why not. */
const pollable = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await find(context.db, context.access.workspaceId, input.id, false, seen(context, context.db));
  return (await pollableActions(context.db, row.workspaceId, row.id))!;
});

/**
 * Sets whether polls may read one action (the owner's choice; an action an agent asks before using stays unpolled). One,
 * never the whole list: a page open since before a colleague's choice would undo it.
 */
const setPollable = memberProcedure
  .input(z.object({ id: z.string(), action: z.string().max(200), allowed: z.boolean() }))
  .handler(async ({ input, context }) => {
    const row = await context.db.transaction(async (tx) => {
      const row = await find(tx, context.access.workspaceId, input.id, true, seen(context, tx));
      // Dispand's own actions work for an agent's Job only: as if the tool hadn't them.
      if (!row.actions.some((a) => a.name === input.action) || isServed(row.catalogId, input.action))
        bad("tools.noAction", { action: input.action.slice(0, 100) });
      const was = pollableNames(row);
      const others = was.filter((name) => name !== input.action);
      await tx
        .update(toolsTable)
        .set({ pollable: input.allowed ? [...others, input.action] : others })
        .where(eq(toolsTable.id, row.id));
      // What is stored changes when the choice flips, and when it first replaces the server's own read-only defaults with a list.
      if (row.pollable === null || was.includes(input.action) !== input.allowed)
        await recordToolUpdated(tx, context, row.id, { polls: "changed", action: input.action, status: input.allowed ? "on" : "off" });
      return row;
    });
    // Found above, so it lists the actions.
    return (await pollableActions(context.db, row.workspaceId, row.id))!;
  });

/** Global availability is an owner's choice, independent of each agent's saved permissions. */
const setActionEnabled = memberProcedure
  .input(z.object({ toolId: z.string(), action: z.string(), enabled: z.boolean() }))
  .handler(async ({ input, context }) => {
    const row = await context.db.transaction(async (tx) => {
      const [tool] = await tx
        .select()
        .from(toolsTable)
        .where(and(eq(toolsTable.id, input.toolId), eq(toolsTable.workspaceId, context.access.workspaceId), openAccount(seen(context, tx))))
        .for("update");
      if (!tool?.actions.some((a) => a.name === input.action)) throw new ORPCError("NOT_FOUND", message("tools.notFound"));
      if (tool.disabled.includes(input.action) === !input.enabled) return tool;
      const disabled = tool.disabled.filter((name) => name !== input.action);
      if (!input.enabled) disabled.push(input.action);
      const [updated] = await tx
        .update(toolsTable)
        .set({ disabled, permissionRevision: sql`${toolsTable.permissionRevision} + 1` })
        .where(eq(toolsTable.id, tool.id))
        .returning();
      await recordToolUpdated(tx, context, tool.id, { permissions: "changed" });
      return updated!;
    });
    // Enabling revokes too: its new permission revision makes allows remembered for a run ask and, under strict
    // permissions, every Run of the tool. Unchanged, it narrows again: a retry after a narrowing that failed.
    await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
    return view(context, row);
  });

export const tools = {
  create,
  add,
  update,
  delete: remove,
  list,
  closed,
  askFor,
  get,
  refresh,
  authorize,
  connect,
  connectMailbox,
  disconnectMine,
  allowedAgents,
  removeAllowedAgent,
  shareMine,
  deleteMine,
  setupReadiness: setupReadinessOf,
  tickSetupStep,
  sendSetupStep,
  postponeSetup: postponeSetupOf,
  catalog,
  installFromCatalog,
  addFromCatalog,
  fillSettings,
  pollable,
  setPollable,
  setActionEnabled,
};
