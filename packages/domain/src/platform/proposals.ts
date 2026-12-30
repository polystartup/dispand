import { accessible } from "../access/check.ts";
import { everyone } from "../access/kinds.ts";
import { openAccount } from "../tools/access.ts";
import { ORPCError } from "@orpc/server";
import { JOB_SERVER_NAME, storable } from "@dispand/runner-protocol";
import { randomBytes } from "node:crypto";
import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import {
  agents,
  artifacts,
  audit,
  type CREATED_KINDS,
  fields,
  harnesses,
  organizationMembers,
  pages,
  pageVersions,
  pluginReadings,
  plugins,
  proposals,
  questions,
  runners,
  runs,
  setupSteps,
  skillPackages,
  rows as rowsTable,
  tables,
  teams,
  tools as toolsTable,
  triggers,
  user,
  workflows,
  workspaceMembers,
  type ManagerStep,
  type NotesDraft,
  type AccountShown,
  type ProposalItem,
  PERMISSIONS,
  type Permission,
} from "../db/schema.ts";
import { assistantGuard } from "../agents/builtin.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { lockRun } from "../engine/step-rows.ts";
import { eachScope } from "../db/scope.ts";
import { workspaceScopes } from "../engine/discovery.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { recordCreated } from "../plugins/created.ts";
import { isBuilt } from "../pages/built.ts";
import { declared, destroys, pagePermissions, type PageShown, type Powers, tableIdsOf as pageTables, withoutAddresses } from "../pages/powers.ts";
import { english, isMessageKey, message, type Message, type MessageValues, say, sentence, type Text } from "../messages/index.ts";
import { keptTeamName } from "../workspace/teams.ts";
import { canonical } from "./approvals.ts";
import { catalogEntry, defaultDisabled, defaultUnasked } from "../tools/catalog.ts";
import { FROZEN_REVISION, savedPermissions, strictTargets, toolPermissionTarget } from "../agents/tool-ask.ts";
import { attachmentsById } from "../data/files.ts";
import type { Cell } from "../data/fields.ts";
import { namedRows } from "../data/rows.ts";
import { HIDDEN_TABLE } from "../data/fields.ts";
import { shownConfig, shownDef } from "../data/managers-only.ts";
import { hiddenTables, markOf, mayOpenTable, reachOf, type TableCaller } from "../data/table-access.ts";
import type { TableScope } from "./bundles.ts";
import { type ById, NEW_TABLE, tableOf, toFieldIds } from "./field-names.ts";
import { FieldWalk, madeId, type Shape } from "./proposal-fields.ts";
import { tableScope } from "./rights.ts";
import { serverName, splitSecretUrl } from "../tools/store.ts";
import { agentNameFor, jobReader, nameFor, openAgent, openTrigger, recordedAgentNameSql, recordedNameSql, type TriggerReader } from "../triggers/access.ts";
import { type DropKinds, type Drops, dropsAny, itemDrops } from "../triggers/drops.ts";
import { configChecked, filterFieldsOf, needsPrimitive, startsByItself, type TriggerConfig } from "../triggers/model.ts";
import { connectedOn, isChat, privateAmong, privateHeld } from "../triggers/private-use.ts";
import { personsHoldOf, wouldDrop } from "../triggers/procedures.ts";
import { tableIdsOf } from "../workflows/data-steps.ts";
import { agentIdsOf, type WorkflowDef, workflowEffects } from "../workflows/model.ts";
import { toolIdsOf } from "../workflows/tool-steps.ts";
import { readableRun } from "../workspace/access.ts";
import { canRead, placeOfRun } from "../workspace/authorize.ts";
import { notHeld } from "../workspace/gate.ts";
import { workspacePeopleRows } from "../workspace/people.ts";
import { identities, isConversation, leaveOut, type LeftOut, managerStepTitle } from "./manager-items.ts";
import type { BuildInput } from "../pages/build.ts";
import type { JobIdentity, PlatformApp } from "./call.ts";
import type { PlatformTool } from "./tools.ts";
import { can, permissionsOf, permissionsOfEach } from "../workspace/permissions.ts";

// Proposals: what changes what agents may do is a person's decision. An agent lists the exact
// writes it wants to make (each a configuration write, with its input), asks for them with
// `request_approval`, and may then make exactly those, once each and in the order listed, or have
// `proposal_apply` make them. The owner reads the list from this row, never from the agent's words.
// A field an item names is the one the items before it leave (`proposal-fields.ts`). A grant runs
// only on such an item; any other listed write may also be made directly, as without a proposal.

/** A proposal is shown whole: no more writes than this, and no more than this as JSON. */
export const MAX_ITEMS = 60;
export const MAX_BYTES = 64 * 1024;
const TOO_LARGE = "The proposal is too large to show whole (at most 64 KiB): make several, or shorten the texts";
/** A generated plugin's business name, at most this long. */
export const MAX_PLUGIN = 100;

const CLI_PREFIX = `mcp__${JOB_SERVER_NAME}__`;

/** What the card leads with, in the agent's words: at most this long. */
export const MAX_OUTCOME = 120;
export const MAX_DIFFERENCE = 300;
export const MAX_GROUP_NAME = 80;

export const ProposeInput = z.object({
  outcome: z
    .string()
    .trim()
    .min(1)
    .max(MAX_OUTCOME)
    .describe(
      'What the person gets, in their own words: the outcome of their request this proposal delivers, as a short title ("Route urgent requests to On-call"). The card leads with it.',
    ),
  difference: z
    .string()
    .trim()
    .min(1)
    .max(MAX_DIFFERENCE)
    .describe(
      'One sentence on the difference approving makes, in the person\'s words: what happens today, and what happens once approved ("Today, every request goes to Support. With this change, urgent ones reach On-call.").',
    ),
  groups: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(MAX_GROUP_NAME).describe("An outcome of the request these items deliver, short"),
        items: z.array(z.number().int().min(0)).min(1).describe("The indexes of its items, from 0"),
      }),
    )
    .min(1)
    .max(MAX_ITEMS)
    .optional()
    .describe(
      "For more than one item: short groups the person reads them in, each named after an outcome of the request. Every item in exactly one group; an item that configures what an earlier item creates (a field of its table, a trigger or a permission of its agent) in that item's group. Groups only help reading: the person approves the whole proposal.",
    ),
  items: z
    .array(z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) }))
    .describe(
      'The writes to approve, in order: each a tool\'s name (such as tables_create or agents_create) and the exact input you will call it with. Where an id goes, { "$item": n } names what the earlier item n (counted from 0) creates.',
    ),
  plugin: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PLUGIN)
    .optional()
    .describe(
      'The business or use case this setup is for, such as "Acme Law": once applied, what the items create is recorded in the workspace\'s plugin "Generated: <this name>". Give the same name to every proposal of one setup.',
    ),
});

export const ApplyInput = z.object({ proposalId: z.string().describe("The id propose gave you, of a proposal the owner approved") });

/** A Zod error in the words a direct call gives: each problem, at its path. */
/** A refinement's message may be a key (`params` its values): an agent reads it as its English sentence. */
export const issues = (error: z.ZodError): string =>
  error.issues
    .map(
      (e) =>
        `${e.path.join(".") || "input"}: ${isMessageKey(e.message) ? english(e.message, e.code === "custom" ? (e.params as MessageValues | undefined) : undefined) : e.message}`,
    )
    .join("; ");

/** `{ "$item": n }`: what item `n` of the same proposal created; with `$field`, the Name field of the table it created (`FieldRef`). */
type ItemRef = { $item: number; $field?: "Name" };
const isRef = (value: unknown): value is ItemRef => value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "$item");

/** `value` with every reference replaced by `to(n)`: a placeholder when proposed, a created id when used. */
function mapRefs(value: unknown, to: (ref: unknown) => unknown): unknown {
  if (isRef(value)) return to(value);
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, to));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapRefs(v, to)]));
  return value;
}

/** What a reference stands for while its item is parsed: no text an agent could write, and an id's characters only (a node's `fieldId` takes no dot). */
const placeholderOf = (nonce: string, ref: ItemRef) => `${nonce}${String(ref.$item)}${ref.$field ? `_${ref.$field}` : ""}`;

/** `value` with each of these strings put back as the reference it stood for. */
function restoreRefs(value: unknown, placeholders: Map<string, ItemRef>): unknown {
  if (typeof value === "string") return placeholders.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => restoreRefs(v, placeholders));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreRefs(v, placeholders)]));
  return value;
}

/**
 * An item's input with its references replaced by what the items they name created; null when
 * one of those wasn't used, or created nothing.
 */
export function resolveRefs(items: ProposalItem[], input: unknown): unknown {
  let missing = false;
  const resolved = mapRefs(input, (ref) => {
    const created = madeId(items, ref as ItemRef);
    if (created === undefined) missing = true;
    return created;
  });
  return missing ? null : resolved;
}

/**
 * `input` parsed by `schema` as `createProposal` parses an item: each `{ "$item": n }` stands for
 * an id while it is parsed, and is kept where it was. The parse's problems otherwise.
 */
export function parseWithRefs(schema: z.ZodType, input: unknown): { data: unknown } | { error: string } {
  const nonce = randomBytes(12).toString("hex");
  const placeholders = new Map<string, ItemRef>();
  const substituted = mapRefs(input, (ref) => {
    const placeholder = placeholderOf(nonce, ref as ItemRef);
    placeholders.set(placeholder, ref as ItemRef);
    return placeholder;
  });
  const given = schema.safeParse(substituted);
  if (!given.success) return { error: issues(given.error) };
  const kept = restoreRefs(given.data, placeholders);
  if (!everyString(kept, (s) => !s.includes(nonce))) return { error: "a reference stands only where an id goes" };
  return { data: kept };
}

/** A table of the workspace as it is now, with its fields in order; null for none (or the built-in Job one). */
type TableNow = { name: string; primitive: boolean; fields: (Shape & { id: string })[] } | null;

async function tableNow(db: Db, workspaceId: string, id: string): Promise<TableNow> {
  const [table] = await db
    .select({ name: tables.name, primitive: tables.primitive })
    .from(tables)
    .where(and(eq(tables.id, id), eq(tables.workspaceId, workspaceId)));
  if (!table) return null;
  const now = await db
    .select({ id: fields.id, name: fields.name, type: fields.type, choices: fields.choices })
    .from(fields)
    .where(eq(fields.tableId, id))
    .orderBy(asc(fields.position));
  return { name: table.name, primitive: table.primitive, fields: now };
}

/**
 * An item's input with the fields it names by their ids (`toFieldIds`), read against its table's fields as the items before
 * it leave them (`walk`). In a row of a table the proposal makes, whose fields have no id yet, each stands under the name it
 * has by then; elsewhere a field the items make stands as a reference to its item (`place`).
 */
async function itemFieldIds(
  db: Db,
  walk: FieldWalk,
  now: (tableId: string) => Promise<TableNow>,
  given: { item: ProposalItem; data: unknown },
  place: (ref: ItemRef) => string,
): Promise<ById> {
  const { item, data } = given;
  const table = await tableOf(db, item.tool, item.input);
  if (table === undefined) return { input: data };
  const found = typeof table === "string" ? await now(table) : null;
  // No such table, or the built-in Job one: the call itself says so.
  if (!found && !walk.makes(table)) return { input: data };
  const called = found ? `“${found.name}”` : NEW_TABLE;
  const opened = walk.openedBy(table);
  if (item.tool === "fields_reorder" && opened !== undefined)
    return { error: `Item ${opened + 1} may add a field to ${called} once it is made, and an order lists every field: propose the order once it is` };
  const fieldsThen = walk.fieldsOf(table, found?.fields);
  // A row's value goes under its field's id, where no reference can stand: in a table the proposal makes, under the name it has by then.
  const isRow = item.tool.startsWith("rows_");
  if (isRow && !found) {
    const named = toFieldIds(
      data,
      fieldsThen.map((f) => ({ id: f.name, name: f.name })),
      NEW_TABLE,
    );
    return "error" in named ? { error: `${named.error}. List its fields_create before the row` } : named;
  }
  const ids = fieldsThen.map((f) => ({ id: typeof f.ref === "string" ? f.ref : place(f.ref), name: f.name }));
  const byId = toFieldIds(data, ids, called);
  if ("error" in byId)
    return opened === undefined
      ? byId
      : { error: `${byId.error}. Item ${opened + 1} may add a field to it, named once it is made: propose what names it once it is` };
  const made = ids.filter((f, i) => typeof fieldsThen[i]!.ref !== "string");
  const values = Object.keys((byId.input as { values?: Record<string, unknown> }).values ?? {});
  const adds = isRow ? made.find((f) => values.includes(f.id)) : undefined;
  return adds
    ? {
        error: `“${adds.name}” is a field this proposal adds to ${called}: a row of a table that exists can't fill it, so propose the row once the field is made`,
      }
    : byId;
}

/**
 * The input of a row taken from such an item, its values by field id. A name stands only for the field the proposal
 * made under it (`named`): renamed since, it is left as it is, which the write refuses.
 */
export async function byFieldId(db: Db, input: { tableId: string; values?: Record<string, unknown> }, named: Map<string, string | undefined>) {
  const now = await db.select({ id: fields.id, name: fields.name }).from(fields).where(eq(fields.tableId, input.tableId));
  const idOf = (name: string) => now.find((f) => f.name === name && f.id === named.get(name))?.id ?? name;
  return { ...input, values: Object.fromEntries(Object.entries(input.values ?? {}).map(([name, value]) => [idOf(name), value])) };
}

/** Freeze an agent item's effective permissions when it is prepared, on the caller's proposal/setup span. */
export async function snapshotToolPermissions(db: Db, workspaceId: string, prior: ProposalItem[], item: ProposalItem): Promise<ProposalItem | string> {
  if (item.tool === "agents_set_tool_permission") {
    const fields = item.input as { toolId: string | ItemRef; action: unknown };
    if (typeof fields.action !== "string") return "An action permission must name a literal action";
    if (typeof fields.toolId === "string") {
      const [tool] = await db
        .select({ disabled: toolsTable.disabled })
        .from(toolsTable)
        .where(and(eq(toolsTable.id, fields.toolId), eq(toolsTable.workspaceId, workspaceId)));
      if (tool?.disabled.includes(fields.action)) return "This action is disabled workspace-wide";
    } else if (isRef(fields.toolId)) {
      const source = prior[fields.toolId.$item];
      if (
        source?.tool === "tools_add_from_catalog" &&
        defaultDisabled(catalogEntry((source.input as { catalogId: string }).catalogId) ?? {}).includes(fields.action)
      )
        return "This action is disabled workspace-wide";
    }
    return item;
  }
  if (item.tool !== "agents_create" && item.tool !== "agents_update") return item;
  type Ref = string | ItemRef;
  const input = item.input as { id?: Ref; toolIds: Ref[]; toolPermissions?: { toolId: Ref; unasked: string[] }[] };
  const ids = input.toolIds ?? [];
  const given = input.toolPermissions ?? [];
  if (given.some((p) => p.unasked.some((name) => typeof name !== "string"))) return "An unasked action must be a literal action name";
  const key = (id: Ref) => canonical(id);
  if (given.some((p) => !ids.some((id) => key(id) === key(p.toolId)))) return "Each tool permission must name a chosen tool";
  if (new Set(given.map((p) => key(p.toolId))).size !== given.length) return "List each tool's permissions once";
  const direct = ids.filter((id): id is string => typeof id === "string");
  const found = direct.length
    ? await db
        .select()
        .from(toolsTable)
        .where(and(inArray(toolsTable.id, direct), eq(toolsTable.workspaceId, workspaceId)))
    : [];
  const disabledFor = (id: Ref): string[] => {
    if (typeof id === "string") return found.find((t) => t.id === id)?.disabled ?? [];
    const source = prior[id.$item];
    return source?.tool === "tools_add_from_catalog" ? defaultDisabled(catalogEntry((source.input as { catalogId: string }).catalogId) ?? {}) : [];
  };
  if (given.some((p) => p.unasked.some((name) => disabledFor(p.toolId).includes(name)))) return "An action is disabled workspace-wide";
  // Under strict permissions, each list holds on approval only for the tool as it is now.
  const frozen = await strictTargets(db, workspaceId, "", found, FROZEN_REVISION);
  // Replay earlier permission writes as well as agent updates: an unrelated update must not
  // freeze an old Run grant over a preceding Off/Ask item in the same setup.
  const kept = new Map<string, { unasked: string[]; denied: string[] }>();
  if (item.tool === "agents_update") {
    // An agent an earlier item makes from a template or as a copy has what that holds, which this can't read yet: each tool listed
    // without its own permissions asks, never takes its defaults, which could run what the template or the original asks for.
    if (isRef(input.id) && COPIES.has(prior[input.id.$item]?.tool ?? "")) for (const id of ids) kept.set(key(id), { unasked: [], denied: [] });
    if (typeof input.id === "string") {
      // Only the grants that still hold: a frozen list is written as a fresh choice on approval.
      const saved = await savedPermissions(db, { workspaceId, agentId: input.id, toolRows: found });
      for (const tool of found) {
        const { chosen, unasked, denied, asks } = saved.get(tool.id)!;
        // One it gains starts with its defaults, where nobody decided yet.
        const starts = chosen ? [] : defaultUnasked(tool).filter((name) => ![...unasked, ...denied, ...asks].includes(name));
        // Under strict permissions, what it may do with a tool only its skills bring was reviewed with their files; the frozen list holds without them.
        kept.set(key(tool.id), { unasked: [...(chosen || !frozen ? unasked : []), ...starts], denied });
      }
    }
    for (const [index, previous] of prior.entries()) {
      const fields = previous.input as { id?: Ref; agentId?: Ref; toolIds?: Ref[]; toolId?: Ref; action?: string; permission?: string };
      const created = previous.tool === "agents_create" && isRef(input.id) && input.id.$item === index;
      if (created || (previous.tool === "agents_update" && canonical(fields.id) === canonical(input.id))) {
        // One an earlier item takes away comes back asking, as a save has it.
        for (const [id, state] of kept) if (fields.toolIds && !fields.toolIds.some((t) => key(t) === id)) kept.set(id, { ...state, unasked: [] });
        for (const p of previous.toolPermissions ?? []) kept.set(key(p.toolId), { unasked: p.unasked, denied: kept.get(key(p.toolId))?.denied ?? [] });
      } else if (previous.tool === "agents_set_tool_permission" && canonical(fields.agentId) === canonical(input.id) && fields.toolId && fields.action) {
        const state = kept.get(key(fields.toolId));
        if (!state) continue;
        const unasked = state.unasked.filter((name) => name !== fields.action);
        const denied = state.denied.filter((name) => name !== fields.action);
        if (fields.permission === "run") unasked.push(fields.action);
        if (fields.permission === "off") denied.push(fields.action);
        const listed = typeof fields.toolId === "string" ? found.find((t) => t.id === fields.toolId)?.actions : undefined;
        kept.set(key(fields.toolId), { unasked: listed ? unasked.filter((name) => listed.some((a) => a.name === name)) : unasked, denied });
      }
    }
  }
  const toolPermissions = ids.map((toolId) => {
    let defaults: string[] = [];
    let target = "unavailable";
    let strictTarget: string | null | undefined;
    if (typeof toolId === "string") {
      const tool = found.find((t) => t.id === toolId);
      if (tool) {
        defaults = defaultUnasked(tool);
        target = toolPermissionTarget(tool);
        strictTarget = frozen?.(tool);
      }
    } else {
      const source = prior[toolId.$item];
      if (source?.tool === "tools_add_from_catalog") {
        const entry = catalogEntry((source.input as { catalogId: string }).catalogId);
        defaults = [...(entry?.unasked ?? [])];
        if (entry?.kind === "http") target = toolPermissionTarget({ kind: "http", url: entry.url, transport: entry.transport });
      } else if (source?.tool === "tools_add" || source?.tool === "plugins_add_server") {
        const fields = source.input as { url?: string; transport?: string; runnerId?: string };
        // A plugin's stdio server becomes a runner tool on the runner picked, with no server name of the runner's.
        target =
          fields.runnerId !== undefined
            ? toolPermissionTarget({ kind: "runner", runnerId: fields.runnerId })
            : toolPermissionTarget({ kind: "http", url: fields.url, transport: fields.transport ?? "streamable-http" });
      }
    }
    return {
      toolId,
      unasked: (given.find((p) => key(p.toolId) === key(toolId))?.unasked ?? kept.get(key(toolId))?.unasked ?? defaults).filter(
        (name) => !disabledFor(toolId).includes(name),
      ),
      target,
      ...(strictTarget ? { strictTarget } : {}),
    };
  });
  if (toolPermissions.some((p) => p.unasked.some((action) => kept.get(key(p.toolId))?.denied.includes(action))))
    return "An action is disabled: change its permission explicitly before granting it";
  return { ...item, toolPermissions };
}

/**
 * Why a trigger an item makes or changes would be refused when made, by the rule its call checks (`configChecked`,
 * `needsPrimitive`), and what to propose instead: the trigger as the item leaves it, over the trigger as the items before it
 * leave it; its table
 * as the items before it leave it (the last that sets it says; one the proposal makes starts not primitive), else as it is
 * now. What isn't known passes: its call says so.
 */
async function unwatchable(db: Db, workspaceId: string, items: ProposalItem[], item: ProposalItem, now: (tableId: string) => Promise<TableNow>) {
  if (item.tool !== "triggers_create" && item.tool !== "triggers_update") return null;
  type Trigger = { id?: unknown; enabled?: boolean; config?: { kind: string; tableId?: unknown } };
  const input = item.input as Trigger;
  // A change reads the trigger as the items before it leave it: as it is now, or as its item makes it (on), then each change.
  let then: Trigger = {};
  if (item.tool === "triggers_update") {
    const made = isRef(input.id) ? items[input.id.$item] : undefined;
    // A Job's trigger that starts by itself is made off when its item doesn't say (`triggers.create`).
    const madeInput = made?.input as Trigger | undefined;
    then =
      made?.tool === "triggers_create"
        ? { ...madeInput, enabled: madeInput?.enabled ?? !startsByItself(madeInput?.config?.kind ?? "") }
        : ((await beforesOf(db, workspaceId, [item]))(item) ?? {});
    for (const earlier of items)
      if (earlier.tool === "triggers_update" && canonical((earlier.input as Trigger).id) === canonical(input.id))
        then = { ...then, ...(earlier.input as Trigger) };
  }
  const { enabled = then.enabled ?? true, config = then.config } = input;
  // A trigger made is checked on or off (`triggers.create`).
  if (!config || (item.tool !== "triggers_create" && !configChecked(config, enabled))) return null;
  const refused = await needsPrimitive(config, async (tableId) => {
    const set = items.findLast((i) => i.tool === "tables_set_primitive" && canonical((i.input as { id?: unknown }).id) === canonical(tableId));
    if (set) return (set.input as { primitive: boolean }).primitive;
    if (typeof tableId === "string") return (await now(tableId))?.primitive ?? true;
    return !isRef(tableId) || items[tableId.$item]?.tool !== "tables_create";
  });
  const first = { tool: "tables_set_primitive", input: { id: config.tableId, primitive: true } };
  return refused && `${english(refused)} List ${JSON.stringify(first)} before this item`;
}

/** Why an item could never be made, whoever approves it: Stem's place and its name. Another workspace's reads as unknown. */
async function guardedItem(db: Db, workspaceId: string, tool: string, input: unknown): Promise<Message | null> {
  // Parsed by the tool's own schema: these keys have these types.
  const { id, name } = input as { id: string; name: string };
  if ((tool === "workspace_create_team" || tool === "workspace_update_team") && name !== undefined && keptTeamName(name)) return say("workspace.teamNameKept");
  if (tool === "agents_update") return assistantGuard(db, workspaceId, id, { name });
  return tool === "agents_delete" ? assistantGuard(db, workspaceId, id, "delete") : null;
}

/**
 * Why what needs a permission (`PlatformTool.permission`, a page's `pagePermissions`) could never be made as this Job would ask it: its
 * Approval goes to someone (`addresseeOf`, as the Approval reads it) who doesn't hold `needs`, and it is a single call stored
 * for them (`proposeCall`). Names who does, for the agent to say; the write checks the approver again.
 */
async function unapprovable(db: Db, job: JobIdentity, needs: readonly Permission[]): Promise<string> {
  return `Only a person who manages the workspace can approve this, and an approval you ask for goes to someone who doesn't. Tell them who can: ${(await managerNames(db, job.runId, needs)).join(", ")}. One of them makes the change themselves, or asks an agent for it in a chat of their own.`;
}

/**
 * The people of the workspace a run is in who hold every one of `needs` now (every permission when left out: today's managers
 * and owner): whom to ask for what only they may approve. Their permissions read in one query, whatever their number.
 */
export async function managersOf(db: Db | Tx, runId: string, needs: readonly Permission[] = PERMISSIONS): Promise<{ userId: string; name: string }[]> {
  const place = (await placeOfRun(db, runId))!;
  const people = await workspacePeopleRows(
    db,
    place,
    and(isNull(user.archivedAt), or(eq(organizationMembers.role, "owner"), inArray(workspaceMembers.role, ["manager", "member"]))),
  );
  const held = await permissionsOfEach(
    db,
    place.workspaceId,
    people.map((p) => ({ userId: p.userId, role: p.organizationRole === "owner" ? ("owner" as const) : p.workspaceRole })),
  );
  return people.filter((p) => needs.every((n) => held.get(p.userId)!.includes(n))).map((p) => ({ userId: p.userId, name: p.name }));
}

/** Their names, for a refusal to say. */
export const managerNames = async (db: Db | Tx, runId: string, needs?: readonly Permission[]): Promise<string[]> =>
  (await managersOf(db, runId, needs)).map((p) => p.name);

const everyString = (value: unknown, ok: (s: string) => boolean): boolean =>
  typeof value === "string"
    ? ok(value)
    : Array.isArray(value)
      ? value.every((v) => everyString(v, ok))
      : value !== null && typeof value === "object"
        ? Object.entries(value).every(([k, v]) => ok(k) && everyString(v, ok))
        : true;

/** Whether a tool's call may be an item: a configuration write, a row write (what a steered Job proposes), or a memory write (`bundle: null`). */
export const proposable = (tool: PlatformTool): boolean =>
  (tool.bundle === "configure" || tool.bundle === "data" || tool.bundle === null) && (tool.grant === true || tool.write === true);

/** What a Job may list: the tools it may use, within its tables. */
type Reach = { tools: PlatformTool[]; scope: TableScope };

/** What a member's proposal left for a manager (`platform/manager-items.ts`): the step that holds it, and what it changed. */
export type ManagerStepMade = { stepId: string; title: string } & Pick<LeftOut, "drafted" | "dropped" | "notKept">;

/**
 * Stores the writes a Job's agent proposes, as a draft. Each must be a configuration write the
 * Job may use, with an input that tool accepts: it is kept as the tool parsed it, which is what
 * a later call is compared with. A reference to an earlier item is parsed as an id would be and
 * kept as the reference. Refused with the reason when it couldn't be shown whole.
 *
 * When its Approval goes to someone who doesn't manage the workspace, the agent's proposal leaves out what only a manager
 * may make, for a manager's step on the conversation's setup card (`leaveOut`): with nothing else, there is no proposal
 * (`proposalId` null), only the step. `{ to }`: Dispand's words, asked of `to` rather than the Job's addressee (a manager's step sent);
 * `over`: by item, the workflow its save was first proposed over, refused once changed.
 * `{ notes }`: the agent's words, with those of the drafted setup it is made from, checked with its draft; a manager's step
 * keeps them too, and gives them back with its `to`.
 */
export async function createProposal(
  app: PlatformApp,
  job: JobIdentity,
  { tools, scope }: Reach,
  input: unknown,
  as: "agent" | "server" | { to: string; over: ManagerStep["items"]; notes?: string[] } | { notes: string[] } = "agent",
): Promise<{ proposalId: string | null; managerStep?: ManagerStepMade } | { error: string }> {
  const { db } = app;
  const notes = (typeof as === "object" && as.notes) || [];
  const to = typeof as === "object" && "to" in as ? as.to : undefined;
  const words = as === "server" || to !== undefined ? "server" : "agent";
  const parsed = (words === "agent" ? ProposeInput : SERVER_PROPOSAL).safeParse(input);
  if (!parsed.success) return { error: `propose needs items, each a tool's name and its input: ${issues(parsed.error)}` };
  if (parsed.data.items.length === 0) return { error: "A proposal lists at least one write" };
  if (parsed.data.items.length > MAX_ITEMS) return { error: `A proposal lists at most ${MAX_ITEMS} writes: make several` };
  // So its card opens on everything the page may do: among other writes, that would sit in a closed group.
  if (parsed.data.items.length > 1 && parsed.data.items.some((i) => i.tool.endsWith("pages_build")))
    return { error: "A page is a proposal of its own: one pages_build item, and nothing else. Make what it needs, such as its tables, first" };
  // So its card shows the instructions agents will follow, and who: among other writes, they would sit in a closed group.
  if (parsed.data.items.length > 1 && parsed.data.items.some((i) => i.tool.endsWith("skills_write")))
    return { error: "A skill is a proposal of its own: one skills_write item, and nothing else" };
  // What a reference stands for while its item is parsed: no text an agent could write.
  const nonce = randomBytes(12).toString("hex");
  const [run] = await db.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, job.runId));
  // Whom its Approval goes to, and what they may do, read now: a proposal of the agent's own to someone who lacks a permission
  // leaves the items that need it out.
  const held = await permissionsOf(db, job.workspaceId, to ?? (await addresseeOf(db, job.runId)));
  const holds = (needs: readonly Permission[]) => needs.every((p) => held.includes(p));
  // Only a conversation has a setup card to hold the step: a Job with no chat is refused what its addressee may not approve, as before.
  const split = !holds(PERMISSIONS) && words === "agent" && (await isConversation(db, job.runId));
  let items: ProposalItem[] = [];
  let size = 0;
  // What each item's names stand for: the fields as the items before it leave them, read in the card's order.
  const walk = new FieldWalk();
  const tablesNow = new Map<string, Promise<TableNow>>();
  const now = (tableId: string) => tablesNow.get(tableId) ?? tablesNow.set(tableId, tableNow(db, job.workspaceId, tableId)).get(tableId)!;
  for (const [i, item] of parsed.data.items.entries()) {
    const at = `Item ${i + 1} (${item.tool})`;
    // A CLI session sees the Job server's tools as `mcp__job__<name>`: either name is that tool.
    const name = item.tool.startsWith(CLI_PREFIX) ? item.tool.slice(CLI_PREFIX.length) : item.tool;
    const tool = tools.find((t) => t.name === name && proposable(t));
    if (!tool) {
      const writes = tools.filter(proposable).map((t) => t.name);
      return { error: `Item ${i + 1}: ${item.tool} is not a write you can propose. What you can propose: ${writes.join(", ") || "nothing"}.` };
    }
    // What the workspace may spend leads, so a raise is never one line among many.
    if (tool.spending && items.some((earlier) => !tools.find((t) => t.name === earlier.tool)?.spending))
      return {
        error: `${at}: changes of what the workspace may spend (budgets, limits per Job, prices, the time zone, the checkpoint) come first in a proposal, before any other write: move it up`,
      };
    const needs = tool.permission;
    if (needs && !holds([needs]) && !split) return { error: `${at}: ${await unapprovable(db, job, [needs])}` };
    // A page that uses permissions goes to someone who holds them all, or isn't proposed: no setup card holds a page.
    const pageNeeds = name === "pages_build" ? pagePermissions(((item.input ?? {}) as { powers?: Powers }).powers ?? {}) : [];
    if (!holds(pageNeeds)) return { error: `${at}: ${await unapprovable(db, job, pageNeeds)}` };
    // Each reference names an earlier item that creates something.
    const placeholders = new Map<string, ItemRef>();
    const place = (ref: ItemRef) => {
      const placeholder = placeholderOf(nonce, ref);
      placeholders.set(placeholder, ref);
      return placeholder;
    };
    // Set in mapRefs' callback, which TypeScript can't follow: typed so it isn't narrowed to null.
    let wrong = null as string | null;
    const substituted = mapRefs(item.input, (ref) => {
      const { $item: n, $field: field, ...rest } = ref as { $item: unknown; $field?: unknown };
      const named = typeof n === "number" ? items[n] : undefined;
      if (Object.keys(rest).length || !Number.isInteger(n) || (field !== undefined && field !== "Name"))
        wrong ??= `a reference is { "$item": n } alone, n an earlier item's index (from 0), or { "$item": n, "$field": "Name" } for the Name field of the table it creates`;
      else if (!named) wrong ??= `{ "$item": ${String(n)} } must name an earlier item: this one is { "$item": ${i} }, the first is { "$item": 0 }`;
      else if (!tools.find((t) => t.name === named.tool)?.creates) wrong ??= `{ "$item": ${String(n)} } names ${named.tool}, which creates nothing to name`;
      // A new table's Name field is made with it (`FIELD_EFFECTS`), and named by its item.
      else if (field !== undefined && named.tool !== "tables_create")
        wrong ??= `{ "$item": ${String(n)}, "$field": "Name" } names ${named.tool}, which makes no table`;
      return place({ $item: n as number, ...(field === undefined ? {} : { $field: "Name" as const }) });
    });
    if (wrong) return { error: `${at}: ${wrong}` };
    const given = tool.input.safeParse(substituted);
    if (!given.success) return { error: `${at}: ${issues(given.error)}` };
    // Outside the Job's tables, or naming nothing: as for any call, and before a person is asked
    // about it. A table an earlier item creates is outside a Job limited to some tables.
    const touched = await tool.tables(db, job.workspaceId, given.data, jobReader(db, job));
    if (!(await reachOf(db, { type: "job", runId: job.runId, workspaceId: job.workspaceId }, scope, touched)).within) return { error: `${at}: Not found` };
    // The second would undo the first, and find the workflow changed since it was proposed (`definitionChecked`).
    const { id: workflowId } = given.data as { id?: unknown };
    const saved =
      tool.name === "workflows_save" && workflowId ? items.findIndex((e) => e.tool === tool.name && (e.input as { id?: unknown }).id === workflowId) : -1;
    if (saved >= 0)
      return { error: `${at}: item ${saved + 1} saves this workflow already, and a save holds the whole definition: put every change of it in one item` };
    // Refused now, with the reason, not after a person approved it.
    const refused = await guardedItem(db, job.workspaceId, tool.name, given.data);
    if (refused) return { error: `${at}: ${sentence(refused)}` };
    const byId = await itemFieldIds(db, walk, now, { item: { tool: tool.name, input: restoreRefs(given.data, placeholders) }, data: given.data }, place);
    // A reference the agent gave, read back in its own words.
    if ("error" in byId) {
      // Longest first: `<nonce>1` is the start of `<nonce>12` and of `<nonce>1_Name`.
      const placed = [...placeholders].sort(([a], [b]) => b.length - a.length);
      return {
        error: `${at}: ${placed.reduce((text, [placeholder, ref]) => text.replaceAll(placeholder, () => `{ "$item": ${ref.$item}${ref.$field ? `, "$field": "${ref.$field}"` : ""} }`), byId.error)}`,
      };
    }
    const kept = restoreRefs(byId.input, placeholders);
    // A reference stands only where its text was kept whole: an id, not inside another text, nor a field's name.
    if (!everyString(kept, (s) => !s.includes(nonce)) || (tool.name.startsWith("fields_") && isRef((kept as { name?: unknown }).name)))
      return { error: `${at}: a reference stands only where an id goes` };
    // A trigger whose table won't be primitive by then: refused now, not once a person approved it.
    const unwatched = await unwatchable(db, job.workspaceId, items, { tool: tool.name, input: kept }, now);
    if (unwatched) return { error: `${at}: ${unwatched}` };
    const prepared = await snapshotToolPermissions(db, run!.workspaceId, items, { tool: tool.name, input: kept });
    if (typeof prepared === "string") return { error: `${at}: ${prepared}` };
    const shown = tool.shown ? await tool.shown(app, job, kept) : undefined;
    if (typeof shown === "string") return { error: `${at}: ${shown}` };
    const over = typeof as === "object" && "over" in as ? as.over[i] : undefined;
    if (over?.current && canonical(over.current) !== canonical((shown as { current?: unknown } | undefined)?.current))
      return { error: `${at}: ${english("workflows.moved")}` };
    const id = (kept as { id?: unknown }).id;
    const changesTrigger = (tool.name === "triggers_update" || tool.name === "triggers_delete" || tool.name === "triggers_release") && typeof id === "string";
    // A manager's step keeps the hold its item was first proposed over.
    const overHold = over ? over.overHold : changesTrigger ? await personsHoldOf(jobReader(db, job), job.workspaceId, id) : undefined;
    items.push({ ...prepared, ...(shown === undefined ? {} : { shown }), ...(overHold ? { overHold } : {}) });
    // Stopped as soon as the cards pass the limit: a copy's card holds its rules whole, and several would be built before the check below.
    // Not for a proposal split into a member's card and a manager's step, each sized on its own once split (below).
    size += split ? 0 : Buffer.byteLength(JSON.stringify(items.at(-1)));
    if (size > MAX_BYTES) return { error: TOO_LARGE };
    walk.apply(prepared, i);
  }
  let groups = parsed.data.groups;
  const left = split
    ? await leaveOut(
        db,
        job.workspaceId,
        { items, groups, plugin: parsed.data.plugin },
        (name) => {
          const tool = tools.find((t) => t.name === name);
          const needs = tool?.permission;
          return !!needs && !holds([needs]);
        },
        tools.find((t) => t.name === "agents_draft")?.input,
      )
    : null;
  if (left) ({ items, groups } = left);
  const groupsRefused = groupRefusal(items, groups);
  if (groupsRefused) return { error: groupsRefused };
  const { outcome, difference } = parsed.data;
  // The step's items are kept too, and asked of a manager later: the same limits hold for them.
  if (!everyString([items, left?.step ?? [], parsed.data.plugin ?? "", outcome, difference, groups ?? []], storable))
    return { error: "The proposal holds a character Dispand can't store (NUL or a lone surrogate)" };
  if (Buffer.byteLength(JSON.stringify(items)) > MAX_BYTES || Buffer.byteLength(JSON.stringify(left?.step ?? [])) > MAX_BYTES) return { error: TOO_LARGE };
  const id = items.length ? newId("prop") : null;
  const step = left?.step.length ? { id: newId("sts"), title: managerStepTitle(left.step) } : null;
  await db.transaction(async (tx) => {
    if (id)
      await tx.insert(proposals).values({
        id,
        ownerId: job.ownerId,
        runId: job.runId,
        agentId: job.agentId,
        items,
        plugin: parsed.data.plugin ?? null,
        outcome: outcome ?? null,
        difference: difference ?? null,
        groups: groups ?? null,
        setupNotes: notes.length ? notes : null,
      });
    if (step) {
      await dropReplacedSteps(tx, job.runId, left!.step, items);
      await tx.insert(setupSteps).values({
        id: step.id,
        runId: job.runId,
        title: step.title,
        note: MANAGER_STEP_NOTE,
        instructions: [],
        required: true,
        manager: { items: left!.step, from: id, plugin: parsed.data.plugin ?? null, ...(notes.length ? { notes } : {}) },
      });
    }
  });
  return {
    proposalId: id,
    ...(step ? { managerStep: { stepId: step.id, title: step.title, drafted: left!.drafted, dropped: left!.dropped, notKept: left!.notKept } } : {}),
  };
}

/**
 * Deletes the manager's steps of `runId` that a new one holding `items`, left out of a proposal of `kept`, replaces: left by a
 * proposal its person declined, or with every item not made yet proposed again (`identities`). One a manager may still
 * approve, or whose items are being made (`sentState`), stays.
 */
async function dropReplacedSteps(tx: Tx, runId: string, items: ManagerStep["items"], kept: ProposalItem[]): Promise<void> {
  // A step being sent now is seen as sent (`sendManagerStep`).
  await lockRun(tx, runId);
  const from = alias(proposals, "step_from");
  const sent = alias(proposals, "step_sent");
  const steps = await tx
    .select({
      id: setupSteps.id,
      manager: setupSteps.manager,
      declined: sql<boolean>`${from.status} is not distinct from 'declined'`,
      from: from.items,
      sent: sent.items,
    })
    .from(setupSteps)
    .leftJoin(from, sql`${from.id} = ${setupSteps.manager} ->> 'from'`)
    .leftJoin(sent, sql`${sent.id} = ${setupSteps.manager} ->> 'proposalId'`)
    .where(
      and(
        eq(setupSteps.runId, runId),
        ne(setupSteps.state, "done"),
        isNotNull(setupSteps.manager),
        sql`${sent.status} is distinct from 'asked'`,
        sql`(${sent.status} is distinct from 'approved' or ${setupSteps.manager} ->> 'stopped' is not null)`,
      ),
    );
  const proposed = new Set(identities(items, identities(kept)));
  const replaced = steps.filter(({ manager, declined, from, sent }) => {
    // Once sent, the step holds its items in that proposal's order: what each made is read there.
    const held = manager!.items.map((item, i) => ({ ...item, createdId: sent?.[i]?.createdId }));
    const made = (i: number) => sent?.[i]?.usedAt && !sent[i].pending && !sent[i].failed;
    return declined || identities(held, identities(from ?? [])).every((identity, i) => made(i) || proposed.has(identity));
  });
  if (replaced.length)
    await tx.delete(setupSteps).where(
      inArray(
        setupSteps.id,
        replaced.map((s) => s.id),
      ),
    );
}

/** Under a manager's step's title: who does it, and how. */
const MANAGER_STEP_NOTE = "Only a person who manages the workspace can approve these: send them to one.";

/** A proposal Dispand stores for a Job (`proposeCall`): no words of the agent's, so its card opens with Dispand's intro. */
const SERVER_PROPOSAL = ProposeInput.partial({ outcome: true, difference: true });

/**
 * A steered Job's write as it called it (`callPlatformTool`), for its person to approve when the Job can't propose: one
 * item, the exact call, which `takeItem` lets run once and nothing else. A draft of the Job holding the same call is given
 * again rather than stored twice.
 */
export async function proposeCall(
  app: PlatformApp,
  job: JobIdentity,
  reach: Reach,
  tool: string,
  input: unknown,
): Promise<{ proposalId: string } | { error: string }> {
  const wanted = canonical(input);
  const drafts = await app.db
    .select({ id: proposals.id, items: proposals.items })
    .from(proposals)
    .where(and(eq(proposals.runId, job.runId), eq(proposals.agentId, job.agentId), eq(proposals.status, "draft"), isNull(proposals.outcome)));
  const same = drafts.find((d) => d.items.length === 1 && d.items[0]!.tool === tool && canonical(d.items[0]!.input) === wanted);
  if (same) return { proposalId: same.id };
  const made = await createProposal(app, job, reach, { items: [{ tool, input }] }, "server");
  // Dispand's own words never leave an item out: there is always a proposal.
  return "error" in made ? made : { proposalId: made.proposalId! };
}

/** The keys whose id names what an item configures: a reference there puts it with the item that creates it. */
const SUBJECT_KEYS = ["id", "tableId", "agentId"];

/**
 * Why the groups don't hold the items, or null: each item in exactly one group, and an item that
 * configures what an earlier one creates in that one's group.
 */
function groupRefusal(items: ProposalItem[], groups: { name: string; items: number[] }[] | undefined): string | null {
  if (!groups) return null;
  const groupOf = new Map<number, number>();
  for (const [g, group] of groups.entries())
    for (const index of group.items) {
      if (index >= items.length) return `Group "${group.name}" lists item index ${index}, but the last item's index is ${items.length - 1}`;
      if (groupOf.has(index)) return `Item index ${index} is in more than one group: put each item in exactly one`;
      groupOf.set(index, g);
    }
  const missing = items.findIndex((_, i) => !groupOf.has(i));
  if (missing >= 0) return `Item index ${missing} is in no group: put each item in exactly one`;
  for (const [i, item] of items.entries())
    for (const key of SUBJECT_KEYS) {
      const value = (item.input as Record<string, unknown> | null)?.[key];
      if (isRef(value) && groupOf.get(value.$item) !== groupOf.get(i))
        return `Item index ${i} configures what item index ${value.$item} creates: put it in that item's group`;
    }
  return null;
}

/** An item of a proposal, by its index. */
/** `shown`: what the person read of the item when they approved it (`PlatformTool.shown`). */
export type ItemAt = {
  proposalId: string;
  index: number;
  toolPermissions?: { toolId: string; unasked: string[]; target: string; strictTarget?: string }[];
  shown?: unknown;
  overHold?: string;
  /** The kinds its card named (`triggers/drops.ts`). */ dropKinds?: DropKinds;
  /** The private accounts it showed, of a trigger the item opens to them. */ accounts?: AccountShown[];
  /** For a row whose values are keyed by field names: the fields they stand for (`rowNames`). */ named?: Map<string, string | undefined>;
};

/** An item a call took (`takeItem`), with when: a later take of the same item, once this one was closed as cut short, has another. */
export type TakenItem = ItemAt & { usedAt: string };

/**
 * For a row of a table the proposal makes, keyed by the names its fields have by then (`walk`, as the items before it leave
 * them): the id each stands for, once its item made it. Null for any other item.
 */
function rowNames(walk: FieldWalk, items: ProposalItem[], item: ProposalItem): Map<string, string | undefined> | null {
  const { tableId } = item.input as { tableId?: unknown };
  if (item.tool !== "rows_create" || !isRef(tableId)) return null;
  return new Map(walk.fieldsOf(tableId).map((f) => [f.name, madeId(items, f.ref)]));
}

/** The refused item that makes or changes a field item `i` names: `i` is then never made, as the card read it. */
function refusedField(walk: FieldWalk, items: ProposalItem[], i: number): number | undefined {
  return walk
    .namedBy(items[i]!)
    .flatMap((ref) => walk.madeBy(ref))
    .find((j) => items[j]?.failed);
}

/**
 * Why item `i` can't be taken yet, or ever, though it matches: an earlier item isn't made (the card's order is the order
 * they are made in), or an earlier item that makes or changes a field it names was refused.
 */
function notTakeable(walk: FieldWalk, items: ProposalItem[], i: number): string | null {
  const waiting = items.findIndex((item, j) => j < i && (item.usedAt === undefined || item.pending));
  if (waiting >= 0) {
    const before = items[waiting]!;
    // One that names what a refused item made, or would have, is never made: nor is what comes after it.
    const never = refusedField(walk, items, waiting) !== undefined || resolveRefs(items, before.input) === null;
    const why = before.pending
      ? "is still being made: make the items in the order listed, or call proposal_apply"
      : never
        ? "can't be made, as it names what a refused item makes or changes: propose again what is left"
        : "isn't made yet: make the items in the order listed, or call proposal_apply";
    return `Item ${i + 1} of this approved proposal comes after item ${waiting + 1} (${before.tool}), which ${why}`;
  }
  const refused = refusedField(walk, items, i);
  return refused === undefined
    ? null
    : `Item ${i + 1} names a field that item ${refused + 1} (${items[refused]!.tool}) makes or changes, and that item was refused: propose it again with the field as it is now`;
}

/**
 * Uses up one approved write of the Job: an item of one of its approved proposals (or the one `at` names), for that tool,
 * with the same input (key order aside, references and the names of fields the proposal made read as what their items
 * created), not used yet, and taken in the order the card shows the items (`notTakeable`): one that matches but can't be
 * taken gives why. One row lock per proposal, so of two calls that match the same item one takes it. Used, the item stays
 * used whatever its call does next.
 */
export async function takeItem(db: Db, job: JobIdentity, tool: string, input: unknown, at?: ItemAt): Promise<TakenItem | { error: string } | null> {
  const wanted = canonical(input);
  return db.transaction(async (tx) => {
    const approved = await tx
      .select({ id: proposals.id, items: proposals.items })
      .from(proposals)
      .where(
        and(
          eq(proposals.runId, job.runId),
          eq(proposals.agentId, job.agentId),
          eq(proposals.status, "approved"),
          ...(at ? [eq(proposals.id, at.proposalId)] : []),
        ),
      )
      .orderBy(asc(proposals.createdAt), asc(proposals.id))
      .for("update");
    let refused: string | null = null;
    for (const proposal of approved) {
      const walk = new FieldWalk();
      for (const [index, item] of proposal.items.entries()) {
        const named = rowNames(walk, proposal.items, item);
        const same = () => {
          const given = resolveRefs(proposal.items, item.input);
          if (canonical(given) === wanted) return true;
          // Called with the ids of the fields it names: a call's names are read as ids before it gets here.
          const { values } = (given ?? {}) as { values?: Record<string, unknown> };
          if (!named || !values) return false;
          const byId = Object.fromEntries(Object.entries(values).map(([name, value]) => [named.get(name) ?? name, value]));
          return canonical({ ...(given as object), values: byId }) === wanted;
        };
        const matches =
          (at === undefined || index === at.index) &&
          item.usedAt === undefined &&
          item.tool === tool &&
          // Old unconsumed agent grants did not record what runs unasked: propose those again.
          (!(tool === "agents_create" || tool === "agents_update") ||
            !(item.input as { toolIds?: unknown[] })?.toolIds?.length ||
            item.toolPermissions !== undefined) &&
          same();
        const why = matches ? notTakeable(walk, proposal.items, index) : null;
        if (matches && !why) {
          // Pending until its call ends (`recordOutcome`): an apply doesn't go past it meanwhile.
          const usedAt = new Date().toISOString();
          const items = proposal.items.map((it, i) => (i === index ? { ...it, usedAt, pending: true as const } : it));
          await tx.update(proposals).set({ items }).where(eq(proposals.id, proposal.id));
          const { toolPermissions: permissions, shown, overHold, dropKinds, accounts } = item;
          return {
            proposalId: proposal.id,
            index,
            usedAt,
            ...(permissions ? { toolPermissions: resolveRefs(proposal.items, permissions) as ItemAt["toolPermissions"] } : {}),
            ...(shown !== undefined ? { shown } : {}),
            ...(overHold ? { overHold } : {}),
            ...(dropKinds ? { dropKinds } : {}),
            ...(accounts ? { accounts } : {}),
            ...(named ? { named } : {}),
          };
        }
        refused ??= why;
        walk.apply(item, index);
      }
    }
    return refused === null ? null : { error: refused };
  });
}

/** The person who approved the proposal: its approval's answerer, when a person answered it. */
export async function approverOf(db: Db, proposalId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ by: questions.answeredBy })
    .from(proposals)
    .innerJoin(questions, eq(questions.id, proposals.questionId))
    .where(eq(proposals.id, proposalId));
  return row?.by?.type === "user" ? row.by.userId : undefined;
}

/** Whether `item` is still the one `at` took, being made: not closed as cut short meanwhile (`closeCut`), nor taken again since. */
const stillMaking = (item: ProposalItem | undefined, at: TakenItem) => item?.pending === true && item.usedAt === at.usedAt;

/**
 * Records how a used item's call ended: made (with what it created, for the items that name it), or failed (with why, when
 * its person is told). Once the item was closed as cut short (`closeCut`): nothing, except for one closed as `interrupted`
 * and neither settled nor taken again since, whose call (one `checkStillMaking` can't refuse) came back after all: it is
 * recorded as made, or failed.
 */
export async function recordOutcome(
  db: Db,
  at: TakenItem,
  outcome: { createdId?: string; nameFieldId?: string } | { failed: true; reason?: Message },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, at.proposalId)).for("update");
    const taken = row?.items[at.index];
    if (!row || !(stillMaking(taken, at) || (taken?.interrupted && taken.usedAt === at.usedAt))) return;
    const items = row.items.map((item, i) => {
      if (i !== at.index) return item;
      const ended = { ...item, ...outcome };
      delete ended.pending;
      delete ended.interrupted;
      if (!("failed" in outcome)) delete ended.failed;
      return ended;
    });
    await tx.update(proposals).set({ items }).where(eq(proposals.id, at.proposalId));
  });
}

/** The writes whose Audit row, naming the item, commits with the change (`InitialContext.auditCall`): without it, nothing was made. */
const ROW_WITH_CHANGE = /^(tables|fields|rows)_|^agents_(create_from_template|duplicate)$/;

/**
 * Longer than any item's call takes: the longest wait one can meet is a tool server's call (`CALL_TIMEOUT_MS`, 5 minutes),
 * three times over. An item still being made past it was cut short: its process ended, or its call never came back.
 */
export const MAKING_MS = 15 * 60_000;

const traces = tracer("platform");

const beingMade = sql`${proposals.items} @> '[{"pending": true}]'::jsonb`;

/**
 * Closes the items of a proposal still being made past `MAKING_MS` at `now`: made, or free to be made again, as its Audit
 * row says; for a tool whose row doesn't commit with its change, `interrupted`, as it may have been made. Safe whatever
 * process runs it: a call still under way that late finds its item closed and fails (`checkStillMaking`), so what is
 * recorded here stands.
 */
async function closeCut(db: Db, id: string, runId: string, now: Date): Promise<void> {
  const before = now.getTime() - MAKING_MS;
  const closed = await db.transaction(async (tx) => {
    const [row] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, id)).for("update");
    if (!row?.items.some((item) => item.pending && Date.parse(item.usedAt!) < before)) return false;
    const items: ProposalItem[] = [];
    for (const [index, item] of row.items.entries())
      items.push(item.pending && Date.parse(item.usedAt!) < before ? await closedItem(tx, { proposalId: id, runId, index }, item) : item);
    await tx.update(proposals).set({ items }).where(eq(proposals.id, id));
    return true;
  });
  if (closed) await recordInPlugin(db, runId, id).catch((e: unknown) => logError("generated plugin not recorded", e, { ref: id }));
}

/**
 * The hourly sweep (`startBackground`), under SYSTEM, before the Audit sweep removes the rows it reads: every proposal's
 * items cut short (`closeCut`), workspace by workspace. Traced with how many proposals it looked at.
 */
export async function closeInterruptedItems(db: Db, now = new Date()): Promise<void> {
  await inSpan(traces, "platform.proposals_close_cut", {}, errorKind, async (span) => {
    let looked = 0;
    let failed = 0;
    await eachScope(db, workspaceScopes, async () => {
      // A held workspace's wait for its release.
      const cut = await db
        .select({ id: proposals.id, runId: proposals.runId })
        .from(proposals)
        .innerJoin(runs, eq(runs.id, proposals.runId))
        .where(and(beingMade, notHeld(runs.workspaceId)));
      looked += cut.length;
      for (const { id, runId } of cut) {
        // One that fails is logged: the others are closed all the same.
        await closeCut(db, id, runId, now).catch((e: unknown) => {
          failed++;
          logError("interrupted items not closed", e, { ref: id });
        });
      }
    });
    span.setAttribute("dispand.proposals.pending", looked);
    // The Audit sweep, which waits for this one, then keeps the rows a later closing reads.
    if (failed) throw new Error(`${failed} proposals' items cut short not closed`);
  });
}

/** The Job's items cut short (`closeCut`), before it takes or applies one: it needn't wait for the sweep. */
export async function closeJobCutItems(db: Db, runId: string, now = new Date()): Promise<void> {
  const cut = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.runId, runId), beingMade));
  for (const { id } of cut) await closeCut(db, id, runId, now);
}

/**
 * In the transaction of a write made as item `at`, before it commits: refused once the item was closed as cut short
 * (`closeCut`), so a call that late makes nothing. The row stays shared until that transaction ends, so a close waits for
 * it and then reads its Audit row.
 */
export async function checkStillMaking(tx: Tx, at: TakenItem): Promise<void> {
  const [row] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, at.proposalId)).for("share");
  if (!stillMaking(row?.items[at.index], at)) throw new ORPCError("CONFLICT", message("agent.itemCutShort"));
}

async function closedItem(tx: Tx, at: { proposalId: string; runId: string; index: number }, taken: ProposalItem): Promise<ProposalItem> {
  const item = { ...taken, pending: undefined };
  if (!ROW_WITH_CHANGE.test(item.tool)) return { ...item, failed: true, interrupted: true };
  const [made] = await tx
    .select({ id: audit.resourceId })
    .from(audit)
    .where(
      and(
        eq(audit.jobId, at.runId),
        eq(audit.action, "platform.call"),
        eq(audit.result, "ok"),
        sql`${audit.details} @> ${JSON.stringify({ proposalId: at.proposalId, item: at.index })}::jsonb`,
      ),
    );
  if (!made) return { ...item, usedAt: undefined };
  if (!createsOf(item.tool) || !made.id) return item;
  const [name] =
    item.tool === "tables_create"
      ? await tx.select({ id: fields.id }).from(fields).where(eq(fields.tableId, made.id)).orderBy(asc(fields.position)).limit(1)
      : [];
  return { ...item, createdId: made.id, ...(name ? { nameFieldId: name.id } : {}) };
}

/** What the Job's agent found of an item a restart cut (`setup_steps`): `made`, as the element `id` when the item creates one, or not. */
export type Settled = { proposalId: string; item: number; made: boolean; id?: string };

/**
 * Settles an `interrupted` item of the Job's as its agent found it: made, for the items that name it, or free to be made
 * again under the same approval. Null, or why not. The agent's word, but for the element: the items after it act on that
 * one, so it must be what this item could have made (`couldHaveMade`), never another the approval didn't mean.
 */
export async function settleInterrupted(db: Db, job: JobIdentity, { proposalId, item: index, made, id }: Settled): Promise<string | null> {
  const refused = await db.transaction(async (tx) => {
    // The run first, as every path that takes both locks them.
    await lockRun(tx, job.runId);
    const [row] = await tx
      .select({ items: proposals.items, createdAt: proposals.createdAt })
      .from(proposals)
      .where(and(eq(proposals.id, proposalId), eq(proposals.runId, job.runId), eq(proposals.agentId, job.agentId)))
      .for("update");
    const item = row?.items[index];
    if (!item?.interrupted) return "Only an item a restart cut can be settled: setup_readiness gives its proposalId and item (interrupted)";
    const creates = createsOf(item.tool) ?? (item.tool === "pages_build" ? "page" : undefined);
    if (made && creates && !id) return `Give the id of the ${creates} it made`;
    if (id && !(made && creates)) return "Give an id only for an item that was made and creates something";
    if (id && !(await couldHaveMade(tx, job, { kind: creates!, input: item.input, proposedAt: row!.createdAt }, id)))
      return `This item didn't make that ${creates}: give the one it made, or settle it as not made`;
    const { failed: _failed, interrupted: _interrupted, usedAt, ...rest } = item;
    const settled: ProposalItem = { ...rest, ...(made ? { usedAt } : {}), ...(id ? { createdId: id } : {}) };
    await tx
      .update(proposals)
      .set({ items: row!.items.map((it, i) => (i === index ? settled : it)) })
      .where(eq(proposals.id, proposalId));
    // A manager's step it stopped goes on with the approval it has.
    await tx
      .update(setupSteps)
      .set({ manager: sql`${setupSteps.manager} - 'stopped'` })
      .where(and(eq(setupSteps.runId, job.runId), ne(setupSteps.state, "done"), sql`${setupSteps.manager} ->> 'proposalId' = ${proposalId}`));
    return null;
  });
  if (refused) return refused;
  await recordInPlugin(db, job.runId, proposalId).catch((e: unknown) => logError("generated plugin not recorded", e, { ref: proposalId }));
  return null;
}

/**
 * Whether `id` can be what `item` made: an element of its kind in the Job's workspace, that no item of any proposal
 * there made, and that this Job created by its Audit row (a tool, a trigger), or that came after the proposal, of the
 * Job's owner under the item's name (an agent) or first made by this agent with the item's code (a page), as neither
 * leaves such a row. A change of a page makes a version of the page it names, which the item that built it made.
 */
async function couldHaveMade(tx: Tx, job: JobIdentity, item: { kind: string; input: unknown; proposedAt: Date }, id: string): Promise<boolean> {
  const { kind, proposedAt } = item;
  const { artifactId, changes } = (kind === "page" ? item.input : {}) as Partial<z.infer<typeof BuildInput>>;
  if (changes && changes.pageId !== id) return false;
  // Two Jobs may find the same element at once: the second reads what the first took.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:settle:${id}`}))`);
  // A page's change records the page too, which it didn't make.
  const madeIt = sql`exists (select 1 from jsonb_array_elements(${proposals.items}) i where i ->> 'createdId' = ${id} and i -> 'input' -> 'changes' is null)`;
  const [taken] = await tx
    .select({ id: proposals.id })
    .from(proposals)
    .innerJoin(runs, eq(runs.id, proposals.runId))
    .where(and(eq(runs.workspaceId, job.workspaceId), madeIt))
    .limit(1);
  if (taken && !changes) return false;
  if (kind === "agent") {
    const { name } = item.input as { name: string };
    const at = and(
      eq(agents.id, id),
      eq(agents.workspaceId, job.workspaceId),
      eq(agents.ownerId, job.ownerId),
      eq(agents.name, name),
      gt(agents.createdAt, proposedAt),
    );
    return (await tx.select({ id: agents.id }).from(agents).where(at)).length > 0;
  }
  if (kind === "page") {
    const by = and(eq(pages.id, id), eq(pages.workspaceId, job.workspaceId), eq(pageVersions.agentId, job.agentId), gt(pageVersions.createdAt, proposedAt));
    const found = tx
      .select({ id: pages.id })
      .from(pages)
      .innerJoin(pageVersions, eq(pageVersions.pageId, pages.id))
      .innerJoin(artifacts, and(eq(artifacts.id, artifactId!), eq(artifacts.code, pageVersions.code)));
    // A page is made at version 1: a later one is a change's.
    return (await found.where(and(by, changes ? undefined : eq(pageVersions.version, 1))).limit(1)).length > 0;
  }
  const created = and(
    eq(audit.jobId, job.runId),
    eq(audit.workspaceId, job.workspaceId),
    eq(audit.action, kind === "tool" ? "tool.created" : "trigger.created"),
    eq(audit.resourceId, id),
    gt(audit.at, proposedAt),
  );
  if (!(await tx.select({ id: audit.id }).from(audit).where(created).limit(1)).length) return false;
  const table = kind === "tool" ? toolsTable : triggers;
  return (await tx.select({ id: table.id }).from(table).where(eq(table.id, id))).length > 0;
}

/** A proposal of the Job's, for `proposal_apply`: its items when approved, or why not. */
export async function approvedItems(db: Db, job: JobIdentity, proposalId: string): Promise<ProposalItem[] | string> {
  const [row] = await db
    .select({ status: proposals.status, items: proposals.items })
    .from(proposals)
    .where(and(eq(proposals.id, proposalId), eq(proposals.runId, job.runId), eq(proposals.agentId, job.agentId)));
  if (!row) return "No proposal of this Job has this id";
  if (row.status === "draft") return "This proposal wasn't asked for yet: call request_approval with its id";
  if (row.status === "asked") return "This proposal waits for the owner's answer";
  if (row.status === "declined") return "The owner declined this proposal: propose again with what they asked for";
  return row.items;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The name a generated plugin goes by. */
export const generatedName = (business: string): string => `Generated: ${business}`;

/**
 * The workspace's generated plugin of `business`, made on first use and locked against another
 * writer of its lists until the transaction ends. Null when it was removed meanwhile.
 */
export async function generatedPlugin(tx: Tx, row: { ownerId: string | null; workspaceId: string }, business: string) {
  const name = generatedName(business);
  // One per name in the workspace (`plugins_workspace_generated_idx`): of two applies at once, one inserts it.
  await tx
    .insert(plugins)
    .values({
      id: newId("plugin"),
      ownerId: row.ownerId,
      workspaceId: row.workspaceId,
      name,
      description: `What approved proposals created for ${business}`,
      source: "generated",
      components: { skills: [], mcpServers: [], agents: [] },
    })
    .onConflictDoNothing();
  const [plugin] = await tx
    .select({ id: plugins.id, created: plugins.created, definitions: plugins.definitions })
    .from(plugins)
    .where(and(eq(plugins.workspaceId, row.workspaceId), eq(plugins.source, "generated"), eq(plugins.name, name)))
    .for("no key update");
  return plugin ?? null;
}

/**
 * Records in the generated plugin a proposal names what its items created (through
 * `proposal_apply` or a direct call), creating the plugin on first use. Ids are only added: the
 * plugin lists, it never owns, so nothing references it. An agent made under the name of one of
 * its drafts (`agents_draft`) sets that draft up. Null when the proposal names no plugin or
 * nothing was created yet.
 */
export async function recordInPlugin(db: Db, runId: string, proposalId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ items: proposals.items, plugin: proposals.plugin, ownerId: proposals.ownerId, workspaceId: runs.workspaceId })
      .from(proposals)
      .innerJoin(runs, eq(runs.id, proposals.runId))
      .where(and(eq(proposals.id, proposalId), eq(proposals.runId, runId)));
    if (!row?.plugin) return null;
    const made = row.items.flatMap((item) => {
      const kind = createsOf(item.tool);
      return kind && item.createdId ? [[kind, item.createdId, item] as const] : [];
    });
    if (made.length === 0) return null;
    const plugin = await generatedPlugin(tx, row, row.plugin);
    // Removed by the owner since the insert: the next item made creates it again.
    if (!plugin) return null;
    for (const [kind, id, item] of made) {
      const name = kind === "agent" ? (item.input as { name?: unknown }).name : undefined;
      const draft = typeof name === "string" ? plugin.definitions.agents.find((d) => d.name.toLowerCase() === name.toLowerCase()) : undefined;
      // A draft that must run code is set up only by an agent on a CLI: a cloud model has no shell.
      const fits =
        draft?.harness !== "cli" ||
        (await tx.select({ type: harnesses.type }).from(agents).innerJoin(harnesses, eq(harnesses.id, agents.harnessId)).where(eq(agents.id, id)))[0]?.type ===
          "cli";
      await recordCreated(tx, plugin.id, kind, id, draft && fits ? `agent:${draft.name}` : undefined);
    }
    return plugin.id;
  });
}

/**
 * A `request_approval` that names a proposal: the draft of that run becomes the one this
 * question asks for. One conditional update, so a proposal has one question, whatever asks
 * for it twice. Null when the id names no draft of the run: the request is then words only.
 */
export async function attachProposal(db: Db | Tx, runId: string, questionId: string, input: unknown): Promise<string | null> {
  const id = (input as { proposal?: unknown } | null)?.proposal;
  if (typeof id !== "string") return null;
  const [row] = await db
    .update(proposals)
    .set({ status: "asked", questionId })
    .where(and(eq(proposals.id, id), eq(proposals.runId, runId), eq(proposals.status, "draft")))
    .returning({ id: proposals.id });
  return row?.id ?? null;
}

export async function withdrawProposal(db: Tx, questionId: string): Promise<void> {
  await db
    .update(proposals)
    .set({ status: "draft", questionId: null })
    .where(and(eq(proposals.questionId, questionId), eq(proposals.status, "asked")));
}

/** The owner's answer to the question a proposal was asked with: approved or declined, once. */
export async function settleProposal(db: Db | Tx, questionId: string, approved: boolean): Promise<void> {
  await db
    .update(proposals)
    .set({ status: approved ? "approved" : "declined", settledAt: new Date() })
    .where(and(eq(proposals.questionId, questionId), eq(proposals.status, "asked")));
}

/** What a harness is, for a proposal: its kind, where it runs and its permission mode, as whole sentences by what is known. */
export const harnessDetail = (kind: string, runner: string | null, mode: string | null): Text =>
  runner
    ? say(mode ? "harness.detail.both" : "harness.detail.onRunner", { kind, runner, mode: mode ?? "" })
    : mode
      ? say("harness.detail.mode", { kind, mode })
      : { text: kind };

export type ProposalName = {
  kind: "agent" | "harness" | "tool" | "skill" | "table" | "field" | "row" | "trigger" | "workflow" | "catalog" | "plugin" | "page" | "person" | "team";
  /** A row's is its first field, as text: empty when that is. */ name: string;
  detail?: Text;
  /** A row's table, where the person opens it: two rows may be called the same. */ tableId?: string;
};

/**
 * For each tool that can be proposed: the keys of its input that hold ids, and of what. Only
 * these are read as names; any other value is shown as data.
 */
const REFS: Record<string, Record<string, ProposalName["kind"]>> = {
  agents_create: { harnessId: "harness", toolIds: "tool", skillPackageIds: "skill", dataTables: "table" },
  agents_update: { id: "agent", harnessId: "harness", toolIds: "tool", skillPackageIds: "skill", dataTables: "table" },
  agents_delete: { id: "agent" },
  agents_create_from_template: { pluginId: "plugin", harnessId: "harness" },
  agents_duplicate: { id: "agent" },
  agents_unlink: { id: "agent" },
  agents_set_tool_permission: { agentId: "agent", toolId: "tool" },
  harnesses_set_limit: { id: "harness" },
  workspace_create_team: { people: "person" },
  workspace_update_team: { id: "team", add: "person", remove: "person" },
  workspace_delete_team: { id: "team" },
  tables_rename: { id: "table" },
  tables_set_primitive: { id: "table" },
  tables_delete: { id: "table" },
  fields_create: { tableId: "table", referencesTableId: "table" },
  fields_update: { id: "field" },
  fields_reorder: { tableId: "table", fieldIds: "field" },
  fields_delete: { id: "field" },
  fields_retype: { id: "field" },
  triggers_create: { agentId: "agent" },
  triggers_update: { id: "trigger" },
  triggers_hold: { id: "trigger" },
  triggers_release: { id: "trigger" },
  triggers_delete: { id: "trigger" },
  tools_delete: { id: "tool" },
  tools_add_from_catalog: { catalogId: "catalog" },
  plugins_add_server: { pluginId: "plugin" },
  memory_add: { tableId: "table" },
  memory_update: { tableId: "table" },
  memory_remove: { tableId: "table" },
  rows_create: { tableId: "table" },
  rows_update: { id: "row" },
  rows_delete: { ids: "row" },
  rows_import_file: { tableId: "table" },
  workflows_save: { id: "workflow" },
};

/** The fields of an agent an update shows before and after. */
const BEFORE_KEYS = [
  "name",
  "description",
  "harnessId",
  "systemPrompt",
  "model",
  "bundles",
  "dataTables",
  "selfLearning",
  "consultMode",
  "escalateMode",
  "preferAgents",
] as const;

/** The fields of a trigger an update shows before and after. */
const TRIGGER_BEFORE_KEYS = ["name", "instructions", "config", "enabled", "access", "rateCap", "concurrency", "doneWhen"] as const;

/** How many waiting items an item that turns off, changes or deletes a trigger on hold would drop now. */
async function dropsOf(reader: TriggerReader, workspaceId: string, { tool, input }: ProposalItem): Promise<number> {
  const { id, ...change } = (input ?? {}) as { id?: unknown; enabled?: boolean; config?: TriggerConfig };
  if ((tool !== "triggers_update" && tool !== "triggers_delete") || typeof id !== "string") return 0;
  return wouldDrop(reader, workspaceId, id, tool === "triggers_delete" ? null : change);
}

/** What each creating tool creates (its output's `id`): what `{ "$item": n }` may name, and how a reference reads: "the new table “Tasks” (item 3)". */
export const CREATES: Record<string, (typeof CREATED_KINDS)[number]> = {
  tables_create: "table",
  fields_create: "field",
  agents_create: "agent",
  agents_create_from_template: "agent",
  agents_duplicate: "agent",
  triggers_create: "trigger",
  tools_add: "tool",
  tools_add_from_catalog: "tool",
  plugins_add_server: "tool",
};
const createsOf = (tool: string): (typeof CREATED_KINDS)[number] | undefined => CREATES[tool];
/** The tools that make an agent with what something else holds: a template, or the original. */
const COPIES = new Set(["agents_create_from_template", "agents_duplicate"]);
/** What such an item's agent is given, as the server read it when it was proposed: none read, nothing. */
const grantsOf = (item: ProposalItem): Input => (item.shown as { grants?: Input } | undefined)?.grants ?? {};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : [];

/** Whether a manager's step of a conversation holds this proposal (`platform/manager-steps.ts`). */
const heldByStep = async (db: Db, proposalId: string) =>
  (
    await db
      .select({ id: setupSteps.id })
      .from(setupSteps)
      .where(sql`${setupSteps.manager} ->> 'proposalId' = ${proposalId}`)
      .limit(1)
  ).length > 0;

/**
 * A proposal as whoever decides on it reads it: every item whole, with the keys of its input that are
 * ids (`refs`), and a name for each of those ids as they are now. An id with no name here names
 * nothing the reader may open: the Inbox says so. Null for a person who is neither the addressee its
 * Approval has now, read with it (a question moved on, `QuestionFlow.readdress`, takes the right with
 * it), nor a reader of the run that made it (`readableRun`): only the addressee decides. A Job reads
 * those it made itself alone, to revise and apply them: what its person is sent is that person's, not
 * a Job's in their name.
 */
/**
 * A fix Stem drafted from a plugin's newer version, as its card says it: the plugin and the version whose author's notes
 * it read, when that version was installed, and per edit whether the change is in the plugin's files or only its notes.
 */
async function notesCard(db: Db, notes: NotesDraft, items: ProposalItem[]) {
  // Dynamically: the plugins' module creates proposals with this one.
  const { notesChanges } = await import("../plugins/release-notes-job.ts");
  const [plugin] = await db
    .select({ name: plugins.name, sha: plugins.sha, updatedAt: plugins.updatedAt, version: pluginReadings.version })
    .from(plugins)
    .innerJoin(pluginReadings, eq(pluginReadings.id, notes.readingId))
    .where(eq(plugins.id, notes.pluginId));
  return {
    plugin: plugin?.name ?? null,
    version: plugin?.version ?? null,
    installedAt: plugin?.sha === notes.sha ? plugin.updatedAt : null,
    ...(await notesChanges(db, notes, items)),
  };
}

export async function proposalView(db: Db, reader: string | Pick<JobIdentity, "runId" | "ownerId">, proposalId: string) {
  const readerId = typeof reader === "string" ? reader : reader.ownerId;
  const reads =
    typeof reader === "string" ? or(eq(questions.addresseeId, readerId), readableRun({ db, ownerId: readerId })) : eq(proposals.runId, reader.runId);
  const [found] = await db
    .select({ row: proposals, workspaceId: runs.workspaceId, ownerId: runs.ownerId })
    .from(proposals)
    .innerJoin(runs, eq(runs.id, proposals.runId))
    .leftJoin(questions, eq(questions.id, proposals.questionId))
    .where(and(eq(proposals.id, proposalId), reads));
  if (!found) return null;
  const { row, workspaceId, ownerId } = found;
  // A file its tools returned is the Job's owner's alone to open until a table has it (`openAttachment`).
  const person = typeof reader !== "string" ? null : { userId: readerId, ...(ownerId === readerId ? { runId: row.runId } : {}) };
  // The addresses a page would invite are managers' to read (`withoutAddresses`): the Job and any other reader see their roles.
  const shownItems =
    typeof reader === "string" && (await can(db, workspaceId, readerId, "people"))
      ? row.items
      : row.items.map((item) =>
          item.tool === "pages_build" && (item.input as { powers?: Powers } | null)?.powers
            ? { ...item, input: { ...(item.input as object), powers: withoutAddresses((item.input as { powers: Powers }).powers) } }
            : item,
        );
  const view = await itemsView(
    db,
    workspaceId,
    shownItems,
    person ?? { type: "job", runId: row.runId, workspaceId },
    typeof reader === "string" ? { db, ownerId: reader } : { db, ownerId: readerId, job: reader },
  );
  // The pages it makes, for the person deciding alone: the very code they approve, not the agent's word for it.
  const pageOf = (item: { tool: string; input: unknown }) =>
    item.tool === "pages_build" ? strings((item.input as { artifactId?: unknown } | null)?.artifactId) : [];
  const shownPages = typeof reader === "string" && row.status === "asked" ? row.items.flatMap(pageOf) : [];
  const codes = new Map(
    (shownPages.length
      ? await db
          .select({ id: artifacts.id, code: artifacts.code })
          .from(artifacts)
          .where(and(inArray(artifacts.id, shownPages), eq(artifacts.runId, row.runId)))
      : []
    ).map((a) => [a.id, a.code]),
  );
  // The tables it changes, as they are now, until it is decided: once made, they hold its changes already.
  const undecided = row.status === "draft" || row.status === "asked";
  const now = person && undecided ? await tablesOf(db, { type: "user", userId: readerId, workspaceId }, row.items) : null;
  // What waits on a trigger on hold and goes with a change of it, counted at each reading: more may arrive meanwhile.
  const drops = person && undecided ? await Promise.all(row.items.map((item) => dropsOf({ db, ownerId: readerId }, workspaceId, item))) : [];
  // What it deletes of a trigger's private period, as the trigger's form says it: a person's to read, never a Job's.
  const leaving = typeof reader === "string" && undecided ? await itemDrops({ db, ownerId: reader }, workspaceId, row.items) : new Map<number, Drops>();
  // The private accounts it opens a trigger to: theirs, as they approve it.
  const reaching = typeof reader === "string" && undecided ? await reachPrivate(db, row.items, reader) : new Map<ProposalItem, Account[]>();
  // A manager's step is asked in the member's name: the card says whose, to a reader who isn't them.
  const [asker] =
    typeof reader === "string" && ownerId && ownerId !== readerId && (await heldByStep(db, proposalId))
      ? await db.select({ name: user.name }).from(user).where(eq(user.id, ownerId))
      : [];
  return {
    id: row.id,
    status: row.status,
    from: asker?.name ?? null,
    setup: asker ? row.plugin : null,
    plugin: row.plugin ? generatedName(row.plugin) : null,
    outcome: row.outcome,
    difference: row.difference,
    groups: row.groups,
    notes: row.notes ? await notesCard(db, row.notes, row.items) : null,
    ...(row.setupNotes ? { setupNotes: row.setupNotes } : {}),
    ...view,
    ...(now ? { tables: now.tables, names: { ...view.names, ...now.names } } : {}),
    items: view.items.map((item, i) => {
      const found = codes.get(pageOf(item)[0] ?? "");
      // The page of a table they may not open: its code may hold what it says.
      const closed = pageTables((item.input as { powers?: Powers }).powers ?? {}).includes(HIDDEN_TABLE);
      const code = closed ? undefined : found;
      const left = leaving.get(i);
      const accounts = reaching.get(row.items[i]!);
      return {
        ...item,
        ...(code === undefined ? {} : { code }),
        ...(drops[i] ? { drops: drops[i] } : {}),
        ...(left ? { privateDrops: left } : {}),
        ...(accounts?.length ? { accounts } : {}),
      };
    }),
    // A deletion is a loss already (`CONSEQUENCES`); a turn-off or a change is one while it drops something.
    consequences: [
      ...view.consequences,
      ...view.items.flatMap((item, i) =>
        (drops[i] && item.tool === "triggers_update") || (leaving.has(i) && dropsAny(leaving.get(i)!)) ? [{ item: i, kind: "loss" as const }] : [],
      ),
    ],
  };
}

/** The writes whose table the card draws over its fields as they are now, by the key of the table or the field they name. */
const TABLE_WRITES: Record<string, { table: string } | { field: string }> = {
  tables_rename: { table: "id" },
  fields_create: { table: "tableId" },
  fields_reorder: { table: "tableId" },
  fields_update: { field: "id" },
  fields_retype: { field: "id" },
  fields_delete: { field: "id" },
};

/**
 * The existing tables whose fields the items change, with their fields in order, and the names of those tables and of the ones
 * their fields point at: none of a table the reader may not open.
 */
async function tablesOf(db: Db, caller: TableCaller, items: ProposalItem[]) {
  const { workspaceId } = caller;
  const hidden = await hiddenTables(db, caller);
  const named = (kind: "table" | "field") =>
    items.flatMap((item) => {
      const key = (TABLE_WRITES[item.tool] as Record<string, string> | undefined)?.[kind];
      return key ? strings((item.input as Input | null)?.[key]) : [];
    });
  const owning = db
    .select({ id: fields.tableId })
    .from(fields)
    .where(inArray(fields.id, named("field")));
  const rows = await db
    .select({
      tableId: fields.tableId,
      id: fields.id,
      name: fields.name,
      type: fields.type,
      choices: fields.choices,
      referencesTableId: fields.referencesTableId,
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(and(eq(tables.workspaceId, workspaceId), or(inArray(fields.tableId, named("table")), inArray(fields.tableId, owning))))
    .orderBy(asc(fields.position));
  const byTable: Record<string, Omit<(typeof rows)[number], "tableId">[]> = {};
  for (const { tableId, ...field } of rows) if (!hidden.has(tableId)) (byTable[tableId] ??= []).push(field);
  const called = await db
    .select({ id: tables.id, name: tables.name, plugin: plugins.name })
    .from(tables)
    .leftJoin(plugins, eq(plugins.id, tables.pluginId))
    .where(
      and(
        eq(tables.workspaceId, workspaceId),
        inArray(
          tables.id,
          rows.flatMap((f) => [f.tableId, ...strings(f.referencesTableId)]),
        ),
      ),
    );
  const names: Record<string, ProposalName> = Object.fromEntries(
    called.filter((t) => !hidden.has(t.id)).map((t) => [t.id, { kind: "table", name: t.name, ...(t.plugin ? { detail: { text: t.plugin } } : {}) }]),
  );
  return { tables: byTable, names };
}

/** What approving a proposal does that its person must see before opening any item, by kind. */
/** Whether a trigger's config changes the fields agents may filter on: one added lets them learn its values, one removed ends the waits on it. */
const changesFilters = (config: unknown, before: unknown): boolean => {
  if (config === undefined) return false;
  const now = filterFieldsOf(config as TriggerConfig);
  const was = filterFieldsOf(before as TriggerConfig | undefined);
  return now.length !== was.length || now.some((field) => !was.includes(field));
};

export type ConsequenceKind = "access" | "instructions" | "information" | "running" | "costs" | "loss";
type Input = Record<string, unknown>;
const AUTO_STARTS = new Set(["schedule", "poll", "primitive", "webhook"]);
const starts = (config: unknown) => AUTO_STARTS.has(String((config as { kind?: unknown } | null)?.kind));
/** An agent's Jobs ask other agents or members on their own: information leaves it. */
const asksOthers = (input: Input) =>
  [input.consultMode, input.escalateMode].some((mode) => mode === "auto" || mode === "whitelist") ||
  // A list given keeps or sets the agents and people it asks, whatever mode it inherits.
  [input.consults, input.escalations].some((list) => Array.isArray(list) && list.length > 0);

/**
 * For each tool a proposal may list, the consequences an item of it has, read from its input
 * alone: never from the agent's words, so none can be left out. A tool missing here shows as
 * an unclassified change (`consequencesOf`).
 */
export const CONSEQUENCES: Record<string, (input: Input, before: Input) => (ConsequenceKind | "unclassified")[]> = {
  rows_create: () => [],
  rows_update: () => [],
  rows_delete: () => ["loss"],
  rows_import_file: () => [],
  tables_create: () => [],
  tables_rename: () => [],
  tables_set_primitive: () => [],
  fields_create: () => [],
  fields_update: () => [],
  fields_reorder: () => [],
  fields_delete: () => ["loss"],
  fields_retype: () => ["loss"],
  tables_delete: () => ["loss"],
  agents_create: (input) => ["access", ...(asksOthers(input) ? (["information"] as const) : [])],
  agents_update: (input) => ["access", ...(asksOthers(input) ? (["information"] as const) : [])],
  agents_set_tool_permission: (input) => (input.permission === "run" ? ["access"] : []),
  agents_delete: () => ["loss"],
  // An agent with what its template, or the original, gives: never more than that holds.
  // What it asks of others is read from what the server read when it was proposed (`shown.grants`), as the card shows it.
  agents_create_from_template: (_, grants) => ["access", ...(asksOthers(grants) ? (["information"] as const) : [])],
  agents_duplicate: (_, grants) => ["access", ...(asksOthers(grants) ? (["information"] as const) : [])],
  // It keeps what it has; only the plugin's updates stop.
  agents_unlink: () => [],
  // A draft runs nothing and holds no right.
  agents_draft: () => [],
  harnesses_set_limit: () => ["costs"],
  workspace_set_checkpoint: () => ["costs"],
  // A team gives no right.
  workspace_create_team: () => [],
  workspace_update_team: () => [],
  workspace_delete_team: () => ["loss"],
  // A Job's trigger that starts by itself is made off unless the item turns it on (`triggers.create`).
  // Open to the workspace with its owner's private account (`reachPrivate`): everyone reads what its Jobs read there.
  // A field agents may filter on: an agent can learn its value by trying values (`FilterFields`); one removed ends the waits on it.
  triggers_create: (input, { reachesPrivate }) => [
    ...(starts(input.config) && input.enabled === true ? (["running"] as const) : []),
    ...((input.access === "workspace" && reachesPrivate === true) || changesFilters(input.config, undefined) ? (["information"] as const) : []),
  ],
  // As it will be: its enabled state and config, where the item doesn't give them, as they are now.
  // Turned on with values the person can't read here (another member's trigger): it may start, so it says so.
  triggers_update: (input, before) => [
    ...((input.enabled === true && (input.config ?? before.config) === undefined) ||
    ((input.enabled ?? before.enabled) !== false && starts(input.config ?? before.config) && (input.enabled === true || input.config !== undefined))
      ? (["running"] as const)
      : []),
    // Opened to the workspace: everyone reads it and its Jobs from then on. A change of the fields agents may filter on, as above.
    ...(input.access === "workspace" || changesFilters(input.config, before.config) ? (["information"] as const) : []),
  ],
  triggers_hold: () => [],
  // What waited starts.
  triggers_release: () => ["running"],
  triggers_delete: () => ["loss"],
  tools_add: () => ["information"],
  tools_add_from_catalog: () => ["information"],
  tools_delete: () => ["loss"],
  marketplaces_add: () => ["information"],
  // Its whole setup (agents' rights, tables, triggers by name) shows as its access: the kinds and schedules of its
  // triggers are the plugin's definitions, not the item's, so none is classified as starting.
  plugins_install: () => ["access"],
  memory_add: (input) => (input.scope === "workspace" ? ["information"] : []),
  memory_update: (input) => (input.scope === "workspace" ? ["information"] : []),
  memory_remove: () => ["loss"],
  // Every member can open it: what its code says is theirs to read.
  pages_build: (input) => {
    const powers = (input.powers as Powers | undefined) ?? {};
    const running = powers.startAgents || powers.startWorkflows;
    return [
      "information",
      ...(running ? (["running"] as const) : []),
      // What a plugin's skills let the agents that hold them do, as a Job's install item says.
      ...(powers.installPlugins ? (["access"] as const) : []),
      ...(declared(powers).some(destroys) ? (["loss"] as const) : []),
    ];
  },
  // What the agents that hold the skill do: the card names them. Never third-party text (`instructions`): once approved it is the workspace's own.
  skills_write: () => ["access"],
  spending_set_budget: () => ["costs"],
  spending_set_job_limit: () => ["costs"],
  spending_set_price: () => ["costs"],
  spending_set_time_zone: () => ["costs"],
  spending_set_runner_plan_limit: () => ["costs"],
  // On the approver's own subscription, which the workspace never pays for.
  spending_set_plan_limit: () => [],
  // It runs with nobody asked at each step: its classes are its nodes', from one table (`WORKFLOW_EFFECTS`).
  workflows_save: (input) => {
    // As the tool parsed it, `{ "$item": n }` kept where an id goes: read as it is, not parsed again.
    const def = input.def as Partial<WorkflowDef> | undefined;
    return def?.trigger?.field && Array.isArray(def.steps) ? [...new Set(workflowEffects(def as WorkflowDef).map((e) => e.kind))] : [];
  },
};

const CLASSIFIED = new Map(Object.entries(CONSEQUENCES));

/**
 * Each item's consequences, by its index; `unclassified` for an item of a tool `CONSEQUENCES` doesn't know.
 * `thirdParty`: the items that give agents a community skill (`thirdPartyItems`), whose Jobs then ask before every change.
 */
export function consequencesOf(
  items: ProposalItem[],
  beforeOf: (item: ProposalItem) => Input | undefined = () => undefined,
  thirdParty: ReadonlySet<number> = new Set(),
): { item: number; kind: ConsequenceKind | "unclassified" }[] {
  return items.flatMap((item, index): { item: number; kind: ConsequenceKind | "unclassified" }[] => {
    // Own entries only: a tool's name is never read as one of Object's.
    const of = CLASSIFIED.get(item.tool);
    const kinds = of
      ? of((item.input ?? {}) as Input, beforeOf(item) ?? {}).map((kind) => ({ item: index, kind }))
      : [{ item: index, kind: "unclassified" as const }];
    return thirdParty.has(index) ? [...kinds, { item: index, kind: "instructions" as const }] : kinds;
  });
}

/**
 * The items that bring a community skill's text to agents (`plugins/community.ts`): an install the server read as one
 * when it was proposed (its `shown`), or an agent given a community skill package as it is now.
 */
async function thirdPartyItems(db: Db, items: ProposalItem[], workspaceId: string): Promise<Set<number>> {
  const packagesOf = (item: ProposalItem) =>
    item.tool === "agents_create" || item.tool === "agents_update"
      ? strings((item.input as { skillPackageIds?: unknown } | null)?.skillPackageIds)
      : COPIES.has(item.tool)
        ? strings(grantsOf(item).skillPackageIds)
        : [];
  const ids = [...new Set(items.flatMap(packagesOf))];
  const community = new Set(
    ids.length
      ? (
          await db
            .select({ id: skillPackages.id })
            .from(skillPackages)
            .where(and(inArray(skillPackages.id, ids), eq(skillPackages.workspaceId, workspaceId), eq(skillPackages.community, true)))
        ).map((p) => p.id)
      : [],
  );
  return new Set(
    items.flatMap((item, index) =>
      (item.tool === "plugins_install" && (item.shown as { community?: unknown } | undefined)?.community) || packagesOf(item).some((id) => community.has(id))
        ? [index]
        : [],
    ),
  );
}

/** A private account as a card shows it, by its tool's name. */
type Account = AccountShown & { name: string };

/**
 * The items that open a trigger to its owner's private accounts (a new one, or one they give an access), with those `person` has connected: on the tool it
 * polls, and its agent's, as the workspace is now and as the items before it leave it. A new trigger's, or one of theirs, who alone opens it.
 */
async function reachPrivate(db: Db, items: ProposalItem[], person?: string): Promise<Map<ProposalItem, Account[]>> {
  const found = new Map<ProposalItem, Account[]>();
  type Given = { id?: unknown; toolIds?: unknown; skillPackageIds?: unknown; signInMode?: unknown };
  type Fires = { agentId?: unknown; config?: TriggerConfig };
  const given = (item: ProposalItem) => (item.input ?? {}) as Given;
  const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  for (const [index, item] of items.entries()) {
    if (item.tool !== "triggers_create" && item.tool !== "triggers_update") continue;
    const input = item.input as Fires & { access?: unknown; id?: unknown };
    if (item.tool === "triggers_update" && input.access === undefined) continue;
    let trigger: Fires | undefined = input;
    if (item.tool === "triggers_update") {
      // One an item before it makes, or one there is.
      const [now] =
        typeof input.id === "string" && person
          ? await db
              .select({ agentId: triggers.agentId, config: triggers.config })
              .from(triggers)
              .where(and(eq(triggers.id, input.id), eq(triggers.ownerId, person)))
          : [];
      trigger = isRef(input.id) ? (items[input.id.$item]?.input as Fires | undefined) : now;
    }
    const config = input.config ?? trigger?.config;
    if (!trigger || !config || isChat(config)) continue;
    const { agentId } = trigger;
    // What makes or changes its agent before it.
    const agent = items.slice(0, index).filter((i, n) => (isRef(agentId) && agentId.$item === n) || canonical(given(i).id ?? null) === canonical(agentId));
    const toolIds = [...(config.kind === "poll" ? [config.toolId as unknown] : []), ...agent.flatMap((i) => listed(given(i).toolIds))];
    const held = typeof agentId === "string" ? await privateHeld(db, agentId) : [];
    const skillPackageIds = agent.flatMap((i) => strings(listed(given(i).skillPackageIds)));
    const reached = await privateAmong(db, { toolIds: [...strings(toolIds), ...held], skillPackageIds });
    const ids = reached.map((t) => t.id);
    const mine = person ? await connectedOn(db, person, ids) : [];
    const accounts = reached.flatMap((t) => mine.filter((m) => m.tool === t.id).map((m) => ({ ...m, name: serverName(t) })));
    // One an item adds has no account to name yet: the trigger needs allowing once it is there.
    const adds = toolIds.some((id) => isRef(id) && !!items[id.$item] && given(items[id.$item]!).signInMode === "private");
    if (reached.length || adds) found.set(item, accounts);
  }
  return found;
}

/** What the person gets of `shown`: a price's `endpoint` fingerprint is only its apply's check. */
function seenOf(tool: string, shown: unknown): unknown {
  if (tool !== "spending_set_price" || !shown) return shown;
  const { name, at } = shown as { name?: string; at?: string };
  return { name, at };
}

/** Who reads the items, in their workspace. */
/**
 * What an item changes, as it is now: an agent's or a trigger's fields the item gives, as they
 * stand. A checkpoint's, against the before it was proposed from: the value its write compares.
 */
async function beforesOf(db: Db, workspaceId: string, items: ProposalItem[], reader?: TriggerReader) {
  const updated = strings(items.filter((i) => i.tool === "agents_update").map((i) => (i.input as { id?: unknown } | null)?.id));
  const current = new Map(
    (updated.length
      ? await db
          .select({ ...getTableColumns(agents), dataTables: tableScope })
          .from(agents)
          .where(and(inArray(agents.id, updated), eq(agents.workspaceId, workspaceId), reader ? openAgent(reader) : everyone("agent")))
      : []
    ).map((a) => [a.id, a]),
  );
  // A trigger's change, against the trigger as it is now: a new schedule reads beside the old one.
  // Only a trigger of the proposal's workspace: its agent's.
  const retimed = strings(items.filter((i) => i.tool === "triggers_update").map((i) => (i.input as { id?: unknown } | null)?.id));
  const currentTriggers = new Map(
    (retimed.length
      ? await db
          .select({ ...Object.fromEntries(TRIGGER_BEFORE_KEYS.map((k) => [k, triggers[k]])), id: triggers.id })
          .from(triggers)
          .innerJoin(agents, eq(agents.id, triggers.agentId))
          .where(and(inArray(triggers.id, retimed), eq(agents.workspaceId, workspaceId), reader ? openTrigger(reader) : everyone("trigger")))
      : []
    ).map((t) => [t.id, t as Record<string, unknown>]),
  );
  return (item: ProposalItem): Record<string, unknown> | undefined => {
    const input = (item.input ?? {}) as Record<string, unknown>;
    const trigger = item.tool === "triggers_update" && typeof input.id === "string" ? currentTriggers.get(input.id) : undefined;
    // Turned on, it starts again on its schedule: shown, though the item doesn't give it.
    if (trigger)
      // Its enabled state and config always: what it does once changed reads from them.
      return Object.fromEntries(TRIGGER_BEFORE_KEYS.filter((k) => k in input || k === "config" || k === "enabled").map((k) => [k, trigger[k]]));
    const row = item.tool === "agents_update" && typeof input.id === "string" ? current.get(input.id) : undefined;
    if (!row) return item.tool === "workspace_set_checkpoint" && typeof input.before === "number" ? { checkpoint: input.before } : undefined;
    // Moved to another harness, it loses the model and effort it leaves out (`agents.update`): shown as cleared.
    const cleared = typeof input.harnessId === "string" && input.harnessId !== row.harnessId ? (["model", "effort"] as const) : [];
    return Object.fromEntries([...BEFORE_KEYS.filter((k) => k in input), ...cleared.filter((k) => !(k in input))].map((k) => [k, row[k]]));
  };
}

/** The ids an item points at, by what they name: in its input, in what it changes as it is now (`before`), and what it created. */
function pointsAt(item: ProposalItem, before: Record<string, unknown> | undefined): [ProposalName["kind"], string[]][] {
  const { tool } = item;
  type Config = { kind?: unknown; tableId?: unknown; fields?: unknown; toolId?: unknown } | undefined;
  const input = (item.input ?? {}) as Record<string, unknown> & {
    consults?: unknown;
    escalations?: unknown;
    parent?: { tableId?: unknown } | null;
    changes?: { pageId?: unknown };
    config?: Config;
  };
  const points: [ProposalName["kind"], string[]][] = [
    ["harness", strings(before?.harnessId)],
    ["table", strings(before?.dataTables)],
  ];
  for (const [key, kind] of Object.entries(REFS[tool] ?? {})) points.push([kind, strings(input[key])]);
  // An agent's consult entries name the agents it may consult.
  if (tool.startsWith("agents_") && Array.isArray(input.consults))
    points.push(["agent", input.consults.flatMap((entry: { agentId?: unknown } | null) => strings(entry?.agentId))]);
  // Its escalation entries, the people it may ask.
  if (tool.startsWith("agents_") && Array.isArray(input.escalations))
    points.push(["person", input.escalations.flatMap((entry: { userId?: unknown } | null) => strings(entry?.userId))]);
  // The tables a page may work on, by power, and the agents its changes start.
  if (tool === "pages_build") {
    const starts = (item.shown as PageShown | undefined)?.starts ?? [];
    const { startAgents, startWorkflows, switchTriggers, askApproval, ...onTables } = (input.powers as Powers | undefined) ?? {};
    const asked = Object.values(askApproval?.changes ?? {}).flatMap(strings);
    points.push(["table", [...Object.values(onTables).flatMap(strings), ...asked, ...starts.flatMap((s) => s.tableIds)]]);
    // The people and teams it may ask to approve.
    const to = strings(askApproval?.to);
    points.push(["person", to.filter((id) => !id.startsWith("team_"))], ["team", to.filter((id) => id.startsWith("team_"))]);
    points.push(["agent", [...starts.map((s) => s.agentId), ...strings(switchTriggers?.agents)]]);
    points.push(["trigger", strings(switchTriggers?.triggers)]);
    points.push(["trigger", startAgents ?? []], ["workflow", startWorkflows ?? []], ["page", strings(input.changes?.pageId)]);
  }
  // The agents, tools and tables a workflow's nodes name.
  if (tool === "workflows_save") {
    const def = input.def as WorkflowDef;
    // A `{ "$item": n }` among them is named by its item.
    points.push(["agent", agentIdsOf(def).flatMap(strings)], ["tool", toolIdsOf(def).flatMap(strings)], ["table", tableIdsOf(def).flatMap(strings)]);
  }
  // A copy's tables and the triggers an unlink detaches, stored by id: named for each reader (`namedFor`).
  if (tool === "agents_duplicate") points.push(["table", strings(grantsOf(item).tableIds)], ["person", strings(grantsOf(item).escalations)]);
  if (tool === "agents_unlink") points.push(["trigger", strings((item.shown as { detaches?: { triggerIds?: unknown } } | undefined)?.detaches?.triggerIds)]);
  // A primitive table's parent is a table too.
  if (tool === "tables_set_primitive") points.push(["table", strings(input.parent?.tableId)]);
  // What a used item created, named as it is now: a table's Name field too.
  const kind = createsOf(tool);
  if (kind) points.push([kind, strings(item.createdId)], ["field", strings(item.nameFieldId)]);
  // A trigger's config, as it becomes and as it is now: a table change's table, fields and conditions' fields, the tool a poll calls.
  if (tool.startsWith("triggers_")) for (const config of [input.config, before?.config as Config]) points.push(...configPointsAt(config));
  // Its check, as it becomes and as it is now: the table it names, and the fields of its conditions on the row.
  if (tool.startsWith("triggers_"))
    for (const check of [input.doneWhen, before?.doneWhen] as ({ wroteIn?: unknown; rowMeets?: unknown } | null | undefined)[]) {
      const rowMeets = Array.isArray(check?.rowMeets) ? check.rowMeets.map((c: { fieldId?: unknown }) => c?.fieldId) : [];
      points.push(["table", strings(check?.wroteIn)], ["field", strings(rowMeets)]);
    }
  // "all", every table, is no id.
  return points.map(([kind, ids]) => [kind, ids.filter((id) => id !== "all")]);
}

function configPointsAt(
  config: { kind?: unknown; tableId?: unknown; fields?: unknown; conditions?: unknown; toolId?: unknown } | undefined,
): [ProposalName["kind"], string[]][] {
  if (config?.kind === "poll") return [["tool", strings(config.toolId)]];
  if (config?.kind !== "primitive") return [];
  const conditions = Array.isArray(config.conditions) ? config.conditions.map((c: { fieldId?: unknown }) => c?.fieldId) : [];
  return [
    ["table", strings(config.tableId)],
    ["field", [...strings(config.fields), ...strings(conditions)]],
  ];
}

/**
 * A value of a proposed row as a person reads it. `field`: the name of its field now, or the name it will have when the
 * proposal creates it; null once deleted. `text`: what a choice, a reference or a file is called; null when it is gone, or
 * is a file its reader may not open. `hidden`: a row of a table they may not open.
 */
export type ProposalCell = {
  field: string | null;
  /** Its name now, when the items before it give it another. */ now?: string;
  value: Cell;
  text?: string | null;
  /** A reference's table, where its row opens. */ tableId?: string;
  hidden?: true;
};

/** A proposal may name a thousand rows, each called by a long text: enough of it to know the row, which links to itself whole. */
const MAX_ROW_LABEL = 500;

/**
 * The values of the rows the items write, by the names of their fields (`ProposalCell`), each read as its field will be by
 * then (`FieldWalk`): as it is now, with what the items before it still to be made change. Read in the workspace alone, as
 * any table is by its members; a file only of a table or of `runId`. A field of a table in `hidden` is as one that isn't there.
 */
async function cellsOf(
  db: Db,
  { caller, hidden, runId }: { caller: TableCaller; hidden: Set<string>; runId: string | null },
  items: ProposalItem[],
  beforeOf: (item: ProposalItem) => Input | undefined,
) {
  const { workspaceId } = caller;
  const valuesOf = (item: ProposalItem) =>
    item.tool === "rows_create" || item.tool === "rows_update" ? (item.input as { values?: Record<string, Cell> } | null)?.values : undefined;
  // The fields the items name by id, a row's included, and those the items made, as they are now.
  // An item names the fields it leaves as they are too: a trigger turned on watches those of its config now.
  const applied = (item: ProposalItem) => ({ tool: item.tool, input: { ...beforeOf(item), ...(item.input as Input | null) } });
  const byId = (item: ProposalItem) => new FieldWalk().namedBy(applied(item)).filter((ref): ref is string => typeof ref === "string");
  const ids = [
    ...new Set(
      items.flatMap((item) => [
        ...Object.keys(valuesOf(item) ?? {}),
        ...byId(item),
        ...(item.tool.endsWith("_create") ? strings([item.createdId, item.nameFieldId]) : []),
      ]),
    ),
  ];
  const found = new Map(
    (ids.length
      ? await db
          .select({ id: fields.id, name: fields.name, type: fields.type, choices: fields.choices })
          .from(fields)
          .innerJoin(tables, eq(tables.id, fields.tableId))
          .where(and(inArray(fields.id, ids), eq(tables.workspaceId, workspaceId), notInArray(tables.id, [...hidden])))
      : []
    ).map((f) => [f.id, f]),
  );
  type Field = (Shape & { now?: string }) | null;
  // What is made is read as it is now: only the items not made yet still change it.
  const toMake = (n: number) => items[n]?.usedAt === undefined;
  const walk = new FieldWalk();
  // Read as the card lists them: a field an item names is called as the items before it leave it, not as it is now.
  const renamed = new Map<ProposalItem, Record<string, string>>();
  const cells = new Map(
    items.flatMap((item, n) => {
      const values = valuesOf(item);
      const { tableId } = item.input as { tableId?: unknown };
      const then = Object.fromEntries(
        walk.namedBy(applied(item)).flatMap((ref) => {
          const now = typeof ref === "string" ? found.get(ref) : undefined;
          const at = typeof ref === "string" && now ? walk.fieldOf(ref, now, toMake) : null;
          return typeof ref === "string" && now && at && at.name !== now.name ? [[ref, at.name]] : [];
        }),
      );
      if (Object.keys(then).length) renamed.set(item, then);
      const fieldOf = (key: string): Field => {
        if (!isRef(tableId)) {
          // Its name now beside it, when the items before it give it another.
          const now = found.get(key);
          const at = now ? walk.fieldOf(key, now, toMake) : null;
          return now && at ? { ...at, ...(at.name === now.name ? {} : { now: now.name }) } : null;
        }
        // A row of a table the proposal makes is keyed by the names its fields have by then: never read as ids.
        const then = walk.fieldsOf(tableId).find((f) => f.name === key);
        if (!then) return null;
        const made = found.get(madeId(items, then.ref) ?? "");
        return { ...((made && walk.fieldOf(then.ref, made, toMake)) || then), name: key };
      };
      const row = values ? [[item, Object.entries(values).map(([key, value]) => ({ field: fieldOf(key), value }))] as const] : [];
      walk.apply(item, n);
      return row;
    }),
  );
  const idsIn = (type: Shape["type"]) => [...cells.values()].flatMap((row) => row.flatMap(({ field, value }) => (field?.type === type ? strings(value) : [])));
  const rows = await namedRows(db, caller, [...new Set(idsIn("reference"))], MAX_ROW_LABEL, runId);
  const files = await attachmentsById(db, workspaceId, idsIn("attachment"), runId);
  const cell = ({ field, value }: { field: Field | undefined; value: Cell }): ProposalCell => {
    if (!field) return { field: null, value };
    const named = { field: field.name, ...(field.now ? { now: field.now } : {}), value };
    if (field.type === "attachment" && Array.isArray(value))
      return { ...named, text: value.every((id) => files[id]) ? value.map((id) => files[id]!.name).join(", ") : null };
    if (typeof value !== "string") return named;
    if (field.type === "single-select") return { ...named, text: field.choices?.find((c) => c.id === value)?.label ?? null };
    if (field.type === "reference" && rows[value]?.hidden) return { ...named, text: null, hidden: true };
    if (field.type === "reference") return { ...named, text: rows[value]?.label ?? null, ...(rows[value] ? { tableId: rows[value].tableId } : {}) };
    return named;
  };
  return {
    cells: (item: ProposalItem): ProposalCell[] | undefined => cells.get(item)?.map(cell),
    fieldNames: (item: ProposalItem): Record<string, string> | undefined => renamed.get(item),
  };
}

/**
 * An item as `itemsView` returns it, `before` being what it changes as it is now, `cells` the values of its row, and
 * `fieldNames` the names the fields it names by id have once the items before it are made, where they aren't their names now.
 */
/** A copy's tables and an unlink's triggers, stored by id, by the names this reader is told: a table they may not open is counted, never named. */
function namedFor<T extends { tool: string; shown?: unknown }>(view: T, names: Record<string, ProposalName>): T {
  const named = (ids: unknown) => strings(ids).flatMap((id) => (names[id] ? [names[id].name] : []));
  const byName = (list: string[]) => list.sort((a, b) => a.localeCompare(b));
  const shown = view.shown as { grants?: { tableIds?: unknown; escalations?: unknown }; detaches?: { triggerIds?: unknown } } | undefined;
  if (view.tool === "agents_duplicate" && shown?.grants) {
    const { tableIds, escalations: people, ...grants } = shown.grants;
    // Its tables by id (none for every table), and whom its Jobs may ask: by name, with how many the reader isn't told of.
    const tables = tableIds === undefined ? {} : { tables: byName(named(tableIds)), managersOnlyTables: strings(tableIds).length - named(tableIds).length };
    const escalations = byName(named(people));
    return { ...view, shown: { ...shown, grants: { ...grants, ...tables, escalations, otherEscalations: strings(people).length - escalations.length } } };
  }
  if (view.tool === "agents_unlink" && shown?.detaches?.triggerIds) {
    const { triggerIds, ...detaches } = shown.detaches;
    return { ...view, shown: { ...shown, detaches: { ...detaches, triggers: byName(named(triggerIds)) } } };
  }
  return view;
}

function itemView(item: ProposalItem, before: Record<string, unknown> | undefined, cells: ProposalCell[] | undefined, fieldNames?: Record<string, string>) {
  const { tool, usedAt, createdId, nameFieldId, failed, toolPermissions, shown } = item;
  // An agent update's before may name a field it clears without giving it (its model, on another harness): shown as null.
  const given = (item.input ?? {}) as Record<string, unknown>;
  const cleared = tool === "agents_update" && before ? Object.keys(before).filter((k) => !(k in given)) : [];
  const input = cleared.length ? { ...given, ...Object.fromEntries(cleared.map((k) => [k, null])) } : item.input;
  return {
    tool,
    input,
    used: usedAt !== undefined,
    pending: item.pending === true,
    failed: failed === true,
    ...(item.interrupted ? { interrupted: true } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
    refs: Object.keys(REFS[tool] ?? {}),
    creates: createsOf(tool) ?? null,
    createdId: createdId ?? null,
    ...(nameFieldId ? { nameFieldId } : {}),
    ...(toolPermissions ? { tools: toolPermissions.map((p) => ({ toolId: p.toolId, runs: p.unasked })) } : {}),
    ...(shown !== undefined ? { shown: seenOf(tool, shown) } : {}),
    ...(item.contentRemoved ? { contentRemoved: true } : {}),
    ...(before ? { before } : {}),
    ...(cells ? { cells } : {}),
    ...(fieldNames ? { fieldNames } : {}),
  };
}

/** `managersOnly`: it writes to a table its reader may not open, and nothing of it is given but that. */
type ItemView = ReturnType<typeof itemView> & { managersOnly?: true };

/** The keys of an item's input that say which table it writes, itself or by a row or a field of it. */
const WRITES = ["tableId", "id", "ids", "fieldIds"];

/** The ids of this kind (`newId`) anywhere in a value. */
function idsIn(prefix: "tbl" | "fld", value: unknown): string[] {
  if (typeof value === "string") return value.startsWith(`${prefix}_`) ? [value] : [];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap((v) => idsIn(prefix, v)) : [];
}

/** The fields whose cells an item writes, by their ids. */
const cellFields = ({ tool, input }: ProposalItem): string[] =>
  tool === "rows_create" || tool === "rows_update" ? idsIn("fld", Object.keys((input as { values?: object } | null)?.values ?? {})) : [];

/** The fields the items change or write that are gone, for a person who may not open a deleted table. */
async function lostFields(db: Db, caller: TableCaller, items: ProposalItem[]): Promise<string[]> {
  const ids = items.flatMap((item) => [
    ...(item.tool.startsWith("fields_") && item.tool !== "fields_delete" ? idsIn("fld", item.input) : []),
    ...cellFields(item),
  ]);
  if (ids.length === 0 || (await mayOpenTable(db, caller, markOf("", undefined)))) return [];
  const found = await db.select({ id: fields.id }).from(fields).where(inArray(fields.id, ids));
  return ids.filter((id) => !found.some((f) => f.id === id));
}

/**
 * How `itemsView` gives its items to a reader who may not open the tables in `hidden`: one that writes to such a table, or made
 * it, says so and nothing else (`managersOnly`); one that names it otherwise names `HIDDEN_TABLE`.
 */
async function closedItems(db: Db, caller: TableCaller, hidden: Set<string>, items: ProposalItem[]): Promise<(view: ItemView, index: number) => ItemView> {
  // A field that is gone may be a deleted table's, whose mark went with it (`markOf`): an item that changes it, or writes no other, is
  // closed too, unless the table it names, or its row's, is there: the field was that one's, which `hidden` answers for.
  const lost = caller.type === "user" ? await lostFields(db, caller, items) : [];
  if (hidden.size === 0 && lost.length === 0) return (view) => view;
  const written = items.map((item) => {
    const input = (item.input ?? {}) as Input;
    // An agent's, a trigger's or a workflow's own id names no table.
    const on = /^(rows|tables|fields|memory)_/.test(item.tool) ? WRITES.flatMap((k) => (Array.isArray(input[k]) ? (input[k] as unknown[]) : [input[k]])) : [];
    const tableId = typeof input.tableId === "string" ? input.tableId : null;
    return { ids: strings([...on, item.createdId, item.nameFieldId]), refs: on.filter(isRef), cells: cellFields(item), tableId };
  });
  const ids = written.flatMap((w) => w.ids);
  const inHidden = async (table: typeof rowsTable | typeof fields) =>
    ids.length
      ? await db
          .select({ id: table.id })
          .from(table)
          .where(and(inArray(table.id, ids), inArray(table.tableId, [...hidden])))
      : [];
  const closed = new Set([...hidden, ...[...(await inHidden(rowsTable)), ...(await inHidden(fields))].map((r) => r.id)]);
  const there =
    lost.length && ids.length
      ? await db
          .select({ id: rowsTable.id })
          .from(rowsTable)
          .innerJoin(tables, eq(tables.id, rowsTable.tableId))
          .where(and(inArray(rowsTable.id, ids), eq(tables.workspaceId, caller.workspaceId)))
      : [];
  const writes = (n: number): boolean => {
    const item = written[n];
    if (!item) return false;
    const placed = item.tableId !== null || there.some((r) => item.ids.includes(r.id));
    const shut = (id: string) => closed.has(id) || (!placed && lost.includes(id));
    return item.ids.some(shut) || (item.cells.length > 0 && item.cells.every(shut)) || item.refs.some((ref) => ref.$item < n && writes(ref.$item));
  };
  return (view, n) => {
    if (writes(n)) {
      const { tool, used, pending, failed } = view;
      return { tool, input: { tableId: HIDDEN_TABLE }, used, pending, failed, refs: [], creates: null, createdId: null, managersOnly: true };
    }
    const named = (value: unknown): unknown =>
      typeof value === "string"
        ? hidden.has(value)
          ? HIDDEN_TABLE
          : value
        : Array.isArray(value)
          ? value.map(named)
          : value !== null && typeof value === "object" && !(value instanceof Date)
            ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, named(v)]))
            : value;
    const configured = (from: unknown) => {
      const of = from as { config?: unknown; def?: unknown } | null | undefined;
      if (!of || typeof of !== "object") return from;
      const { config, def } = of;
      return {
        ...of,
        ...(config && typeof config === "object" ? { config: shownConfig(config as never, hidden) } : {}),
        ...(def && typeof def === "object" && Array.isArray((def as WorkflowDef).steps) ? { def: shownDef(def as WorkflowDef, hidden) } : {}),
      };
    };
    return named({ ...view, input: configured(view.input), ...(view.before ? { before: configured(view.before) } : {}) }) as ItemView;
  };
}

/**
 * Items as a person deciding on them reads them, as in a proposal (`proposalView`): a plugin's setup shows its own so. Only
 * what the reader may open is named, whoever made it. `reader`: the person who reads, and the run whose files they may open, if any; or a Job,
 * which reads its own items by their ids, and is told nothing of rows its tables may leave out, nor the names of people.
 * `triggersOf`: who they are, for the private agents and triggers that are theirs; none, for none of anyone's.
 */
export async function itemsView(
  db: Db,
  workspaceId: string,
  items: ProposalItem[],
  reader: { userId: string; runId?: string } | Extract<TableCaller, { type: "job" }>,
  triggersOf?: TriggerReader,
) {
  const beforeOf = await beforesOf(db, workspaceId, items, triggersOf);
  const person = "userId" in reader ? reader : null;
  const caller: TableCaller = "userId" in reader ? { type: "user", userId: reader.userId, workspaceId } : reader;
  // For a person, with the tables deleted since, but by a deletion, which holds an id alone; a Job's own items are what it wrote itself.
  const naming = person ? items.filter((item) => item.tool !== "tables_delete") : [];
  const named = idsIn("tbl", [naming.map((item) => [item.input, item.shown, item.createdId]), naming.map(beforeOf)]);
  const hidden = new Set([...(await hiddenTables(db, caller)), ...(await hiddenTables(db, caller, named))]);
  const closed = await closedItems(db, caller, hidden, items);
  const card = person ? await cellsOf(db, { caller, hidden, runId: person.runId ?? null }, items, beforeOf) : null;
  const wanted = new Map<ProposalName["kind"], Set<string>>();
  for (const [kind, ids] of items.flatMap((item) => pointsAt(item, beforeOf(item)))) wanted.set(kind, new Set([...(wanted.get(kind) ?? []), ...ids]));
  const names: Record<string, ProposalName> = {};
  // A catalog entry, by its name and where its tool's calls go.
  for (const id of wanted.get("catalog") ?? []) {
    const entry = catalogEntry(id);
    if (entry) names[id] = { kind: "catalog", name: entry.name, detail: entry.kind === "http" ? { text: entry.url } : say("tools.onRunner") };
  }
  const found = async <T extends { id: string }>(
    kind: ProposalName["kind"],
    load: (ids: string[]) => Promise<T[]>,
    name: (row: T) => Omit<ProposalName, "kind">,
  ) => {
    const ids = [...(wanted.get(kind) ?? [])];
    for (const r of ids.length ? await load(ids) : []) names[r.id] = { kind, ...name(r) };
  };
  await found(
    "agent",
    (w) =>
      db
        .select({ id: agents.id, name: triggersOf ? agentNameFor(triggersOf) : recordedAgentNameSql })
        .from(agents)
        .where(and(inArray(agents.id, w), eq(agents.workspaceId, workspaceId))),
    (r) => ({ name: r.name }),
  );
  await found(
    "harness",
    (w) =>
      db
        .select({ id: harnesses.id, name: harnesses.name, kind: harnesses.kind, permissionMode: harnesses.permissionMode, runner: runners.name })
        .from(harnesses)
        .leftJoin(runners, eq(runners.id, harnesses.runnerId))
        .where(and(inArray(harnesses.id, w), eq(harnesses.workspaceId, workspaceId))),
    (r) => ({ name: r.name, detail: harnessDetail(r.kind, r.runner, r.permissionMode) }),
  );
  await found(
    "tool",
    (w) =>
      db
        .select({ id: toolsTable.id, name: toolsTable.name, kind: toolsTable.kind, url: toolsTable.url })
        .from(toolsTable)
        // An account the reader can't use isn't named, nor where its calls go.
        .where(and(inArray(toolsTable.id, w), eq(toolsTable.workspaceId, workspaceId), triggersOf ? openAccount(triggersOf) : everyone("account"))),
    (r) => ({ name: r.name, detail: r.kind === "http" ? { text: splitSecretUrl(r.url ?? "").url } : say("tools.onRunner") }),
  );
  await found(
    "plugin",
    (w) =>
      db
        .select({ id: plugins.id, name: plugins.name })
        .from(plugins)
        .where(and(inArray(plugins.id, w), eq(plugins.workspaceId, workspaceId))),
    (r) => ({ name: r.name }),
  );
  await found(
    "skill",
    (w) =>
      db
        .select({ id: skillPackages.id, name: skillPackages.name })
        .from(skillPackages)
        .where(and(inArray(skillPackages.id, w), eq(skillPackages.workspaceId, workspaceId))),
    (r) => ({ name: r.name }),
  );
  await found(
    "table",
    (w) =>
      db
        .select({ id: tables.id, name: tables.name, plugin: plugins.name })
        .from(tables)
        .leftJoin(plugins, eq(plugins.id, tables.pluginId))
        .where(and(inArray(tables.id, w), eq(tables.workspaceId, workspaceId), notInArray(tables.id, [...hidden]))),
    // Two tables share a name only when they are of different plugins.
    (r) => ({ name: r.name, ...(r.plugin ? { detail: { text: r.plugin } } : {}) }),
  );
  if (person)
    await found(
      "row",
      async (w) => Object.entries(await namedRows(db, caller, w, MAX_ROW_LABEL, person.runId)).flatMap(([id, r]) => (r.hidden ? [] : [{ id, ...r }])),
      (r) => ({ name: r.label, detail: say("data.field.ofTable", { table: r.table }), tableId: r.tableId }),
    );
  await found(
    "field",
    (w) =>
      db
        .select({ id: fields.id, name: fields.name, table: tables.name })
        .from(fields)
        .innerJoin(tables, eq(tables.id, fields.tableId))
        .where(and(inArray(fields.id, w), eq(tables.workspaceId, workspaceId), notInArray(tables.id, [...hidden]))),
    (r) => ({ name: r.name, detail: say("data.field.ofTable", { table: r.table }) }),
  );
  await found(
    "trigger",
    (w) =>
      db
        // Of one they may not open, neither its name nor its agent's.
        .select({
          id: triggers.id,
          name: triggersOf ? nameFor(triggersOf) : recordedNameSql,
          agent: sql<string | null>`case when ${triggersOf ? openTrigger(triggersOf) : everyone("trigger")} then ${agents.name} end`,
        })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(inArray(triggers.id, w), eq(agents.workspaceId, workspaceId))),
    (r) => ({ name: r.name, ...(r.agent === null ? {} : { detail: say("agent.ofAgent", { agent: r.agent }) }) }),
  );
  await found(
    "page",
    (w) =>
      db
        .select({ id: pages.id, name: pages.title })
        .from(pages)
        // One they may not open goes unnamed, as a trigger's.
        .where(and(inArray(pages.id, w), eq(pages.workspaceId, workspaceId), isBuilt, triggersOf ? accessible("page", triggersOf, "view") : everyone("page"))),
    (r) => ({ name: r.name }),
  );
  // A person by name only while they are a member, and only to a person: who an escalation may reach.
  if (person)
    await found(
      "person",
      (w) =>
        db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(and(inArray(user.id, w), canRead(db, user.id, workspaceId))),
      (r) => ({ name: r.name }),
    );
  await found(
    "team",
    (w) =>
      db
        .select({ id: teams.id, name: teams.name })
        .from(teams)
        .where(and(inArray(teams.id, w), eq(teams.workspaceId, workspaceId), isNull(teams.builtin))),
    (r) => ({ name: r.name }),
  );
  await found(
    "workflow",
    (w) =>
      db
        .select({ id: workflows.id, name: workflows.name })
        .from(workflows)
        .where(and(inArray(workflows.id, w), eq(workflows.workspaceId, workspaceId))),
    (r) => ({ name: r.name }),
  );
  const reaching = await reachPrivate(db, items);
  return {
    items: items.map((item, n) => namedFor(closed(itemView(item, beforeOf(item), card?.cells(item), card?.fieldNames(item)), n), names)),
    names,
    // What approving does, read from the items and, where they leave it, from what they change as it is now.
    consequences: consequencesOf(
      items,
      (item) => (reaching.has(item) ? { reachesPrivate: true } : COPIES.has(item.tool) ? grantsOf(item) : beforeOf(item)),
      await thirdPartyItems(db, items, workspaceId),
    ),
  };
}
