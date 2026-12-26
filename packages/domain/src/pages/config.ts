import { z } from "zod";
import { GroupBy, Measure, RowQuery, Sort } from "../data/query.ts";

// Pure: imported by the web widgets too (`@dispand/domain/pages/config`).

/** The most fields a Grid or Table widget shows. */
export const MAX_WIDGET_FIELDS = 20;

const FieldIds = z.array(z.string().max(64)).min(1).max(MAX_WIDGET_FIELDS);

/** A Grid widget: cards showing these fields (the first is the title), with a cover image. */
export const GridConfig = z.object({ fieldIds: FieldIds, coverFieldId: z.string().max(64).optional() });
export type GridConfig = z.infer<typeof GridConfig>;

/** A Table widget: these columns, in the default order `sort` gives. */
export const TableConfig = z.object({ fieldIds: FieldIds, sort: Sort.optional() });
export type TableConfig = z.infer<typeof TableConfig>;

/** A Number widget: one figure over the rows its own filters keep. */
export const NumberConfig = RowQuery.pick({ filters: true }).extend({ measure: Measure });
export type NumberConfig = z.infer<typeof NumberConfig>;

/** A Chart widget: that figure for each group of the rows, as bars, or as a line over a date or the creation time. */
export const ChartConfig = NumberConfig.extend({ groupBy: GroupBy, showAs: z.enum(["bars", "line"]) });
export type ChartConfig = z.infer<typeof ChartConfig>;

export type WidgetConfig = GridConfig | TableConfig | NumberConfig | ChartConfig;
