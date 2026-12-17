import { Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { Widget } from "../widgets/WorkflowFormWidget.tsx";
import { AddWidgetSheet } from "./AddWidgetSheet.tsx";
import { Dashboard } from "./Dashboard.tsx";

/** A page: its header (its title, then Add widget and Edit), and its widgets, or what to do when it has none. */
export function PageView({ page, heading }: { page: { id: string; widgets: Widget[] }; heading: ReactNode }) {
  const { t } = useTranslation("dashboard");
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const widgets = page.widgets;
  return (
    <>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">{heading}</div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            {t("page.addWidget")}
          </Button>
          {widgets.length > 0 && (
            <Button variant={editing ? "default" : "outline"} onClick={() => setEditing((e) => !e)}>
              {editing ? t("page.done") : t("page.edit")}
            </Button>
          )}
        </div>
      </header>
      {widgets.length === 0 ? (
        <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
          <p className="text-[17px] font-medium">{t("page.emptyTitle")}</p>
          <p className="mt-1 max-w-sm text-[14px] text-muted">{t("page.emptyText")}</p>
        </div>
      ) : (
        <Dashboard pageId={page.id} widgets={widgets} editing={editing} />
      )}
      {adding && <AddWidgetSheet pageId={page.id} onClose={() => setAdding(false)} />}
    </>
  );
}
