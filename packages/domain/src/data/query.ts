import { z } from "zod";
import { type Message, say } from "../messages/index.ts";
import { StorableText } from "../text.ts";
import { type Cell, type FieldSchema, type FieldType, parseCellText } from "./fields.ts";

// Sort and filter of a table's rows: what each field type can be filtered by, and the checks a
// query passes before it becomes SQL (`rows.ts`). Pure, so the web app builds the same queries.

const TEXT_OPS = ["contains", "not-contains", "is", "is-not", "empty", "not-empty"] as const;

export const FILTER_OPS = {
  text: TEXT_OPS,
  "long-text": TEXT_OPS,
  url: TEXT_OPS,
  number: ["=", "!=", "<", "<=", ">", ">=", "empty", "not-empty"],
  checkbox: ["checked", "unchecked"],
  date: ["is", "before", "after", "empty", "not-empty"],
  "single-select": ["is", "is-not", "empty", "not-empty"],
  attachment: ["empty", "not-empty"],
  reference: ["is", "is-not", "empty", "not-empty"],
} as const satisfies Record<FieldType, readonly string[]>;

export type FilterOp = (typeof FILTER_OPS)[FieldType][number];

/** Every op of every type. */
export const FILTER_OP_NAMES = [...new Set(Object.values(FILTER_OPS).flat())] as [FilterOp, ...FilterOp[]];
const NO_VALUE: ReadonlySet<FilterOp> = new Set(["empty", "not-empty", "checked", "unchecked"]);

/** Whether the op compares with a value (`empty`, `checked`... don't). */
export const takesValue = (op: FilterOp) => !NO_VALUE.has(op);

// `fieldId`: an agent may give a name (`platform/field-names.ts`), so as long as a name may be.
export const Filter = z.object({ fieldId: z.string().max(100), op: z.enum(FILTER_OP_NAMES), value: StorableText(10_000).optional() });
export type Filter = z.infer<typeof Filter>;
export const Sort = z.object({ fieldId: z.string().max(100), dir: z.enum(["asc", "desc"]) });
export type Sort = z.infer<typeof Sort>;
export const RowQuery = z.object({ filters: z.array(Filter).max(20).default([]), sort: z.array(Sort).max(3).default([]) });
export type RowQuery = z.infer<typeof RowQuery>;
/** What a summary works out over the rows its filters keep: how many, or one figure of a number field. */
export const Measure = z.union([
  z.object({ op: z.literal("count") }),
  // `fieldId`: an agent may give a name, as in a filter.
  z.object({ op: z.enum(["sum", "average", "min", "max"]), fieldId: z.string().max(100) }),
]);
export type Measure = z.infer<typeof Measure>;
const Step = z.enum(["day", "week", "month"]).default("day");
/** What a summary splits its rows by: a field, or when they were created. */
export const GroupBy = z.union([
  z.object({ fieldId: z.string().max(100), step: Step.describe("For a date field; a week starts on Monday") }),
  z.object({ createdAt: z.literal(true).describe("When the rows were created, in the workspace's time zone"), step: Step }),
]);
export type GroupBy = z.infer<typeof GroupBy>;
/** The most groups a summary gives: those with the most rows. */
export const MAX_GROUPS = 200;
/** The types of field rows are grouped by. */
export const GROUPABLE: readonly FieldType[] = ["single-select", "checkbox", "reference", "date"];

/**
 * The filter's value as a cell of its field. `contains` and `not-contains` take any text (a part
 * of a URL isn't a URL); every other op parses the value with the field's rules.
 */
export function filterValue(field: FieldSchema, filter: Filter): { ok: true; value: Cell } | { ok: false; reason: Message } {
  const text = filter.value ?? "";
  if (filter.op === "contains" || filter.op === "not-contains") {
    return { ok: true, value: text.trim() === "" ? null : text };
  }
  return parseCellText(field, text);
}

/** Why the query can't run on these fields, for the owner; null when it can. */
export function queryProblem(query: RowQuery, fields: FieldSchema[]): Message | null {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const gone = say("data.query.fieldGone");
  for (const filter of query.filters) {
    const field = byId.get(filter.fieldId);
    if (!field) return gone;
    if (!(FILTER_OPS[field.type] as readonly FilterOp[]).includes(filter.op)) return say("data.query.notFilterable", { field: field.name, op: filter.op });
    if (!takesValue(filter.op)) continue;
    const parsed = filterValue(field, filter);
    if (!parsed.ok) return parsed.reason;
    if (parsed.value === null) return say("data.query.valueNeeded", { field: field.name });
  }
  for (const sort of query.sort) {
    const field = byId.get(sort.fieldId);
    if (!field) return gone;
    if (field.type === "attachment") return say("data.query.notSortable", { field: field.name });
  }
  return null;
}

/** Why a summary of these rows can't be worked out on these fields; null when it can. */
export function summaryProblem(filters: Filter[], measure: Measure, fields: FieldSchema[], groupBy?: GroupBy): Message | null {
  const problem = queryProblem({ filters, sort: [] }, fields);
  if (problem) return problem;
  if (measure.op !== "count") {
    const field = fields.find((f) => f.id === measure.fieldId);
    if (!field) return say("data.field.notFound");
    if (field.type !== "number") return say("data.summary.notNumber", { field: field.name });
  }
  if (!groupBy || "createdAt" in groupBy) return null;
  const grouped = fields.find((f) => f.id === groupBy.fieldId);
  if (!grouped) return say("data.field.notFound");
  return GROUPABLE.includes(grouped.type) ? null : say("data.summary.notGroupable", { field: grouped.name });
}
