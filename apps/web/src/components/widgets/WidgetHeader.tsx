import { useMutation, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";

/** Tells the page that a widget was deleted: its own header is gone by then. */
export const WidgetDeleted = createContext<(widget: { id: string; title: string }) => void>(() => {});

/** The title of a widget; in edit mode it renames the widget, deletes it, and carries `extra`. */
export function WidgetHeader({ widget, editing, extra }: { widget: { id: string; title: string }; editing: boolean; extra?: ReactNode }) {
  const { t } = useTranslation("dashboard");
  const queryClient = useQueryClient();
  const deleted = useContext(WidgetDeleted);
  const [title, setTitle] = useState(widget.title);
  // A rename made elsewhere reaches the field.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setTitle(widget.title), [widget.title]);
  // A refusal can leave the page changed, so it is read again then too.
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.pages.key() });
  const rename = useMutation(orpc.widgets.update.mutationOptions({ onError: refresh }));
  const remove = useMutation(orpc.widgets.delete.mutationOptions({ onError: refresh, onSuccess: () => deleted(widget) }));
  const save = () => {
    const next = title.trim();
    if (!next) setTitle(widget.title);
    else if (next !== widget.title) rename.mutate({ id: widget.id, title: next });
  };
  return (
    <>
      <header className={cn("flex items-center gap-2 px-5 pb-2 pt-4", editing && "widget-drag cursor-grab")}>
        {editing ? (
          <Input
            aria-label={t("widget.titleLabel")}
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            className="h-8 flex-1 text-[15px] font-semibold"
          />
        ) : (
          <h2 className="flex-1 truncate text-[17px] font-semibold tracking-tight">{widget.title}</h2>
        )}
        {editing && extra}
        {editing && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("widget.delete", { title: widget.title })}
            className="rounded-full text-muted"
            disabled={remove.isPending}
            onClick={() => remove.mutate({ id: widget.id })}
          >
            <X aria-hidden />
          </Button>
        )}
      </header>
      {(remove.error || rename.error) && (
        <p role="alert" className="px-5 pb-2 text-[13px] text-danger">
          {remove.error ? refusal(remove.error, t("widget.deleteFailed")) : refusal(rename.error, t("widget.renameFailed"))}
        </p>
      )}
    </>
  );
}
