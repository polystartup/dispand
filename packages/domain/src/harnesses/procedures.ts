import { hasLevel } from "../access/items.ts";
import { ORPCError } from "@orpc/server";
import { ClaudePermissionMode, CodexPermissionMode } from "@dispand/runner-protocol";
import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses as harnessesTable, modelPrices, runners, stepRuns } from "../db/schema.ts";
import { defaultModel, listModels, ModelListError } from "../cloud/models.ts";
import { newId } from "../ids.ts";
import { allowed, memberProcedure, permittedTo } from "../rpc/context.ts";
import type { SecretBox } from "../secrets.ts";
import { StorableText } from "../workflows/model.ts";
import { apiKeyAad, loadCloudHarness } from "./cloud.ts";
import { CloudFields, cloudRefusal, EFFORTS, type CloudKind, isLoopback, Name, takesTemperature, withoutCredentials } from "./model.ts";
import { message, type MessageKey, type MessageValues } from "../messages/index.ts";
import { logError } from "../log.ts";
import { ownRun } from "../tools/procedures.ts";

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

function toHarness(row: Row) {
  const { id, ownerId, name, model } = row;
  if (row.type === "cloud") {
    const { baseUrl, systemPrompt, maxTokens, effort, temperature } = row;
    return {
      id,
      ownerId,
      name,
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
    id,
    ownerId,
    name,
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

async function requireRunner(db: Db | Tx, workspaceId: string, runnerId: string, kind?: "claude-code" | "codex") {
  const [row] = await db
    .select({ clis: runners.clis })
    .from(runners)
    .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt)));
  if (!row) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  if (kind && !row.clis[kind === "claude-code" ? "claude" : "codex"]) bad("harness.cliNotReported", { cli: kind === "codex" ? "Codex" : "Claude Code" });
}

async function find(db: Db | Tx, workspaceId: string, id: string, lock = false) {
  const query = db
    .select()
    .from(harnessesTable)
    .where(and(eq(harnessesTable.id, id), eq(harnessesTable.workspaceId, workspaceId)));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  return row;
}

/** The caller's conversation whose setup card adds the harness (`runId`): it wakes once the harness can run. */
const Woken = z.object({ runId: z.string().max(100).optional() });

/** Records that a harness was made or removed, in the change's transaction: who, which harness, its name and kind, never its address or key. */
const recordHarnessLife = (
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: "harness.created" | "harness.deleted",
  harness: Pick<typeof harnessesTable.$inferSelect, "id" | "name" | "kind">,
) =>
  recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "harness", id: harness.id },
    details: { harnessName: harness.name, harnessKind: harness.kind },
  });

const create = permittedTo("harnesses")
  .input(z.intersection(Fields, Woken))
  .handler(async ({ input: { runId, ...input }, context }) => {
    if (runId !== undefined) await ownRun(context, runId);
    const id = newId("harness");
    if (input.type !== "cloud") await requireRunner(context.db, context.access.workspaceId, input.runnerId, input.kind);
    const row = await context.db.transaction(async (tx) => {
      const values =
        input.type === "cloud"
          ? { ...cloudValues(input, id, context.secrets, null), id, ownerId: context.actorId, workspaceId: context.access.workspaceId }
          : { ...input, type: "cli" as const, model: input.model ?? null, id, ownerId: context.actorId, workspaceId: context.access.workspaceId };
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
    return toHarness(row);
  });

const update = permittedTo("harnesses")
  .input(z.union([ClaudeFields.extend({ id: z.string() }), CodexFields.extend({ id: z.string() }), CloudFields.extend({ id: z.string() })]))
  .handler(async ({ input, context }) => {
    const { id, ...fields } = input;
    const row = await context.db.transaction(async (tx) => {
      // Locked: the key this keeps is the one stored now, never one another save just replaced. And its prices go
      // when this save changes its provider or address as it is now: a price a proposal applies locks it before
      // writing (`platform/spending-proposals.ts`), so one never outlives the address it was approved for.
      const current = await find(tx, context.access.workspaceId, id, true);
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
          await requireRunner(tx, context.access.workspaceId, fields.runnerId, fields.kind);
        }
        values = { ...fields, type: "cli" as const, model: fields.model ?? null };
      }
      const readdressed = values.kind !== current.kind || ("baseUrl" in values ? values.baseUrl : null) !== current.baseUrl;
      const [updated] = await tx
        .update(harnessesTable)
        .set({ ...values, ...(readdressed ? { addressChangedAt: new Date() } : {}) })
        .where(eq(harnessesTable.id, id))
        .returning();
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
    return toHarness(row);
  });

const remove = permittedTo("harnesses")
  .input(z.object({ id: z.string() }))
  .handler(async ({ input, context }) => {
    await context.db.transaction(async (tx) => {
      const row = await find(tx, context.access.workspaceId, input.id, true);
      const [used] = await tx.select({ n: count() }).from(agents).where(eq(agents.harnessId, input.id));
      if (used && used.n > 0) throw new ORPCError("CONFLICT", message("harness.usedByAgent"));
      await tx.delete(harnessesTable).where(eq(harnessesTable.id, input.id));
      await recordHarnessLife(tx, context, "harness.deleted", row);
    });
  });

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select()
    .from(harnessesTable)
    .where(eq(harnessesTable.workspaceId, context.access.workspaceId))
    .orderBy(asc(harnessesTable.createdAt), asc(harnessesTable.id));
  return rows.map(toHarness);
});

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  return toHarness(await find(context.db, context.access.workspaceId, input.id));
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
    if (!("harnessId" in input) && !(await allowed(context, "harnesses"))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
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
 * What the new cloud harness form presets from a key not saved yet, for a manager: the provider's
 * models and the one to start from (null when the list doesn't tell). The key goes only to the
 * provider, as `models` sends it.
 */
const detect = permittedTo("harnesses")
  .input(CloudFields.pick({ kind: true, baseUrl: true, apiKey: true }))
  .handler(async ({ input }) => {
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
    })
    .from(harnessesTable)
    .leftJoin(runners, eq(runners.id, harnessesTable.runnerId))
    .where(eq(harnessesTable.workspaceId, context.access.workspaceId))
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
  return rows.map(({ runnerId, runnerName, runnerRevokedAt, ...r }) => ({
    ...r,
    runner: runnerId && runnerName !== null ? { name: runnerName, connected: runnerRevokedAt === null && context.hub.isOnline(runnerId) } : null,
    working: byHarness.get(r.id)?.working ?? 0,
    queued: byHarness.get(r.id)?.queued ?? 0,
  }));
});

/**
 * Sets a harness's limit. Raising it starts queued steps at once; lowering it stops nothing: new
 * turns wait until the sessions working are fewer than the limit.
 */
const setLimit = permittedTo("harnesses")
  .input(z.object({ id: z.string(), maxWorking: MaxWorking }))
  .handler(async ({ input, context }) => {
    await find(context.db, context.access.workspaceId, input.id);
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
