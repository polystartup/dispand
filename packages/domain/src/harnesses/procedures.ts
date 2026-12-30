import { openToAllAt, ownersAloneAt } from "../access/kinds.ts";
import { openToAll, ownersAlone } from "../access/settings.ts";
import { hasLevel } from "../access/items.ts";
import { ORPCError } from "@orpc/server";
import { ClaudePermissionMode, CodexPermissionMode } from "@dispand/runner-protocol";
import { and, asc, count, eq, getTableColumns, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, HARNESS_ACCESS, harnesses as harnessesTable, modelPrices, runners, stepRuns, user } from "../db/schema.ts";
import { defaultModel, listModels, ModelListError } from "../cloud/models.ts";
import { newId } from "../ids.ts";
import { allowed, holds, jobPermitted, memberProcedure, notJob } from "../rpc/context.ts";
import { accessible } from "../access/check.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import type { SecretBox } from "../secrets.ts";
import { StorableText } from "../workflows/model.ts";
import { apiKeyAad, loadCloudHarness } from "./cloud.ts";
import { CloudFields, cloudRefusal, EFFORTS, type CloudKind, isLoopback, Name, takesTemperature, withoutCredentials } from "./model.ts";
import { message, type MessageKey, type MessageValues } from "../messages/index.ts";
import { logError } from "../log.ts";
import { ownRun } from "../tools/procedures.ts";
import { managesOrMember, requireAdder } from "../workspace/people.ts";

/** A model the CLI is started with (`--model`): an alias like `opus` or a full model id. */
export const ModelName = StorableText(100).trim().min(1);

const CliShared = {
  // Optional: CLI harnesses came first, and callers still send them without a type.
  type: z.literal("cli").optional(),
  name: Name,
  runnerId: z.string(),
  model: ModelName.optional(),
  effort: z.enum(EFFORTS).nullish(),
};
// Each CLI takes the permission modes its runner sessions accept.
export const ClaudeFields = z.object({ ...CliShared, kind: z.literal("claude-code"), permissionMode: ClaudePermissionMode });
export const CodexFields = z.object({ ...CliShared, kind: z.literal("codex"), permissionMode: CodexPermissionMode });

type CloudFields = z.infer<typeof CloudFields>;

const Fields = z.union([ClaudeFields, CodexFields, CloudFields]);

type Row = typeof harnessesTable.$inferSelect;

/** A Private harness whose owner no longer works in the workspace (Read-only, or gone): kept, serving nothing. */
const pausedSql = (db: Db | Tx, workspaceId: string) =>
  sql<boolean>`(${ownersAloneAt(harnessesTable.access)} and not ${hasRole(db, harnessesTable.ownerId, workspaceId)})`;

/**
 * A harness as the caller reads it. Who added it is never shown to the rest: its owner reads it as theirs (`mine`), and who
 * oversees the workspace reads anyone else's name (`owner`), as for any item (`Seer`).
 */
function toHarness(row: Row & { ownerName?: string | null; paused?: boolean }, seer: Seer) {
  const { id, name, model, access } = row;
  const mine = !seer.job && row.ownerId === seer.actorId;
  const view = { id, access, mine, paused: !!row.paused, ...(row.ownerName && !mine && seer.oversees ? { owner: { name: row.ownerName } } : {}), name };
  // Its owner and who oversees read its `ownerId`; nobody else learns who added it.
  const shown = mine || seer.oversees ? { ...view, ownerId: row.ownerId } : view;
  if (row.type === "cloud") {
    const { baseUrl, systemPrompt, maxTokens, effort, temperature } = row;
    return {
      ...shown,
      type: "cloud" as const,
      kind: row.kind as CloudKind,
      // Never a user name or password an older save kept in it.
      ...(baseUrl === null ? {} : { baseUrl: withoutCredentials(baseUrl) }),
      model: model ?? "",
      systemPrompt: systemPrompt ?? "",
      ...(maxTokens === null ? {} : { maxTokens }),
      ...(effort === null ? {} : { effort }),
      ...(temperature === null ? {} : { temperature }),
      apiKeySet: row.apiKeySealed !== null,
    };
  }
  const cli = {
    ...shown,
    type: "cli" as const,
    runnerId: row.runnerId!,
    ...(model === null ? {} : { model }),
    ...(row.effort === null ? {} : { effort: row.effort }),
  };
  return row.kind === "codex"
    ? { ...cli, kind: "codex" as const, permissionMode: row.permissionMode as z.infer<typeof CodexPermissionMode> }
    : { ...cli, kind: "claude-code" as const, permissionMode: row.permissionMode! };
}

function bad(key: MessageKey, values?: MessageValues): never {
  throw new ORPCError("BAD_REQUEST", message(key, values));
}

function cloudValues(fields: CloudFields, id: string, secrets: SecretBox, keptSealed: string | null) {
  if (fields.temperature !== undefined && !takesTemperature(fields.kind)) bad("harness.cloud.temperature");
  const sealed = fields.apiKey === undefined ? keptSealed : fields.apiKey === "" ? null : secrets.seal(fields.apiKey, apiKeyAad(id));
  const refused = cloudRefusal(fields.kind, fields.baseUrl, sealed !== null);
  if (refused) bad(refused.key);
  return {
    type: "cloud" as const,
    name: fields.name,
    runnerId: null,
    kind: fields.kind,
    permissionMode: null,
    model: fields.model,
    baseUrl: fields.baseUrl ?? null,
    apiKeySealed: sealed,
    systemPrompt: fields.systemPrompt,
    maxTokens: fields.maxTokens ?? null,
    effort: fields.effort ?? null,
    temperature: fields.temperature ?? null,
  };
}

/**
 * The live runner a harness is put on, or NOT_FOUND. `on`: who puts it there, who must be able to use the runner, and how
 * widely the harness is shared: a Workspace harness can't be on a Private runner, which serves its owner's work alone.
 */
async function requireRunner(
  db: Db | Tx,
  workspaceId: string,
  runnerId: string,
  kind?: "claude-code" | "codex",
  on?: { caller: Caller; access: Access; ownerId: string | null },
) {
  const [row] = await db
    .select({ clis: runners.clis, access: runners.access, ownerId: runners.ownerId })
    .from(runners)
    .where(
      and(eq(runners.id, runnerId), eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt), on ? accessible("runner", on.caller, "view") : undefined),
    )
    // Held while the harness is written: its access can't change under it (`access.set` locks it to change it).
    .for("share");
  if (!row) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  // A Private runner serves its owner alone: only their own Private harnesses go there, as `runners.move` holds.
  if (on && ownersAlone(row) && (openToAll(on) || on.ownerId !== row.ownerId)) bad("harness.privateRunner");
  if (kind && !row.clis[kind === "claude-code" ? "claude" : "codex"]) bad("harness.cliNotReported", { cli: kind === "codex" ? "Codex" : "Claude Code" });
}

/** Modes that let a CLI run more without asking than its default. */
export const WIDENING: readonly string[] = ["acceptEdits", "bypassPermissions"];

/**
 * Refused, for anyone without Manage harnesses, what reaches past their own: a model at an address they give (a base URL, or
 * a compatible provider's), which the server would call, and a CLI mode wider than its default on a runner other than their own
 * Private one, which runs on someone else's machine. Read in `db`, the write's transaction when there is one.
 */
async function refuseWider(
  context: Context,
  db: Db | Tx,
  fields: { type?: "cli" | "cloud" | undefined; kind: string; baseUrl?: string | undefined; runnerId?: string; permissionMode?: string },
) {
  const cloud = fields.type === "cloud";
  if (cloud ? !fields.baseUrl && fields.kind !== "openai-compatible" : !WIDENING.includes(fields.permissionMode ?? "default")) return;
  // A person's role read again in `db`, as the write's own check reads it (`requireAdder`): one just taken away widens nothing.
  if (context.job ? await holds({ ...context, db }, "harnesses") : await managesOrMember(db, context.actorId, context.access, "harnesses")) return;
  if (cloud) throw new ORPCError("FORBIDDEN", message("harness.cloud.addressManagers"));
  const [runner] = await db.select({ access: runners.access, ownerId: runners.ownerId }).from(runners).where(eq(runners.id, fields.runnerId!));
  if (context.job || !runner || !ownersAlone(runner) || runner.ownerId !== context.actorId) throw new ORPCError("FORBIDDEN", message("harness.modeManagers"));
}

type Access = (typeof HARNESS_ACCESS)[number];
type Caller = Parameters<typeof accessible>[1];
type Context = Parameters<typeof holds>[0] & { access: { workspaceId: string }; job?: unknown };
type Seer = { actorId: string; job?: unknown; oversees: boolean };

const callerOf = (context: Context & { job?: { runId: string } | undefined; approvedBy?: string | undefined }): Caller => ({
  db: context.db,
  ownerId: context.actorId,
  job: context.job,
  approvedBy: context.approvedBy,
});

/**
 * The harnesses the caller may change (`removing`: delete): their own Private ones, a person's and never a Job's; and for
 * who manages harnesses, the Workspace ones. Someone else's Private one, its key, address, model and token cap included,
 * only its owner changes, as everywhere else for private items: who manages harnesses only sees it and deletes it.
 */
async function changeable(context: Context, removing = false): Promise<SQL> {
  const ofWorkspace = eq(harnessesTable.workspaceId, context.access.workspaceId);
  // A Job changes none of its person's own: their harness stays theirs to change.
  const own = and(ownersAloneAt(harnessesTable.access), eq(harnessesTable.ownerId, context.actorId), context.job ? sql`false` : undefined)!;
  if (await holds(context, "harnesses")) return removing ? ofWorkspace : and(ofWorkspace, or(openToAllAt(harnessesTable.access), own))!;
  return and(ofWorkspace, own)!;
}

/** Who adds a harness: anyone who works in the workspace for their own Private one, Manage harnesses for a Workspace one (a Job only so). */
async function mayAdd(context: Context, access: Access) {
  // A Private one is a person's own, never a Job's, whatever its person may do.
  if (ownersAlone({ access }) && context.job) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
  if (await holds(context, "harnesses")) return;
  if (!ownersAlone({ access }) || context.job) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
}

/** The harnesses the caller sees: those they may use, and for who oversees the workspace, everyone's, with its owner's name where shown. */
async function seen(context: Context & { job?: { runId: string } | undefined; approvedBy?: string | undefined }) {
  const oversees = !context.job && (await holds(context, "oversee"));
  const seer: Seer = { actorId: context.actorId, job: context.job, oversees };
  return { seer, where: oversees ? undefined : accessible("harness", callerOf(context), "view") };
}

/** Its owner's name, while they may still open the workspace, Read-only too: whose paused harness it is. */
const ownerName = (db: Db | Tx, workspaceId: string) =>
  sql<string | null>`(select ${user.name} from ${user} where ${user.id} = ${harnessesTable.ownerId} and ${canRead(db, user.id, workspaceId)})`;

async function find(db: Db | Tx, workspaceId: string, id: string, lock = false, where?: SQL) {
  const query = db
    .select()
    .from(harnessesTable)
    .where(and(eq(harnessesTable.id, id), eq(harnessesTable.workspaceId, workspaceId), where));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  return row;
}

/**
 * A harness the caller may change (`changeable`), read in `db`. One they may only see is FORBIDDEN, as the permission it
 * takes says; any other, NOT_FOUND, never telling another person's Private one is there.
 */
async function findChangeable(context: Parameters<typeof seen>[0], db: Db | Tx, id: string, lock = false, removing = false) {
  const { workspaceId } = context.access;
  try {
    // Read in `db`, the caller's transaction when there is one.
    return await find(db, workspaceId, id, lock, await changeable({ ...context, db }, removing));
  } catch (error) {
    const [shown] = await db
      .select({ id: harnessesTable.id })
      .from(harnessesTable)
      .where(and(eq(harnessesTable.id, id), eq(harnessesTable.workspaceId, workspaceId), accessible("harness", { ...callerOf(context), db }, "view")));
    throw shown ? new ORPCError("FORBIDDEN", message("workspace.managerOnly")) : error;
  }
}

/** The caller's conversation whose setup card adds the harness (`runId`): it wakes once the harness can run. */
const Woken = z.object({ runId: z.string().max(100).optional() });
/** Who a new harness serves: its owner's own work alone, or the workspace's (`mayAdd`). */
const Shared = z.object({ access: z.enum(HARNESS_ACCESS).default("workspace") });

/** What a harness's deletion row keeps of who saw it: its access, and a Private one's owner (never a Workspace one's registrant). */
const deletedAs = ({ access, ownerId }: { access: "private" | "workspace"; ownerId: string | null }) =>
  ownersAlone({ access }) && ownerId ? { access, userId: ownerId } : { access };

/** Records that a harness was made or removed, in the change's transaction: who, which harness, its name and kind, never its address or key. */
const recordHarnessLife = (
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: "harness.created" | "harness.deleted",
  harness: Pick<typeof harnessesTable.$inferSelect, "id" | "name" | "kind" | "access" | "ownerId">,
) =>
  recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "harness", id: harness.id },
    // A deletion says its access, and a Private one's owner: its rows stay with who saw it (`openHeld`).
    details: { harnessName: harness.name, harnessKind: harness.kind, ...(action === "harness.deleted" ? deletedAs(harness) : {}) },
  });

const create = memberProcedure
  .use(notJob)
  .input(z.intersection(Fields, Woken.extend(Shared.shape)))
  .handler(async ({ input: { runId, access, ...input }, context }) => {
    await mayAdd(context, access);
    if (runId !== undefined) await ownRun(context, runId);
    const id = newId("harness");
    const row = await context.db.transaction(async (tx) => {
      // Checked again where it writes: a right just taken away, or a runner just made Private, refuses it.
      if (!context.job) await requireAdder(tx, context.actorId, context.access, "harnesses", access);
      if (input.type !== "cloud")
        await requireRunner(tx, context.access.workspaceId, input.runnerId, input.kind, {
          caller: { ...callerOf(context), db: tx },
          access,
          ownerId: context.actorId,
        });
      // After its runner is held: one made Workspace meanwhile is read as it is now.
      await refuseWider(context, tx, input);
      const mine = { id, ownerId: context.actorId, workspaceId: context.access.workspaceId, access };
      const values =
        input.type === "cloud"
          ? { ...cloudValues(input, id, context.secrets, null), ...mine }
          : { ...input, type: "cli" as const, model: input.model ?? null, ...mine };
      const [made] = (await tx.insert(harnessesTable).values(values).returning()) as [typeof harnessesTable.$inferSelect];
      await recordHarnessLife(tx, context, "harness.created", made);
      return made;
    });
    // A step of the conversation's setup just done (a model, or a runner's CLI, that runs now): its agent carries on. A wake that fails never fails the save.
    if (runId && (row.type === "cloud" || (row.runnerId !== null && context.hub.isOnline(row.runnerId))))
      await context.engine
        .wakeChat(
          runId,
          { kind: "event", event: row.type === "cloud" ? "model-connected" : "runner-connected", harnessId: row.id, name: row.name },
          context.actorId,
        )
        .catch((error: unknown) => logError("setup wake failed", error, { ref: runId }));
    return toHarness(row, { actorId: context.actorId, job: context.job, oversees: false });
  });

const update = memberProcedure
  .use(notJob)
  .input(z.union([ClaudeFields.extend({ id: z.string() }), CodexFields.extend({ id: z.string() }), CloudFields.extend({ id: z.string() })]))
  .handler(async ({ input, context }) => {
    const { id, ...fields } = input;
    const row = await context.db.transaction(async (tx) => {
      // Locked: the key this keeps is the one stored now, never one another save just replaced. And its prices go
      // when this save changes its provider or address as it is now: a price a proposal applies locks it before
      // writing (`platform/spending-proposals.ts`), so one never outlives the address it was approved for.
      // Its runners first, the one it is on and the one it moves to, in id order: as an access save holds them (`access.set`).
      const [on] = await tx.select({ runnerId: harnessesTable.runnerId }).from(harnessesTable).where(eq(harnessesTable.id, id));
      const held = [...new Set([on?.runnerId, "runnerId" in fields ? fields.runnerId : undefined].filter((r): r is string => !!r))].sort();
      if (held.length) await tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, held)).orderBy(asc(runners.id)).for("share");
      const current = await findChangeable(context, tx, id, true);
      if ((fields.type ?? "cli") !== current.type) bad("harness.kindFixed");
      let values;
      if (fields.type === "cloud") {
        // The address is listed without a user name and password an older save kept in it: sent back as listed, it keeps them.
        const baseUrl = current.baseUrl !== null && fields.baseUrl === withoutCredentials(current.baseUrl) ? current.baseUrl : fields.baseUrl;
        // A saved key only ever goes to the provider and URL it was saved for, and so do the prices a manager set there.
        const sameTarget = fields.kind === current.kind && (baseUrl ?? null) === current.baseUrl;
        values = cloudValues({ ...fields, baseUrl }, id, context.secrets, sameTarget ? current.apiKeySealed : null);
      } else {
        // Keep existing harnesses editable when the runner or its CLI is gone.
        if (fields.runnerId !== current.runnerId || fields.kind !== current.kind) {
          await requireRunner(tx, context.access.workspaceId, fields.runnerId, fields.kind, {
            caller: { ...callerOf(context), db: tx },
            access: current.access,
            ownerId: current.ownerId,
          });
        }
        values = { ...fields, type: "cli" as const, model: fields.model ?? null };
      }
      // After its new runner is held, as `create` reads it; its runner's own access change waits on this row (`access.set`).
      await refuseWider(context, tx, fields);
      const readdressed = values.kind !== current.kind || ("baseUrl" in values ? values.baseUrl : null) !== current.baseUrl;
      const [updated] = await tx
        .update(harnessesTable)
        .set({ ...values, ...(readdressed ? { addressChangedAt: new Date() } : {}) })
        .where(eq(harnessesTable.id, id))
        .returning({ ...getTableColumns(harnessesTable), paused: pausedSql(tx, context.access.workspaceId) });
      if (readdressed) await tx.delete(modelPrices).where(eq(modelPrices.harnessId, id));
      // An agent's whole conversations go to its model: who pointed it elsewhere, or moved it to another runner, is recorded.
      await recordAudit(tx, {
        ...calledBy(context),
        action: "harness.updated",
        resource: { type: "harness", id },
        details: {
          harnessKind: updated!.kind,
          ...(readdressed ? { address: "changed" } : {}),
          ...((updated!.systemPrompt || null) !== (current.systemPrompt || null) ? { instructions: "changed" } : {}),
          ...(updated!.permissionMode !== current.permissionMode ? { permissions: "changed" } : {}),
          ...(updated!.runnerId && updated!.runnerId !== current.runnerId ? { runnerId: updated!.runnerId } : {}),
        },
      });
      return updated!;
    });
    return toHarness(row, { actorId: context.actorId, job: context.job, oversees: false });
  });

const remove = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string() }))
  .handler(async ({ input, context }) => {
    await context.db.transaction(async (tx) => {
      const row = await findChangeable(context, tx, input.id, true, true);
      const [used] = await tx.select({ n: count() }).from(agents).where(eq(agents.harnessId, input.id));
      if (used && used.n > 0) throw new ORPCError("CONFLICT", message("harness.usedByAgent"));
      await tx.delete(harnessesTable).where(eq(harnessesTable.id, input.id));
      await recordHarnessLife(tx, context, "harness.deleted", row);
    });
  });

/** The harnesses the caller sees (`seen`), with `id` one of them alone. */
async function seenRows(context: Parameters<typeof seen>[0], id?: string) {
  const { seer, where } = await seen(context);
  const rows = await context.db
    .select({
      ...getTableColumns(harnessesTable),
      ownerName: ownerName(context.db, context.access.workspaceId),
      // A Private one whose owner is Read-only now: kept, serving nothing until the role comes back (`runners/serves.ts`).
      paused: pausedSql(context.db, context.access.workspaceId),
    })
    .from(harnessesTable)
    .where(and(eq(harnessesTable.workspaceId, context.access.workspaceId), id === undefined ? undefined : eq(harnessesTable.id, id), where))
    .orderBy(asc(harnessesTable.createdAt), asc(harnessesTable.id));
  return rows.map((row) => toHarness(row, seer));
}

const list = memberProcedure.handler(({ context }) => seenRows(context));

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const [found] = await seenRows(context, input.id);
  if (!found) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  return found;
});

/**
 * The models a cloud provider offers, for the harness form: of a saved harness (with its stored
 * key), for any member (an agent's model is picked from it), or of what the harness form holds,
 * for a manager only. Provider failures come back as a short reason, never its body.
 */
const models = memberProcedure
  .input(
    z.union([
      z.object({ harnessId: z.string() }),
      z.object({ runnerId: z.string(), kind: z.enum(["codex", "claude-code"]) }),
      CloudFields.pick({ kind: true, baseUrl: true, apiKey: true }),
    ]),
  )
  .handler(async ({ input, context }) => {
    const cliModels = async (runnerId: string, kind: "codex" | "claude-code") => {
      try {
        const reply = await context.hub.models(runnerId, { type: "models.request", requestId: newId("models"), harness: kind });
        if (reply.error || !reply.models) throw new Error("Model discovery failed");
        return reply.models;
      } catch {
        throw new ORPCError("BAD_REQUEST", message("harness.modelsUnavailable"));
      }
    };
    // What the form holds, for anyone who may add a harness: a person, or a Job for who manages harnesses (`mayAdd`).
    if (!("harnessId" in input) && context.job && !(await allowed(context, "harnesses"))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    if (!("harnessId" in input) && !("runnerId" in input)) await refuseWider(context, context.db, { type: "cloud", ...input });
    // Only on a harness and a runner the caller may have work run on: a Private one asks its owner's key or machine.
    const mayUse = async (kind: "harness" | "runner", id: string) => {
      if (!(await hasLevel({ db: context.db, ownerId: context.actorId }, context.access.workspaceId, { kind, id }, "view")))
        throw new ORPCError("NOT_FOUND", message(kind === "harness" ? "agent.harnessNotFound" : "tools.runnerNotFound"));
    };
    if ("runnerId" in input) {
      await requireRunner(context.db, context.access.workspaceId, input.runnerId);
      await mayUse("runner", input.runnerId);
      return cliModels(input.runnerId, input.kind);
    }
    if ("harnessId" in input) {
      const row = await find(context.db, context.access.workspaceId, input.harnessId);
      await mayUse("harness", row.id);
      if (row.runnerId) await mayUse("runner", row.runnerId);
      if (row.type !== "cloud") {
        return cliModels(row.runnerId!, row.kind as "codex" | "claude-code");
      }
      return cloudModels(await loadCloudHarness(context.db, context.secrets, row.workspaceId, row.id));
    }
    return cloudModels(input);
  });

/** A provider's models for a key: refused before any call where a harness couldn't be saved; its failures as a short reason, never its body. */
async function cloudModels(target: { kind: CloudKind; baseUrl?: string | undefined; apiKey?: string | undefined }) {
  if (target.kind === "openai-compatible" && !target.baseUrl) bad("harness.cloud.needsBaseUrl");
  if (target.apiKey && target.baseUrl && new URL(target.baseUrl).protocol === "http:" && !isLoopback(new URL(target.baseUrl))) {
    bad("harness.cloud.keyHttps");
  }
  try {
    return await listModels(target.kind, target.baseUrl || undefined, target.apiKey || undefined);
  } catch (error) {
    if (error instanceof ModelListError) throw error;
    throw new ORPCError("INTERNAL_SERVER_ERROR", message("harness.modelsFailed"));
  }
}

/**
 * What the new cloud harness form presets from a key not saved yet, for whoever may add one (`mayAdd`, Private at least):
 * the provider's models and the one to start from (null when the list doesn't tell). The key goes only to the provider,
 * as `models` sends it.
 */
const detect = memberProcedure
  .use(notJob)
  .input(CloudFields.pick({ kind: true, baseUrl: true, apiKey: true }))
  .handler(async ({ input, context }) => {
    await mayAdd(context, "private");
    await refuseWider(context, context.db, { type: "cloud", ...input });
    const models = await cloudModels(input);
    return { models, model: defaultModel(input.kind, models) };
  });

/** How many sessions of a harness may work on a turn at once. */
export const MaxWorking = z.number().int().min(1).max(100);

/**
 * Every harness with its limit, and its sessions working and its steps queued now; what it is (a
 * CLI on a runner, or a cloud provider), its model, and for a CLI its runner's name and whether
 * that runner is connected now. Never its key, base URL or settings: agents read this to pick a
 * harness.
 */
const limits = memberProcedure.handler(async ({ context }) => {
  const { where } = await seen(context);
  const rows = await context.db
    .select({
      id: harnessesTable.id,
      name: harnessesTable.name,
      type: harnessesTable.type,
      kind: harnessesTable.kind,
      model: harnessesTable.model,
      runnerId: harnessesTable.runnerId,
      runnerName: runners.name,
      runnerRevokedAt: runners.revokedAt,
      maxWorking: harnessesTable.maxWorking,
      access: harnessesTable.access,
      ownerId: harnessesTable.ownerId,
    })
    .from(harnessesTable)
    .leftJoin(runners, eq(runners.id, harnessesTable.runnerId))
    .where(and(eq(harnessesTable.workspaceId, context.access.workspaceId), where))
    .orderBy(asc(harnessesTable.createdAt), asc(harnessesTable.id));
  const ids = rows.map((r) => r.id);
  const now = ids.length
    ? await context.db
        .select({
          harnessId: stepRuns.harnessId,
          working: sql<number>`count(*) filter (where ${stepRuns.working})`.mapWith(Number),
          queued: sql<number>`count(*) filter (where ${stepRuns.queuedAt} is not null)`.mapWith(Number),
        })
        .from(stepRuns)
        .where(inArray(stepRuns.harnessId, ids))
        .groupBy(stepRuns.harnessId)
    : [];
  const byHarness = new Map(now.map((n) => [n.harnessId, n]));
  // `mine`: a Private one whose limit its owner alone changes (`changeable`); never who owns another's.
  return rows.map(({ runnerId, runnerName, runnerRevokedAt, ownerId, ...r }) => ({
    ...r,
    mine: !context.job && ownerId === context.actorId,
    runner: runnerId && runnerName !== null ? { name: runnerName, connected: runnerRevokedAt === null && context.hub.isOnline(runnerId) } : null,
    working: byHarness.get(r.id)?.working ?? 0,
    queued: byHarness.get(r.id)?.queued ?? 0,
  }));
});

/**
 * Sets a harness's limit. Raising it starts queued steps at once; lowering it stops nothing: new
 * turns wait until the sessions working are fewer than the limit.
 */
const setLimit = memberProcedure
  .use(jobPermitted.harnesses)
  .input(z.object({ id: z.string(), maxWorking: MaxWorking }))
  .handler(async ({ input, context }) => {
    await findChangeable(context, context.db, input.id);
    // Which harness took more or fewer sessions working at once: the count, written only when it changed.
    await context.engine.setLimit(input.id, input.maxWorking, async (tx, was) => {
      if (was.maxWorking === input.maxWorking) return;
      await recordAudit(tx, {
        ...calledBy(context),
        action: "harness.updated",
        resource: { type: "harness", id: input.id },
        details: { harnessKind: was.kind, maxWorking: input.maxWorking },
      });
    });
    return { id: input.id, maxWorking: input.maxWorking };
  });

export const harnesses = { create, update, delete: remove, list, get, models, detect, limits, setLimit };
