import { useMutation, useQuery } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { useFormat } from "../../lib/format.ts";
import { List } from "./parts.tsx";

/** To whoever oversees private items, other people's Private skills: whose each is, nothing else, and their deletion. */
export function ClosedSkills() {
  const { t } = useTranslation("skills");
  const oversees = useCan("oversee");
  const closed = useQuery({ ...orpc.skills.closed.queryOptions(), enabled: oversees });
  const rows = closed.data ?? [];
  const below = useRef<HTMLDivElement>(null);
  const [deleting, setDeleting] = useState<(typeof rows)[number] | null>(null);
  const remove = useMutation(orpc.skills.delete.mutationOptions());
  const format = useFormat();
  const personOf = (r: (typeof rows)[number]) => r.owner?.name ?? t("access.someone");
  // The date tells one of a person's skills from another.
  const named = (r: (typeof rows)[number]) => ({ person: personOf(r), date: format.date(r.createdAt) });
  // Closed, the confirmation forgets a failed delete: the next one starts clean.
  const close = () => {
    remove.reset();
    setDeleting(null);
  };
  return (
    <div ref={below} tabIndex={-1} className="mt-4 outline-none empty:hidden">
      {rows.length > 0 && (
        <List>
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-4 text-[14px]">
              <Lock size={16} className="shrink-0 text-faint" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block">{t("access.managerRow", { person: personOf(r) })}</span>
                <span className="block text-[13px] text-muted">{t("access.made", named(r))}</span>
              </span>
              <Button variant="outline" size="sm" aria-label={t("access.managerDeleteNamed", named(r))} onClick={() => setDeleting(r)}>
                {t("access.managerDelete")}
              </Button>
            </li>
          ))}
        </List>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !remove.isPending) close();
          }}
        >
          <DialogContent>
            <DialogTitle>{t("access.deleteTitle", named(deleting))}</DialogTitle>
            <DialogDescription>{t("access.deleteText")}</DialogDescription>
            {remove.error && (
              <p role="alert" className="text-[13px] text-danger">
                {remove.error.message}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={remove.isPending} onClick={close}>
                {t("access.deleteCancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={remove.isPending}
                onClick={() =>
                  remove.mutate(
                    { packageId: deleting.id },
                    {
                      onSuccess: () => {
                        setDeleting(null);
                        below.current?.focus();
                      },
                    },
                  )
                }
              >
                {t("access.managerDelete")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
