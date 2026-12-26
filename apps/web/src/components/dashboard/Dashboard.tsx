import "react-grid-layout/css/styles.css";
import { type Breakpoint, GRID } from "@dispand/domain/pages/layout";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CatchBoundary } from "@tanstack/react-router";
import { lazy, Suspense, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getBreakpointFromWidth, GridLayout, type Layout, useContainerWidth } from "react-grid-layout";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { loadPart } from "../../lib/chunk-reload.ts";
import { ChartLoading, DataWidgetFrame } from "../widgets/data-widget.tsx";
import { GridWidget } from "../widgets/GridWidget.tsx";
import { NumberWidget } from "../widgets/NumberWidget.tsx";
import { TableWidget } from "../widgets/TableWidget.tsx";
import { TriggerWidget } from "../widgets/TriggerWidget.tsx";
import { type Widget, WorkflowFormWidget } from "../widgets/WorkflowFormWidget.tsx";

// The chart and its library arrive with the first chart, not with every page of widgets.
const ChartWidget = lazy(() => loadPart(() => import("../widgets/ChartWidget.tsx").then((m) => ({ default: m.ChartWidget }))));

type Props = { pageId: string; widgets: Widget[]; editing: boolean };

const same = (a: Layout, b: Layout) =>
  a.every((item) => {
    const pos = b.find((x) => x.i === item.i);
    return pos && pos.x === item.x && pos.y === item.y && pos.w === item.w && pos.h === item.h;
  });

/** The page's widgets on a responsive grid; in edit mode they move and resize, and each breakpoint's layout is saved. */
export function Dashboard({ pageId, widgets, editing }: Props) {
  const { t } = useTranslation("dashboard");
  const { width, containerRef, mounted } = useContainerWidth();
  const queryClient = useQueryClient();
  const saveKey = orpc.widgets.saveLayout.mutationKey();
  const save = useMutation(
    orpc.widgets.saveLayout.mutationOptions({
      // One save at a time, in order: a later layout is never overwritten by an earlier one.
      scope: { id: `saveLayout:${pageId}` },
      // A save that failed: the positions go back to the saved ones (the refetch below), and the
      // owner is told, instead of keeping an arrangement that would vanish on reload.
      onError: () => setMoved({}),
      // Refetch once the last queued save is done (this one still counts as running here).
      onSettled: () => {
        if (queryClient.isMutating({ mutationKey: saveKey }) <= 1) void queryClient.invalidateQueries({ queryKey: orpc.pages.key() });
      },
    }),
  );
  // Positions the owner set in this visit win over what the server last sent: a refetch can't snap a widget back.
  const [moved, setMoved] = useState<Partial<Record<Breakpoint, Layout>>>({});
  const bp = getBreakpointFromWidth(GRID.breakpoints, width);
  const layout = useMemo<Layout>(
    () =>
      widgets.map((w) => {
        const pos = moved[bp]?.find((item) => item.i === w.id) ?? w.layout[bp];
        return { i: w.id, x: pos.x, y: pos.y, w: pos.w, h: pos.h, minW: 1, minH: 3 };
      }),
    [widgets, moved, bp],
  );
  const keep = (next: Layout) => {
    if (same(next, layout)) return;
    const changed = { [bp]: next.map(({ i, x, y, w, h }) => ({ i, x, y, w, h })) };
    setMoved((m) => ({ ...m, ...changed }));
    save.mutate({ pageId, layouts: changed });
  };

  return (
    <div ref={containerRef} className="-mx-2.5">
      {save.isError && (
        <p role="alert" className="mx-2.5 mb-3 text-[14px] text-danger">
          {t("page.layoutFailed")}
        </p>
      )}
      {mounted && (
        // Not the library's `Responsive`: it and its grid each copy the other's layout, and two quick changes of
        // breakpoint make them swap two layouts endlessly. For the same reason, no `onLayoutChange`: only a person moves widgets.
        <GridLayout
          width={width}
          layout={layout}
          gridConfig={{ cols: GRID.cols[bp], rowHeight: 44, margin: [20, 20], containerPadding: [10, 0] }}
          dragConfig={{ enabled: editing, handle: ".widget-drag", cancel: "input,button,textarea" }}
          resizeConfig={{ enabled: editing, handles: ["se"] }}
          className={editing ? "dashboard-editing" : undefined}
          onDragStop={keep}
          onResizeStop={keep}
        >
          {widgets.map((w) => (
            <div key={w.id} id={`widget-${w.id}`}>
              {/* One widget's render error shows in its own box, not as a blank page. */}
              <CatchBoundary getResetKey={() => w.id} errorComponent={WidgetFailed}>
                {w.type === "grid" ? (
                  <GridWidget widget={w} editing={editing} />
                ) : w.type === "table" ? (
                  <TableWidget widget={w} editing={editing} />
                ) : w.type === "number" ? (
                  <NumberWidget widget={w} editing={editing} />
                ) : w.type === "chart" ? (
                  <Suspense
                    fallback={
                      <DataWidgetFrame widget={w} editing={editing}>
                        <ChartLoading />
                      </DataWidgetFrame>
                    }
                  >
                    <ChartWidget widget={w} editing={editing} />
                  </Suspense>
                ) : w.type === "trigger-form" ? (
                  <TriggerWidget widget={w} editing={editing} />
                ) : (
                  <WorkflowFormWidget widget={w} editing={editing} />
                )}
              </CatchBoundary>
            </div>
          ))}
        </GridLayout>
      )}
    </div>
  );
}

// A named component, not an inline one: a new type on every render would remount it and drop focus from its button.
function WidgetFailed({ reset }: { reset: () => void }) {
  const { t } = useTranslation(["dashboard", "common"]);
  return (
    <div role="alert" className="grid h-full place-items-center rounded-2xl bg-surface p-4 text-center text-[14px] text-muted shadow-card">
      <div>
        <p>{t("dashboard:widgetFailed")}</p>
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={reset}>
          {t("common:routeError.retry")}
        </Button>
      </div>
    </div>
  );
}
