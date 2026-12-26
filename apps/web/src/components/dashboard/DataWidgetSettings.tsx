import { useMutation } from "@tanstack/react-query";
import { Settings2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import type { ChartWidgetData, DataWidget, NumberWidgetData } from "../widgets/data-widget.tsx";
import { DataWidgetForm } from "./DataWidgetForm.tsx";
import { SummaryWidgetForm } from "./SummaryWidgetForm.tsx";

const TEXTS = { grid: "settings.text", table: "settings.text", number: "settings.textNumber", chart: "settings.textChart" } as const;

/** In edit mode, the button that changes what a widget over a table shows. */
export function DataWidgetSettings({ widget }: { widget: DataWidget | NumberWidgetData | ChartWidgetData }) {
  const { t } = useTranslation(["dashboard", "common"]);
  const [open, setOpen] = useState(false);
  const save = useMutation(orpc.widgets.update.mutationOptions({ onSuccess: () => setOpen(false) }));
  const form = { submitLabel: t("common:actions.save"), pending: save.isPending, error: save.error?.message };
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("settings.label", { title: widget.title })}
        className="rounded-full text-muted"
        onClick={() => setOpen(true)}
      >
        <Settings2 aria-hidden />
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) save.reset();
        }}
      >
        <DialogContent>
          <DialogTitle>{t("settings.title")}</DialogTitle>
          <DialogDescription>{t(TEXTS[widget.type])}</DialogDescription>
          {widget.type === "number" ? (
            <SummaryWidgetForm {...form} initial={widget} onSubmit={({ config }) => save.mutate({ id: widget.id, config })} />
          ) : widget.type === "chart" ? (
            <SummaryWidgetForm {...form} chart initial={widget} onSubmit={({ config }) => save.mutate({ id: widget.id, config })} />
          ) : (
            <DataWidgetForm {...form} kind={widget.type} initial={widget} onSubmit={({ config }) => save.mutate({ id: widget.id, config })} />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
