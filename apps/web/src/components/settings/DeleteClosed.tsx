import type { RefObject } from "react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

/**
 * The confirmation of an overseer's delete of another person's private item. Deleted, the focus goes to `list`: the row's
 * Delete, where it would go back to, is about to go. Cancelled, it goes back there.
 */
export function DeleteClosed({
  title,
  text,
  cancel,
  confirm,
  remove,
  onDelete,
  onClose,
  list,
}: {
  title: string;
  text: string;
  cancel: string;
  confirm: string;
  remove: { error: Error | null; isPending: boolean };
  onDelete: () => Promise<unknown>;
  onClose: () => void;
  list: RefObject<HTMLElement | null>;
}) {
  const deleted = useRef(false);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !remove.isPending) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (!deleted.current) return;
          event.preventDefault();
          list.current?.focus();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{text}</DialogDescription>
        {remove.error && (
          <p role="alert" className="text-[13px] text-danger">
            {remove.error.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={remove.isPending} onClick={onClose}>
            {cancel}
          </Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() =>
              onDelete().then(
                () => {
                  deleted.current = true;
                  onClose();
                },
                // Said in the dialog, from `remove.error`.
                () => {},
              )
            }
          >
            {confirm}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
