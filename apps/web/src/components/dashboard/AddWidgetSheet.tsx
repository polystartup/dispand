import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChartColumn, ChevronLeft, Hash, LayoutGrid, Table2, Workflow } from "lucide-react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { orpc } from "../../lib/api.ts";
import { DataWidgetForm } from "./DataWidgetForm.tsx";
import { SummaryWidgetForm } from "./SummaryWidgetForm.tsx";

type Props = { pageId: string; onClose: () => void };

const row = "flex items-center gap-3 rounded-xl px-3 py-3 text-left text-[15px] transition hover:bg-hover disabled:opacity-50";
const icon = "grid size-8 place-items-center rounded-lg bg-hover text-muted";
const kinds = [
  { kind: "grid", Icon: LayoutGrid, name: "add.grid", pick: "add.pickGrid" },
  { kind: "table", Icon: Table2, name: "add.table", pick: "add.pickTable" },
  { kind: "number", Icon: Hash, name: "add.number", pick: "add.pickNumber" },
  { kind: "chart", Icon: ChartColumn, name: "add.chart", pick: "add.pickChart" },
] as const;
const section = "px-3 pt-2 text-[12px] font-medium uppercase tracking-wide text-muted";

/** Picks what to add to the page: a form for each manual workflow, the rows of a table as a Grid or a Table, or one figure or a chart worked out from them. Mount it only while open. */
export function AddWidgetSheet({ pageId, onClose }: Props) {
  const { t } = useTranslation("dashboard");
  const workflows = useQuery(orpc.workflows.list.queryOptions());
  const tables = useQuery(orpc.tables.list.queryOptions());
  const [data, setData] = useState<(typeof kinds)[number]["kind"] | null>(null);
  const create = useMutation(orpc.widgets.create.mutationOptions({ onSuccess: onClose }));
  const form = { submitLabel: t("add.title"), pending: create.isPending, error: create.error?.message };
  // Every workflow has a manual trigger for now.
  const manual = workflows.data ?? [];
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-md">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{t("add.title")}</SheetTitle>
          <SheetDescription>{t(kinds.find(({ kind }) => kind === data)?.pick ?? "add.pick")}</SheetDescription>
        </SheetHeader>
        {data ? (
          <div className="grid gap-3 px-6 pb-6">
            <button
              type="button"
              onClick={() => setData(null)}
              className="inline-flex min-h-11 items-center gap-1 justify-self-start text-[13px] text-muted hover:text-fg"
            >
              <ChevronLeft size={14} aria-hidden /> {t("add.back")}
            </button>
            {data === "number" ? (
              <SummaryWidgetForm {...form} onSubmit={({ tableId, title, config }) => create.mutate({ pageId, type: "number", tableId, title, config })} />
            ) : data === "chart" ? (
              <SummaryWidgetForm {...form} chart onSubmit={({ tableId, title, config }) => create.mutate({ pageId, type: "chart", tableId, title, config })} />
            ) : (
              <DataWidgetForm
                {...form}
                kind={data}
                onSubmit={({ tableId, config }) =>
                  create.mutate(
                    data === "grid"
                      ? { pageId, type: "grid", tableId, config: { fieldIds: config.fieldIds, coverFieldId: config.coverFieldId } }
                      : { pageId, type: "table", tableId, config: { fieldIds: config.fieldIds, sort: config.sort } },
                  )
                }
              />
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2 px-6 pb-6">
            <h3 className={section}>{t("add.workflows")}</h3>
            {manual.map((w) => (
              <button
                key={w.id}
                type="button"
                disabled={create.isPending}
                onClick={() => create.mutate({ pageId, type: "workflow-form", workflowId: w.id })}
                className={row}
              >
                <span aria-hidden className={icon}>
                  <Workflow size={16} />
                </span>
                {t("add.workflow", { name: w.name })}
              </button>
            ))}
            {workflows.data?.length === 0 && (
              <div className="rounded-xl px-3 py-3">
                <button type="button" disabled className="flex items-center gap-3 text-left text-[15px] opacity-50">
                  <span aria-hidden className={icon}>
                    <Workflow size={16} />
                  </span>
                  {t("add.workflowForm")}
                </button>
                <p className="mt-2 text-[13px] text-muted">
                  <Trans
                    t={t}
                    i18nKey="add.noWorkflows"
                    components={{ go: <Link to="/settings/workflows" className="text-accent hover:underline" onClick={onClose} /> }}
                  />
                </p>
              </div>
            )}
            {workflows.error && !workflows.data && (
              <p role="alert" className="text-[13px] text-danger">
                {t("add.workflowsFailed")}
              </p>
            )}
            <h3 className={`${section} mt-4`}>{t("add.data")}</h3>
            {kinds.map(({ kind, Icon, name }) => (
              <button key={kind} type="button" disabled={!tables.data?.length} onClick={() => setData(kind)} className={row}>
                <span aria-hidden className={icon}>
                  <Icon size={16} />
                </span>
                {t(name)}
              </button>
            ))}
            {tables.data?.length === 0 && (
              <p className="px-3 text-[13px] text-muted">
                <Trans
                  t={t}
                  i18nKey="add.noTables"
                  components={{ go: <Link to="/settings/data" className="text-accent hover:underline" onClick={onClose} /> }}
                />
              </p>
            )}
            {tables.error && !tables.data && (
              <p role="alert" className="text-[13px] text-danger">
                {t("add.tablesFailed")}
              </p>
            )}
            {create.error && (
              <p role="alert" className="text-[13px] text-danger">
                {create.error.message}
              </p>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
