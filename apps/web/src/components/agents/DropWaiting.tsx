import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

/**
 * Asks before a person's change of a trigger on hold (turned off with `turnOff`) drops what waits: how many go with it. A
 * refusal (more arrived) stays here, beside the new number.
 */
export function DropWaiting({
  count,
  turnOff = false,
  error,
  busy,
  onKeep,
  onConfirm,
}: {
  count: number;
  turnOff?: boolean;
  error?: string;
  busy: boolean;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("agents");
  // The button that asked: it gets the focus back.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onKeep()}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener?.focus();
        }}
      >
        <DialogTitle>{t(turnOff ? "triggers.hold.turnOffTitle" : "triggers.hold.dropTitle", { count })}</DialogTitle>
        <DialogDescription>{t("triggers.hold.dropText", { count })}</DialogDescription>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onKeep}>
            {t(turnOff ? "triggers.hold.keep" : "triggers.hold.keepThem")}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={onConfirm}>
            {t(turnOff ? "triggers.hold.turnOffConfirm" : "triggers.hold.dropConfirm", { count })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
