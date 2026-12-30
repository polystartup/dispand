import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Ellipsis, History, MessageSquareText, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { orpc } from "../../lib/api.ts";
import { PageVersions } from "./PageVersions.tsx";

/** A page's "…" menu: its pin, then, for someone who may change the page (`edits`): of a built page, Ask for a change (`onAsk`) opens a conversation and Versions goes back to an earlier one (`onRestored`); Rename starts the title's inline edit, Delete asks first, then goes to the list of pages. */
export function PageMenu({
  page,
  built,
  pinned,
  onPin,
  onRename,
  onAsk,
  onRestored,
  className,
  ref,
}: {
  page: { id: string; title: string; edits: boolean };
  built: boolean;
  pinned: boolean;
  onPin: () => void;
  onRename: () => void;
  onAsk: () => void;
  onRestored?: (version: number) => void;
  className?: string;
  ref: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation(["dashboard", "common"]);
  const [confirming, setConfirming] = useState(false);
  const [versions, setVersions] = useState(false);
  const renaming = useRef(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation(
    orpc.pages.delete.mutationOptions({
      onSuccess: async () => {
        await navigate({ to: "/settings/pages" });
        queryClient.removeQueries({ queryKey: orpc.pages.get.queryKey({ input: { id: page.id } }) });
      },
    }),
  );
  // The menu item that opened a dialog is gone once it closes: the menu's button gets the focus.
  const backToButton = (e: Event) => {
    e.preventDefault();
    ref.current?.focus();
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={ref} variant="ghost" size="icon-sm" className={className} aria-label={t("page.options", { title: page.title })}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-48 rounded-xl border-0 p-2 shadow-pop"
          onCloseAutoFocus={(e) => {
            // Only now: the open menu keeps the focus, and the title's input needs it.
            if (!renaming.current) return;
            renaming.current = false;
            e.preventDefault();
            onRename();
          }}
        >
          <DropdownMenuItem onSelect={onPin} className="text-[13px]">
            {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} {t(pinned ? "page.unpin" : "page.pinToSidebar")}
          </DropdownMenuItem>
          {page.edits && built && (
            <DropdownMenuItem onSelect={onAsk} className="text-[13px]">
              <MessageSquareText aria-hidden /> {t("page.askChange")}
            </DropdownMenuItem>
          )}
          {page.edits && built && (
            <DropdownMenuItem onSelect={() => setVersions(true)} className="text-[13px]">
              <History aria-hidden /> {t("page.versions")}
            </DropdownMenuItem>
          )}
          {page.edits && (
            <DropdownMenuItem onSelect={() => (renaming.current = true)} className="text-[13px]">
              <Pencil aria-hidden /> {t("page.rename")}
            </DropdownMenuItem>
          )}
          {page.edits && (
            <DropdownMenuItem onSelect={() => setConfirming(true)} className="text-[13px] text-danger focus:text-danger">
              <Trash2 aria-hidden /> {t("page.delete")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {versions && <PageVersions page={page} onClose={() => setVersions(false)} onRestored={onRestored} onCloseAutoFocus={backToButton} />}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent onCloseAutoFocus={backToButton}>
          <DialogTitle>{t(built ? "page.deleteBuiltTitle" : "page.deleteTitle", { title: page.title })}</DialogTitle>
          <DialogDescription>{t(built ? "page.deleteBuiltText" : "page.deleteText")}</DialogDescription>
          {remove.error && (
            <p role="alert" className="text-[13px] text-danger">
              {t("page.deleteFailed")}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="outline">{t("common:actions.cancel")}</Button>
            </DialogClose>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ id: page.id })}>
              {t("page.deletePage")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
