import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import type { GroupBy } from "@dispand/domain/data/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { isNotFound, refusal } from "../../lib/refusal.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { REFRESH_MS, summaryQuery, useOnline } from "../data/use-totals.ts";
import type { ChartWidgetData, NumberWidgetData } from "./data-widget.tsx";

const SLOW_MS = 3000;
/** The key of a group of dates: its first day. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What a widget over `rows.summary` works out, kept current, and its table's fields once known.
 * `gone`: what its settings name and no longer exists, in words; `late`: why what it shows may be old;
 * `tableFailed`: its fields could not be read.
 */
export function useSummaryWidget({ tableId, config }: NumberWidgetData | ChartWidgetData) {
  const { t } = useTranslation(["dashboard", "data"]);
  const { filters, measure } = config;
  const groupBy: GroupBy | undefined = "groupBy" in config ? config.groupBy : undefined;
  const queryClient = useQueryClient();
  const online = useOnline();
  const hidden = tableId === HIDDEN_TABLE;
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: tableId } }), enabled: !hidden });
  // Refused: the page is read again, for the table and the title this person may still read.
  const refused = isNotFound(table.error);
  useEffect(() => {
    if (refused) void queryClient.invalidateQueries({ queryKey: orpc.pages.get.key() });
  }, [refused, queryClient]);
  const fields = table.data?.fields;
  const has = (id: string) => !fields || fields.some((f) => f.id === id);

  let gone: string | undefined;
  if (hidden) gone = t("page.managersOnly");
  else if (refused) gone = t("widget.tableGone");
  else if (measure.op !== "count" && !has(measure.fieldId)) gone = t("widget.measureGone");
  else if (groupBy && "fieldId" in groupBy && !has(groupBy.fieldId)) gone = t("widget.groupGone");
  else if (!filters.every((f) => has(f.fieldId))) gone = t("widget.filterGone");

  const query = summaryQuery({ tableId, query: { filters }, measure, ...(groupBy && { groupBy }) });
  const summary = useQuery({ ...query, enabled: !gone });
  useTableWatch(
    tableId,
    () => {
      // This figure alone: each widget of the table reads its own.
      void queryClient.invalidateQueries({ queryKey: query.queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.tables.get.key({ input: { id: tableId } }) });
    },
    { every: REFRESH_MS },
  );

  const { error, isError } = summary;
  // Its grouping field was just made a date, and the groups read before aren't: they wait for their own read.
  const dated = !!groupBy && (!("fieldId" in groupBy) || fields?.some((f) => f.id === groupBy.fieldId && f.type === "date"));
  const old = dated && summary.data?.groups?.some(({ key }) => key !== null && !DAY.test(key));
  const data = old ? undefined : summary.data;
  let late: string | undefined;
  if (!online) late = t("data:summary.offline");
  else if (data && isError) late = refusal(error, t("data:summary.stale"));
  const measured = measure.op === "count" ? undefined : fields?.find((f) => f.id === measure.fieldId)?.name;
  return {
    fields,
    tableFailed: !fields && table.isError,
    gone,
    data,
    failure: isError && !data ? error : null,
    retry: () => void summary.refetch(),
    loading: !data && !isError && online,
    late,
    measured,
  };
}

/** Mounted while a figure is awaited: says so once that takes long. */
export function Slow() {
  const { t } = useTranslation("data");
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <p>{t("summary.slow")}</p> : null;
}
