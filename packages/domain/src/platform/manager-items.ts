import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { inScope, tableMark } from "../data/table-access.ts";
import { everyone } from "../access/kinds.ts";
import { heldInHost } from "../engine/steering.ts";
import { harnesses, stepRuns, tables, tools as toolsTable, type ManagerStep, type ProposalGroup, type ProposalItem } from "../db/schema.ts";
import type { z } from "zod";
import { catalogEntry } from "../tools/catalog.ts";
import { canonicalHash } from "./approvals.ts";

// A member's setup goes ahead without what only a manager may approve (`PlatformTool.manager`): `createProposal` leaves
// those items out of the member's proposal for a manager's step (`platform/manager-steps.ts`), turns the agents that need
// one into drafts, and drops what needs a left-out or drafted item (a drafted agent's triggers), which the agent proposes
// again once the manager made the items and the draft is set up.

type Ref = { $item: number; $field?: string };
const isRef = (value: unknown): value is Ref => value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "$item");

/** Every item index `value` refers to. */
function refsOf(value: unknown, into = new Set<number>()): Set<number> {
  if (isRef(value)) into.add(value.$item);
  else if (Array.isArray(value)) for (const v of value) refsOf(v, into);
  else if (value !== null && typeof value === "object") for (const v of Object.values(value)) refsOf(v, into);
  return into;
}

/** `value` with each reference given by `to`. */
function mapRefs(value: unknown, to: (ref: Ref) => unknown): unknown {
  if (isRef(value)) return to(value);
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, to));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapRefs(v, to)]));
  return value;
}

/**
 * What each item is, wherever it stands in its proposal: the id it created, else a hash of its tool and input, each
 * reference in it read the same way (`{ "$kept": n }` among `kept`, what the items of the member's proposal are). A
 * workflow's save is the workflow it saves: a later one holds the whole definition, so it replaces an earlier one.
 */
export function identities(items: { tool: string; input: unknown; createdId?: string }[], kept: string[] = []): string[] {
  const all: string[] = [];
  const read = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(read);
    if (value === null || typeof value !== "object") return value;
    if (Object.hasOwn(value, "$kept")) return kept[(value as { $kept: number }).$kept];
    if (isRef(value)) return value.$field ? { ...value, $item: all[value.$item] } : all[value.$item];
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, read(v)]));
  };
  for (const { tool, input, createdId } of items) {
    const { id } = (input ?? {}) as { id?: unknown };
    all.push(createdId ?? canonicalHash({ tool, input: read(tool === "workflows_save" && id ? { id } : input) }));
  }
  return all;
}

/**
 * Whether `runId` is a conversation, which has a setup card to hold a manager's step: a chat, or one held in an AI host
 * (`heldInHost`). A Job with no chat has none.
 */
export async function isConversation(db: Db | Tx, runId: string): Promise<boolean> {
  if (await heldInHost(db, runId)) return true;
  const [step] = await db
    .select({ start: stepRuns.start })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    .limit(1);
  return !!step?.start?.interactive;
}

/** What a left-out item adds, as its step's title says it ("A manager adds Gmail, a budget"). */
function labelOf(item: { tool: string; input: unknown }): string {
  const input = (item.input ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  switch (item.tool) {
    case "tools_add_from_catalog":
      return catalogEntry(text(input.catalogId))?.name ?? "a tool";
    case "tools_add":
      return text(input.name) ?? "a tool";
    case "tools_delete":
      return "a tool's removal";
    case "plugins_install":
      return "a plugin";
    case "marketplaces_add":
      return "a marketplace";
    case "harnesses_set_limit":
      return "a harness's limit";
    case "workspace_set_checkpoint":
      return "the checkpoint";
    case "workspace_create_team":
      return "a workspace team";
    case "workspace_update_team":
      return "a workspace team's change";
    case "workspace_delete_team":
      return "a workspace team's removal";
    case "spending_set_budget":
      return "a budget";
    case "spending_set_job_limit":
      return "a limit per Job";
    case "spending_set_price":
      return "a model's price";
    case "spending_set_time_zone":
      return "the budgets' time zone";
    case "spending_set_runner_plan_limit":
      return "a runner's plan limit";
    default:
      return item.tool;
  }
}

/** The step's title from its items: each label once, in order. */
export const managerStepTitle = (items: { tool: string; input: unknown }[]) => `A manager adds ${[...new Set(items.map(labelOf))].join(", ")}`.slice(0, 200);

export type LeftOut = {
  items: ProposalItem[];
  groups: ProposalGroup[] | undefined;
  /** The manager's step's items: none when nothing was left out. */
  step: ManagerStep["items"];
  /** Names of the agents kept as drafts, and the tools of the items dropped. */
  drafted: string[];
  dropped: string[];
  /** The settings given that a draft can't hold, by agent, each by its key in `agents_create`. */
  notKept: { agent: string; fields: string[] }[];
};

/** What `draftOf` keeps of an `agents_create`. */
const DRAFT_KEEPS = new Set([
  "name",
  "description",
  "harnessId",
  "systemPrompt",
  "bundles",
  "selfLearning",
  "toolIds",
  "dataTables",
  "consultMode",
  "escalateMode",
  "preferAgents",
]);

/**
 * Splits a proposal whose Approval goes to a member: the items `managerOnly` says only a manager may make go to the step,
 * with what refers to them only and isn't an agent; an agent that needs one becomes a draft; what refers to a draft or to a
 * dropped item is dropped. Kept items are numbered again, their references and groups with them; a step item's reference to
 * a kept item is `{ "$kept": n }`, resolved once that item is made.
 */
export async function leaveOut(
  db: Db,
  workspaceId: string,
  { items, groups, plugin }: { items: ProposalItem[]; groups?: ProposalGroup[]; plugin?: string },
  managerOnly: (tool: string) => boolean,
  draftInput: z.ZodType | undefined,
): Promise<LeftOut> {
  type Fate = "kept" | "step" | "drafted" | "dropped";
  const fates: Fate[] = [];
  const drafts = new Map<number, ProposalItem>();
  for (const [i, item] of items.entries()) {
    const refs = [...refsOf([item.input, item.toolPermissions ?? []])].map((n) => fates[n]);
    if (refs.some((f) => f === "drafted" || f === "dropped")) fates.push("dropped");
    else if (managerOnly(item.tool)) fates.push("step");
    else if (!refs.includes("step")) fates.push("kept");
    else if (item.tool === "agents_create") {
      const draft = await draftOf(db, workspaceId, { items, plugin }, item, draftInput);
      if (draft) drafts.set(i, draft);
      fates.push(draft ? "drafted" : "dropped");
    }
    // A step item may refer to kept ones, never the other way: what refers to it goes with it.
    else fates.push("step");
  }
  if (!fates.includes("step")) return { items, groups, step: [], drafted: [], dropped: [], notKept: [] };
  const keptAt = new Map<number, number>();
  const stepAt = new Map<number, number>();
  for (const [i, fate] of fates.entries()) {
    if (fate === "kept" || fate === "drafted") keptAt.set(i, keptAt.size);
    if (fate === "step") stepAt.set(i, stepAt.size);
  }
  const kept = [...keptAt.keys()].map((i) => {
    const item = drafts.get(i) ?? items[i]!;
    const renumber = (ref: Ref) => ({ ...ref, $item: keptAt.get(ref.$item)! });
    return {
      ...item,
      input: mapRefs(item.input, renumber),
      ...(item.toolPermissions
        ? { toolPermissions: item.toolPermissions.map((p) => ({ ...p, toolId: typeof p.toolId === "string" ? p.toolId : keptAt.get(p.toolId.$item)! })) }
        : {}),
    } as ProposalItem;
  });
  const step = [...stepAt.keys()].map((i) => {
    const { current } = (items[i]!.shown ?? {}) as Pick<ManagerStep["items"][number], "current">;
    return {
      tool: items[i]!.tool,
      input: mapRefs(items[i]!.input, (ref) => (stepAt.has(ref.$item) ? { ...ref, $item: stepAt.get(ref.$item)! } : { $kept: keptAt.get(ref.$item)! })),
      ...(current ? { current } : {}),
      ...(items[i]!.overHold ? { overHold: items[i]!.overHold } : {}),
    };
  });
  const regrouped = groups?.map((g) => ({ ...g, items: g.items.flatMap((n) => (keptAt.has(n) ? [keptAt.get(n)!] : [])) })).filter((g) => g.items.length > 0);
  return {
    items: kept,
    groups: regrouped?.length ? regrouped : undefined,
    step,
    drafted: [...drafts.values()].map((d) => String((d.input as { name: unknown }).name)),
    dropped: fates.flatMap((f, i) => (f === "dropped" ? [items[i]!.tool] : [])),
    notKept: [...drafts.values()].flatMap((d) => {
      const { notKept } = (d.shown ?? {}) as { notKept?: string[] };
      return notKept ? [{ agent: String((d.input as { name: unknown }).name), fields: notKept }] : [];
    }),
  };
}

/**
 * An `agents_create` item as the `agents_draft` item that keeps it for later, in the setup's plugin: its tools by catalog id
 * (`catalog:<id>`) or name, its tables by name, parsed by `agents_draft`'s own input (`draftInput`). Null when it can't be
 * one: the Job can't draft, or its input is refused. What it can't hold (`shown.notKept`) is said to the agent and on the card.
 */
async function draftOf(
  db: Db,
  workspaceId: string,
  { items, plugin }: { items: ProposalItem[]; plugin: string | undefined },
  item: ProposalItem,
  draftInput: z.ZodType | undefined,
): Promise<ProposalItem | null> {
  const input = item.input as Record<string, unknown>;
  const [harness] = await db
    .select({ type: harnesses.type })
    .from(harnesses)
    .where(and(eq(harnesses.id, String(input.harnessId)), eq(harnesses.workspaceId, workspaceId)));
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const toolIds = Array.isArray(input.toolIds) ? input.toolIds : [];
  const toolRows = ids(toolIds).length
    ? await db
        .select({ id: toolsTable.id, name: toolsTable.name, catalogId: toolsTable.catalogId })
        .from(toolsTable)
        // Every member reads a draft: an account not everyone may use isn't named in it.
        .where(and(inArray(toolsTable.id, ids(toolIds)), eq(toolsTable.workspaceId, workspaceId), everyone("account")))
    : [];
  const toolName = (t: unknown) => {
    if (isRef(t)) {
      const made = items[t.$item]!.input as Record<string, unknown>;
      return typeof made.catalogId === "string" ? `catalog:${made.catalogId}` : String(made.name);
    }
    const row = toolRows.find((r) => r.id === t);
    return row ? (row.catalogId ? `catalog:${row.catalogId}` : row.name) : null;
  };
  const dataTables = input.dataTables;
  const tableRows =
    Array.isArray(dataTables) && ids(dataTables).length
      ? await db
          .select({ ...tableMark, name: tables.name })
          .from(tables)
          .where(and(inArray(tables.id, ids(dataTables)), eq(tables.workspaceId, workspaceId)))
      : [];
  // Every member reads a draft: a table only managers open isn't named in it.
  const tableName = (t: unknown) =>
    isRef(t) ? String((items[t.$item]!.input as { name?: unknown }).name) : (tableRows.find((r) => r.id === t && inScope("all", r))?.name ?? null);
  if (!draftInput) return null;
  const draft = draftInput.safeParse({
    plugin: plugin ?? input.name,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.bundles !== undefined ? { bundles: input.bundles } : {}),
    ...(input.selfLearning !== undefined ? { selfLearning: input.selfLearning } : {}),
    ...(input.consultMode !== undefined ? { consultMode: input.consultMode } : {}),
    ...(input.escalateMode !== undefined ? { escalateMode: input.escalateMode } : {}),
    ...(input.preferAgents !== undefined ? { preferAgents: input.preferAgents } : {}),
    harness: harness?.type === "cloud" ? "cloud" : "cli",
    systemPrompt: input.systemPrompt,
    tools: toolIds.map(toolName).filter((n): n is string => n !== null),
    ...(dataTables === undefined ? {} : { tables: Array.isArray(dataTables) ? dataTables.map(tableName).filter((n): n is string => n !== null) : "all" }),
  });
  if (!draft.success) return null;
  const given = (v: unknown) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0);
  const notKept = Object.keys(input).filter((key) => !DRAFT_KEEPS.has(key) && given(input[key]));
  return { tool: "agents_draft", input: draft.data, ...(notKept.length ? { shown: { notKept } } : {}) };
}
