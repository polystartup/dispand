import { Plus } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { moveFocus } from "../../lib/move-focus.ts";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { extraOf } from "../access/KindNotes.tsx";
import { WidgetDeleted } from "../widgets/WidgetHeader.tsx";
import type { Widget } from "../widgets/WorkflowFormWidget.tsx";
import { AddWidgetSheet } from "./AddWidgetSheet.tsx";
import { Dashboard } from "./Dashboard.tsx";

/** A page: its header (its title and who has access, then Add widget and Edit for whoever may change it), and its widgets, or what to do when it has none. */
export function PageView({ page, heading }: { page: { id: string; edits: boolean; widgets: Widget[] }; heading: ReactNode }) {
  const { t } = useTranslation("dashboard");
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const widgets = page.widgets;
  const addButton = useRef<HTMLButtonElement>(null);
  const [deleted, setDeleted] = useState<{ id: string; title: string }>();
  /** Says it, and moves the focus from the deleted widget to the next one, or to Add widget once none is left (`moveFocus`). */
  const onDeleted = (widget: { id: string; title: string }) => {
    setDeleted(widget);
    const at = widgets.findIndex((w) => w.id === widget.id);
    const next = widgets[at + 1] ?? widgets[at - 1];
    const section = next && document.querySelector<HTMLElement>(`#widget-${CSS.escape(next.id)} > section`);
    moveFocus(section ?? addButton.current, document.getElementById(`widget-${widget.id}`));
  };
  return (
    <>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 space-y-2">
          {heading}
          <ItemAccess item={{ kind: "page", id: page.id }} extraOf={extraOf} />
        </div>
        {page.edits && (
          <div className="flex gap-2">
            <Button ref={addButton} variant="outline" onClick={() => setAdding(true)}>
              <Plus aria-hidden />
              {t("page.addWidget")}
            </Button>
            {widgets.length > 0 && (
              <Button variant={editing ? "default" : "outline"} onClick={() => setEditing((e) => !e)}>
                {editing ? t("page.done") : t("page.edit")}
              </Button>
            )}
          </div>
        )}
      </header>
      {widgets.length === 0 ? (
        <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
          <p className="text-[17px] font-medium">{t("page.emptyTitle")}</p>
          {page.edits && <p className="mt-1 max-w-sm text-[14px] text-muted">{t("page.emptyText")}</p>}
        </div>
      ) : (
        <WidgetDeleted value={onDeleted}>
          <Dashboard pageId={page.id} widgets={widgets} editing={page.edits && editing} />
        </WidgetDeleted>
      )}
      <p role="status" className="sr-only">
        {deleted && <span key={deleted.id}>{t("widget.deleted", { title: deleted.title })}</span>}
      </p>
      {adding && <AddWidgetSheet pageId={page.id} onClose={() => setAdding(false)} />}
    </>
  );
}
