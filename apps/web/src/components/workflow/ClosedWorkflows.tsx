import { useMutation, useQuery } from "@tanstack/react-query";
import { Workflow } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { DeleteClosed } from "../settings/DeleteClosed.tsx";
import { List } from "../settings/parts.tsx";

/** To whoever oversees private items, other people's Private workflows: that each is there, whose, whether a run of it is going, stopping those runs and its deletion. Never its name or its steps. */
export function ClosedWorkflows() {
  const { t } = useTranslation("workflows");
  // Followed while one is there, so a run started or ended since shows with or without its Stop.
  const closed = useQuery({
    ...orpc.workflows.closed.queryOptions(),
    enabled: useCan("oversee"),
    refetchInterval: (q) => (q.state.data?.length ? 5000 : 30_000),
  });
  const rows = closed.data ?? [];
  const below = useRef<HTMLDivElement>(null);
  const [deleting, setDeleting] = useState<(typeof rows)[number] | null>(null);
  // Refused, for a run started since, it reads again too: its Stop its runs shows.
  const remove = useMutation(orpc.workflows.delete.mutationOptions({ onSettled: () => closed.refetch() }));
  const stop = useMutation(orpc.workflows.stopClosed.mutationOptions({ onSettled: () => closed.refetch() }));
  const personOf = (r: (typeof rows)[number]) => r.owner?.name ?? t("closed.someone");
  // Closed, the confirmation forgets a failed delete: the next one starts clean.
  const close = () => {
    remove.reset();
    setDeleting(null);
  };
  return (
    <div ref={below} tabIndex={-1} className="mt-4 outline-none empty:hidden">
      {stop.error && (
        <p role="alert" className="mb-4 text-[14px] text-danger">
          {stop.error.message}
        </p>
      )}
      {rows.length > 0 && (
        <List>
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-4 text-[14px]">
              <span className="grid size-10 shrink-0 place-items-center">
                <Workflow size={24} className="text-faint" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block">{t("closed.row", { person: personOf(r) })}</span>
                {r.running && <span className="block text-[13px] text-muted">{t("closed.running")}</span>}
              </span>
              {r.running && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={stop.isPending}
                  aria-label={t("closed.stopNamed", { person: personOf(r) })}
                  onClick={() => stop.mutate({ id: r.id })}
                >
                  {t("closed.stop")}
                </Button>
              )}
              <Button variant="outline" size="sm" aria-label={t("closed.deleteNamed", { person: personOf(r) })} onClick={() => setDeleting(r)}>
                {t("closed.delete")}
              </Button>
            </li>
          ))}
        </List>
      )}
      {deleting && (
        <DeleteClosed
          title={t("closed.deleteTitle", { person: personOf(deleting) })}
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
