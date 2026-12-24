import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Empty, List } from "../settings/parts.tsx";
import { CaseResults } from "./CaseResults.tsx";

/** An agent keeps at most this many cases (`MAX_CASES`). */
const MAX = 20;

/**
 * Run its cases: asks first (each is a Job, so it costs), and refuses on a runner, where the agent's own tools act outside
 * Dispand's checks. Cancel gives the focus back to the button.
 */
function RunCases({ agentId, count, onRunner, onSkipped }: { agentId: string; count: number; onRunner: boolean; onSkipped: (ids: string[]) => void }) {
  const { t } = useTranslation("agents");
  const client = useQueryClient();
  const hint = useId();
  const [open, setOpen] = useState(false);
  const run = useMutation(
    orpc.cases.run.mutationOptions({
      onSuccess: async ({ skipped }) => {
        onSkipped(skipped);
        await client.invalidateQueries({ queryKey: orpc.cases.results.key() });
        setOpen(false);
      },
    }),
  );
  return (
    <div className="grid gap-1.5">
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (run.isPending) return;
          if (next) run.reset();
          setOpen(next);
        }}
      >
        <div>
          <DialogTrigger asChild>
            <Button type="button" disabled={onRunner} aria-describedby={onRunner ? hint : undefined}>
              {t("cases.run.button", { count })}
            </Button>
          </DialogTrigger>
        </div>
        {onRunner && (
          <p id={hint} className="text-[13px] text-muted">
            {t("cases.run.runner")}
          </p>
        )}
        <DialogContent>
          <DialogTitle>{t("cases.run.title", { count })}</DialogTitle>
          <DialogDescription>{t("cases.run.text", { count })}</DialogDescription>
          {run.error && (
            <p role="alert" className="text-[13px] text-danger">
              {run.error.message}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={run.isPending} onClick={() => setOpen(false)}>
              {t("cases.run.cancel")}
            </Button>
            <Button type="button" disabled={run.isPending} onClick={() => run.mutate({ agentId })}>
              {run.isPending ? t("cases.run.starting") : t("cases.run.button", { count })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The agent's Cases tab: the inputs of Jobs kept to check it against, each with its Job, its date and Delete; Run the cases; their results. */
export function CaseList({ agent }: { agent: { id: string; modelRule: unknown; harnessId: string } }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const client = useQueryClient();
  // Where the focus goes once the case it was on is deleted.
  const [heading, setHeading] = useState<HTMLHeadingElement | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const cases = useQuery(orpc.cases.list.queryOptions({ input: { agentId: agent.id } }));
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const remove = useMutation(
    orpc.cases.delete.mutationOptions({
      onSuccess: async () => {
        await client.invalidateQueries({ queryKey: orpc.cases.key() });
        // The button that was pressed is gone with its case.
        heading?.focus();
      },
    }),
  );
  if (cases.error)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("cases.failed")}
      </p>
    );
  if (!cases.data) return null;
  const list = cases.data;
  // As the server decides (`cases.run`): a rule places the agent per session; fixed, a runner's harness refuses.
  const harness = harnesses.data?.find((h) => h.id === agent.harnessId);
  const onRunner = !agent.modelRule && !!harness && harness.type !== "cloud";
  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <h2 ref={setHeading} tabIndex={-1} className="text-[16px] font-medium outline-none">
          {t("cases.heading")}
        </h2>
        {list.length > 0 && <RunCases agentId={agent.id} count={list.length} onRunner={onRunner} onSkipped={setSkipped} />}
      </div>
      {list.length === 0 ? (
        <Empty title={t("cases.emptyTitle")} text={t("cases.emptyText")}>
          {null}
        </Empty>
      ) : (
        <>
          {list.length >= MAX && <p className="mb-3 text-[13px] text-muted">{t("cases.full")}</p>}
          {skipped.length > 0 && (
            <div role="status" className="mb-3 rounded-xl bg-surface px-4 py-3 text-[14px] shadow-card">
              <p>{t("cases.run.skipped")}</p>
              <ul className="mt-1 list-disc pl-5">
                {skipped.map((id) => (
                  <li key={id} className="break-words">
                    {list.find((c) => c.id === id)?.title ?? id}: {t("cases.run.skippedWhy")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <List>
            {list.map((c) => (
              <li key={c.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 py-4">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-[15px] font-medium">{c.title}</p>
                  {c.note && <p className="mt-0.5 whitespace-pre-wrap break-words text-[14px]">{t("cases.note", { note: c.note })}</p>}
                  <p className="mt-0.5 text-[13px] text-muted">
                    {c.job ? (
                      <Link to="/settings/workflows/runs/$runId" params={{ runId: c.job.id }} className="text-accent hover:underline">
                        {t("cases.from", { when: format.date(c.job.createdAt) })}
                      </Link>
                    ) : (
                      t("cases.fromGone")
                    )}
                  </p>
                  <p className="text-[13px] text-muted">{t("cases.until", { date: format.date(c.contentUntil) })}</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={remove.isPending}
                  aria-label={t("cases.deleteLabel", { name: c.title })}
                  onClick={() => remove.mutate({ id: c.id })}
                >
                  {t("cases.delete")}
                </Button>
              </li>
            ))}
          </List>
          {remove.error && (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              {t("cases.deleteFailed")}
            </p>
          )}
          <CaseResults agentId={agent.id} />
        </>
      )}
    </>
  );
}
