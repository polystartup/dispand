import { byList } from "@dispand/domain/access/settings";
import { useMutation, useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { useFormat } from "../../lib/format.ts";
import { DeleteClosed } from "../settings/DeleteClosed.tsx";
import { List } from "../settings/parts.tsx";

/** To whoever oversees private items, other people's Private pages: that each is there, its kind, whose, when it was made, and its deletion. Never its title or what is in it. */
export function ClosedPages() {
  const { t } = useTranslation("dashboard");
  const format = useFormat();
  const closed = useQuery({ ...orpc.pages.closed.queryOptions(), enabled: useCan("oversee") });
  const rows = closed.data ?? [];
  const below = useRef<HTMLDivElement>(null);
  const [deleting, setDeleting] = useState<(typeof rows)[number] | null>(null);
  const remove = useMutation(orpc.pages.delete.mutationOptions({ onSuccess: () => closed.refetch() }));
  const personOf = (r: (typeof rows)[number]) => r.owner?.name ?? t("closed.someone");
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
              <span className="grid size-10 shrink-0 place-items-center">
                <FileText size={24} className="text-faint" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block">{t(byList(r) ? "closed.rowRestricted" : "closed.row", { person: personOf(r) })}</span>
                <span className="block text-[13px] text-muted">{t(r.built ? "closed.built" : "closed.widgets", { date: format.date(r.createdAt) })}</span>
              </span>
              <Button
                variant="outline"
                size="sm"
                aria-label={t(byList(r) ? "closed.deleteNamedRestricted" : "closed.deleteNamed", { person: personOf(r) })}
                onClick={() => setDeleting(r)}
              >
                {t("closed.delete")}
              </Button>
            </li>
          ))}
        </List>
      )}
      {deleting && (
        <DeleteClosed
          title={t(byList(deleting) ? "closed.deleteTitleRestricted" : "closed.deleteTitle", { person: personOf(deleting) })}
          text={t("closed.deleteText", { person: personOf(deleting) })}
          cancel={t("closed.cancel")}
          confirm={t("closed.delete")}
          remove={remove}
          onDelete={() => remove.mutateAsync({ id: deleting.id })}
          onClose={close}
          list={below}
        />
      )}
    </div>
  );
}
