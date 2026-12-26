import type { FieldSchema } from "@dispand/domain/data/fields";
import type { RowQuery } from "@dispand/domain/data/query";
import { onlineManager, useQueries, useQueryClient } from "@tanstack/react-query";
import { useId, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import type { formatters } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { summaryKey } from "./row-writes.ts";

export const MEASURES = ["sum", "average", "min", "max"] as const;
export type Measure = (typeof MEASURES)[number];

/** What a person totals in a table, by field, kept in their browser: under their id, since a browser may be shared. */
type Choices = Record<string, Measure>;

/** Changes from elsewhere refresh a table's totals at most this often. */
export const REFRESH_MS = 10_000;

/** The most decimals every browser's `Intl` takes. */
const MAX_DECIMALS = 20;

/** A summary's figure in the page's language, null when there is none: an average shows two more decimals than the values have. */
export const figureText = (decimal: ReturnType<typeof formatters>["decimal"], op: string, { value, decimals }: { value: string | null; decimals: number }) =>
  value === null ? null : decimal(value, { maximumFractionDigits: Math.min(decimals + (op === "average" ? 2 : 0), MAX_DECIMALS) });

/** The read of a summary. Shown again, the tab asks for what failed; what changed meanwhile, `useTableWatch` reads. */
export const summaryQuery = (input: Parameters<typeof orpc.rows.summary.queryOptions>[0]["input"]) => ({
  ...orpc.rows.summary.queryOptions({ input }),
  refetchOnWindowFocus: (query: { state: { status: string } }) => query.state.status === "error",
});

export const useOnline = () =>
  useSyncExternalStore(
    (changed) => onlineManager.subscribe(changed),
    () => onlineManager.isOnline(),
    () => true,
  );

function readChoices(key: string): Choices {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(Object.entries(stored ?? {}).filter((entry): entry is [string, Measure] => MEASURES.includes(entry[1] as Measure)));
  } catch {
    // Storage unavailable, or not what this page wrote: nothing is chosen.
    return {};
  }
}

function useChoices(personId: string, tableId: string) {
  const key = `dispand.totals.${personId}.${tableId}`;
  const [held, setHeld] = useState(() => ({ key, choices: readChoices(key) }));
  if (held.key !== key) setHeld({ key, choices: readChoices(key) });
  const choose = (fieldId: string, measure: Measure | null) => {
    const { [fieldId]: _was, ...others } = held.choices;
    const choices = measure ? { ...others, [fieldId]: measure } : others;
    setHeld({ key, choices });
    try {
      localStorage.setItem(key, JSON.stringify(choices));
    } catch {
      // Storage unavailable: the choice lasts until the page is left.
    }
  };
  return { choices: held.choices, choose };
}

/** A column's total: what was chosen, and its figure (`value` null when no row has a number) once known. */
export type Total = { measure: Measure; figure?: { value: string | null; decimals: number }; loading: boolean; failed: boolean };

/** The totals of the table's number columns, over every row `filters` keep, and the one line that says why some are missing or old. */
export function useTotals(personId: string, tableId: string, fields: FieldSchema[], filters: RowQuery["filters"]) {
  const { t } = useTranslation("data");
  const queryClient = useQueryClient();
  const noticeId = useId();
  const { choices, choose } = useChoices(personId, tableId);
  const online = useOnline();
  const chosen = fields.filter((f) => f.type === "number" && choices[f.id]);
  const queries = useQueries({
    queries: chosen.map((f) => summaryQuery({ tableId, query: { filters }, measure: { op: choices[f.id]!, fieldId: f.id } })),
  });
  useTableWatch(tableId, () => void queryClient.invalidateQueries({ queryKey: summaryKey(tableId) }), { every: REFRESH_MS });

  const totals = new Map<string, Total>(
    chosen.map((f, i) => {
      const { data, isPending, isError } = queries[i]!;
      return [f.id, { measure: choices[f.id]!, figure: data, loading: isPending && online, failed: isError || (isPending && !online) }];
    }),
  );
  const missing = queries.filter((q) => q.isError && !q.data).map((q) => q.error);
  // Of the refreshes that failed, the first the server gave a reason for.
  const refused = queries.map((q) => refusal(q.error, "")).find(Boolean);
  const tooSlow = missing.find((e) => (e as { data?: { key?: unknown } }).data?.key === "data.summary.tooSlow");
  // `announced`: a person waits for a figure they never had; one that only grew old is said without interrupting.
  let notice: { text: string; announced: boolean } | null = null;
  if (chosen.length > 0 && !online) notice = { text: t("summary.offline"), announced: false };
  else if (tooSlow) notice = { text: tooSlow.message, announced: true };
  else if (missing.length > 0) notice = { text: t("summary.failed"), announced: true };
  else if (queries.some((q) => q.isError)) notice = { text: refused ?? t("summary.stale"), announced: false };
  return { offered: fields.some((f) => f.type === "number"), totals, choose, notice, noticeId };
}
export type Totals = ReturnType<typeof useTotals>;
