import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { Trigger } from "./TriggerList.tsx";

/**
 * Asks before a trigger on hold is released: how many wait, how they start and what they cost. "Drop them" asks once more.
 * Each answer sends the number shown: when more wait by then it is refused, and the list, read again, brings the new one.
 * Each question's heading has the focus; once closed, `line` (the trigger's in the list) gets it back.
 */
export function ReleaseTrigger({ trigger, line, onClose }: { trigger: Trigger; line: () => HTMLElement | null; onClose: () => void }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const [open, setOpen] = useState(true);
  const [dropping, setDropping] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [dropping]);
  const close = () => setOpen(false);
  const release = useMutation(orpc.triggers.release.mutationOptions({ onSuccess: close }));
  const drop = useMutation(orpc.triggers.dropWaiting.mutationOptions({ onSuccess: close }));
  const busy = release.isPending || drop.isPending;
  const error = (dropping ? drop : release).error?.message;
  const count = trigger.waiting ?? 0;
  const text = dropping
    ? t("triggers.hold.dropText", { count })
    : trigger.kind === "schedule"
      ? t("triggers.hold.scheduleOnce")
      : count === 0
        ? t("triggers.hold.textNone", { cap: format.number(trigger.rateCap) })
        : t("triggers.hold.text", { count, cap: format.number(trigger.rateCap) });
  return (
    // Kept open while a request is under way, so what it answers is shown here.
    <Dialog open={open} onOpenChange={(next) => !next && !busy && close()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          heading.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          line()?.focus();
          onClose();
        }}
      >
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
          {dropping
            ? t("triggers.hold.dropTitle", { count })
            : count > 0
              ? t("triggers.hold.title", { count })
              : t("triggers.hold.titleNone", { name: trigger.name })}
        </DialogTitle>
        <DialogDescription>
          {text}
          {!dropping &&
            count > 0 &&
            trigger.oldestWaiting &&
            ` ${t("triggers.hold.oldest", { date: format.date(trigger.oldestWaiting, { month: "short", day: "numeric" }) })}`}
        </DialogDescription>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {dropping ? (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => setDropping(false)}>
                {t("triggers.hold.keepThem")}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => drop.mutate({ id: trigger.id, expected: count })}>
                {t("triggers.hold.dropConfirm", { count })}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" disabled={busy} onClick={close}>
                {t("triggers.hold.keep")}
              </Button>
              {count > 0 && (
                <Button variant="outline" disabled={busy} onClick={() => setDropping(true)}>
                  {t("triggers.hold.drop")}
                </Button>
              )}
              <Button disabled={busy} onClick={() => release.mutate({ id: trigger.id, ...(trigger.kind === "schedule" ? {} : { expected: count }) })}>
                {count > 0 ? t("triggers.hold.releaseCount", { count }) : t("triggers.hold.release")}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
