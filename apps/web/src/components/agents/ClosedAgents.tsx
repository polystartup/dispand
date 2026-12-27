import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { managesWorkspace } from "../../lib/roles.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { List } from "../settings/parts.tsx";
import { SpendAmount } from "../spending/ThisMonth.tsx";

/** To who manages the workspace, other people's private agents: whose each is, its cost this month and its limits, nothing else, and its deletion. */
export function ClosedAgents() {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const { current } = useWorkspaces();
  const manages = managesWorkspace(current?.role);
  const closed = useQuery({ ...orpc.agents.closed.queryOptions(), enabled: manages });
  const rows = closed.data ?? [];
  const month = useQuery({ ...orpc.spending.month.queryOptions(), enabled: rows.length > 0 });
  const below = useRef<HTMLDivElement>(null);
  const [deleting, setDeleting] = useState<(typeof rows)[number] | null>(null);
  const remove = useMutation(orpc.agents.delete.mutationOptions());
  const onDeleted = () => {
    setDeleting(null);
    below.current?.focus();
  };
  const personOf = (r: (typeof rows)[number]) => r.owner?.name ?? t("access.someone");
  return (
    <div ref={below} tabIndex={-1} className="mt-4 outline-none empty:hidden">
      {rows.length > 0 && (
        <List>
          {rows.map((r) => {
            const spend = month.data?.byAgent.find((a) => a.agentId === r.id)?.spend;
            const budget = month.data?.budgets.find((b) => b.scope === "agent" && b.agentId === r.id);
            const jobLimit = month.data?.jobLimits.find((l) => l.scope === "agent" && l.agentId === r.id);
            const limits = [
              ...(budget?.limitMicros ? [t(`access.budget_${budget.period}`, { amount: format.money.limit(budget.limitMicros / 10_000) })] : []),
              ...(jobLimit ? [t("access.jobLimit", { amount: format.money.limit(jobLimit.cents) })] : []),
            ];
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-4 text-[14px]">
                <span className="grid size-10 shrink-0 place-items-center">
                  <Bot size={24} className="text-faint" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block">{t("access.managerRow", { person: personOf(r) })}</span>
                  {limits.length > 0 && <span className="block text-[13px] text-muted">{limits.join(" · ")}</span>}
                </span>
                {spend && (
                  <span className="text-muted">
                    <SpendAmount spend={spend} />
                  </span>
                )}
                <Button variant="outline" size="sm" aria-label={t("access.managerDeleteNamed", { person: personOf(r) })} onClick={() => setDeleting(r)}>
                  {t("access.managerDelete")}
                </Button>
              </li>
            );
          })}
        </List>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (next || remove.isPending) return;
            remove.reset();
            setDeleting(null);
          }}
        >
          <DialogContent>
            <DialogTitle>{t("access.deleteTitle", { person: personOf(deleting) })}</DialogTitle>
            <DialogDescription>{t("access.deleteText")}</DialogDescription>
            {remove.error && (
              <p role="alert" className="text-[13px] text-danger">
                {remove.error.message}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={remove.isPending} onClick={() => setDeleting(null)}>
                {t("access.deleteCancel")}
              </Button>
              <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ id: deleting.id }, { onSuccess: onDeleted })}>
                {t("access.managerDelete")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
