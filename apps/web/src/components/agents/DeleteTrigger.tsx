import { useMutation, useQuery } from "@tanstack/react-query";
import { useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import type { Trigger } from "./TriggerList.tsx";

/**
 * Asks before a trigger is deleted: its saved name, the forms on pages that go with it (counted across the workspace,
 * never whose pages), the built pages that start it, and turning it off instead while it is on. Cancel comes first and has the focus.
 */
export function DeleteTrigger({
  trigger,
  opener,
  onCancel,
  onDone,
}: {
  /** Someone's private one, to who manages the workspace: `name` says whose, and it is never offered to be turned off (`enabled` false). */
  trigger: Pick<Trigger, "id" | "name" | "enabled"> & Partial<Pick<Trigger, "heldAt" | "waiting">>;
  /** The button that opened it, which gets the focus back once it closes. */
  opener: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation("agents");
  const [open, setOpen] = useState(true);
  // Read again at each opening (no cache kept once it closes): delete waits for a count of now.
  const forms = useQuery({ ...orpc.triggers.forms.queryOptions({ input: { id: trigger.id } }), gcTime: 0 });
  const remove = useMutation(orpc.triggers.delete.mutationOptions({ onSuccess: onDone }));
  // Only the switch: whatever else is typed in the sheet isn't saved.
  const turnOff = useMutation(orpc.triggers.update.mutationOptions({ onSuccess: onDone }));
  const busy = remove.isPending || turnOff.isPending;
  const error = remove.error?.message ?? turnOff.error?.message;
  const waiting = trigger.heldAt && trigger.enabled ? (trigger.waiting ?? 0) : undefined;
  return (
    // Kept open while a request is under way, so what it answers is shown here.
    <Dialog open={open} onOpenChange={(next) => !next && !busy && setOpen(false)}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
          onCancel();
        }}
      >
        <DialogTitle>{t("deleteTrigger.title", { name: trigger.name })}</DialogTitle>
        <DialogDescription>{t("deleteTrigger.text")}</DialogDescription>
        {forms.isPending ? (
          <p className="text-[14px] text-muted">{t("deleteTrigger.counting")}</p>
        ) : forms.error ? (
          <p className="text-[14px] text-danger">{t("deleteTrigger.countFailed")}</p>
        ) : (
          <>
            {forms.data.forms > 0 && (
              <p className="text-[14px] text-danger">
                {t("deleteTrigger.forms", { count: forms.data.forms })}
                {forms.data.others > 0 && <> {t("deleteTrigger.others", { count: forms.data.others })}</>}
              </p>
            )}
            {forms.data.built > 0 && <p className="text-[14px] text-danger">{t("deleteTrigger.built", { count: forms.data.built })}</p>}
          </>
        )}
        {!!waiting && <p className="text-[14px] text-danger">{t("deleteTrigger.waiting", { count: waiting })}</p>}
        {trigger.enabled && <p className="text-[14px] text-muted">{t("deleteTrigger.turnOffText")}</p>}
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
            {t("deleteTrigger.cancel")}
          </Button>
          {trigger.enabled && (
            <Button variant="outline" disabled={busy} onClick={() => turnOff.mutate({ id: trigger.id, enabled: false, expected: waiting })}>
              {t("deleteTrigger.turnOff")}
            </Button>
          )}
          {/* Not before the count is read: nobody deletes what they haven't been told. */}
          <Button variant="destructive" disabled={busy || forms.isPending} onClick={() => remove.mutate({ id: trigger.id, expected: waiting })}>
            {t("deleteTrigger.confirm")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
