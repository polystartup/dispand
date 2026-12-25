import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { didLines } from "./RunDid.tsx";

type Access = Awaited<ReturnType<typeof api.runs.access>>;

/**
 * A failed Job's Run again, for whoever may see to its failure (`runs.access`'s `rerun.can`): one new Job of its trigger
 * from the same input. When the failed Job changed something, the press first lists it, as running it again may do it
 * twice. Then the new Job's page opens. Each of the two Jobs links to the other (`rerun.by`, `rerun.of`).
 */
export function RunAgain({ runId, rerun }: { runId: string; rerun: Access["rerun"] }) {
  const { t } = useTranslation("runs");
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  // The press replaces its button with the confirmation: focus goes to its first button, not to the page.
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asking) confirm.current?.focus();
  }, [asking]);
  const did = useQuery({ ...orpc.jobs.did.queryOptions({ input: { runId } }), enabled: rerun.can });
  const again = useMutation(
    orpc.jobs.rerun.mutationOptions({
      onSuccess: ({ runId: next }) => void navigate({ to: "/settings/workflows/runs/$runId", params: { runId: next } }),
      onSettled: () => setAsking(false),
    }),
  );
  const links = (
    <>
      {rerun.of && (
        <Link
          to="/settings/workflows/runs/$runId"
          params={{ runId: rerun.of }}
          className="inline-flex min-h-11 items-center text-[14px] text-accent hover:underline"
        >
          {t("again.of")}
        </Link>
      )}
      {rerun.by && (
        <Link
          to="/settings/workflows/runs/$runId"
          params={{ runId: rerun.by }}
          className="inline-flex min-h-11 items-center text-[14px] text-accent hover:underline"
        >
          {t("again.by")}
        </Link>
      )}
    </>
  );
  if (!rerun.can) return rerun.of || rerun.by ? <div className="mt-2 flex flex-wrap gap-x-4">{links}</div> : null;

  // Only what changed may happen twice: rows written and tool actions done, never what was refused or failed.
  const twice = did.data
    ? didLines(
        {
          ...did.data,
          tables: did.data.tables.filter((tb) => tb.created + tb.changed + tb.deleted > 0).map((tb) => ({ ...tb, refused: 0, failed: 0 })),
          actions: did.data.actions.filter((a) => a.ok > 0).map((a) => ({ ...a, failed: 0, refused: 0 })),
          questions: { asked: 0, answered: 0 },
          approvals: { asked: 0, allowed: 0, denied: 0 },
          consults: 0,
          refused: 0,
        },
        t,
      )
    : [];
  // Not read, its oldest rows gone, a CLI's own shell, or what a consulted agent did in its own Job: what it did may not all
  // be listed, so the press asks too.
  const unknown = !did.data || !did.data.kept || did.data.ranOn !== "api" || did.data.consults > 0;
  const press = () => (twice.length || unknown ? setAsking(true) : again.mutate({ runId }));

  return (
    <div className="mt-3 flex flex-col gap-2">
      {links}
      {asking ? (
        <div className="rounded-xl bg-surface px-4 py-3 shadow-card">
          {twice.length > 0 && (
            <>
              <p className="text-[14px] font-medium" id="run-again-twice">
                {t("again.twice")}
              </p>
              <ul aria-labelledby="run-again-twice" className="mt-1 flex list-disc flex-col gap-1 pl-5 text-[14px]">
                {twice.map((line, i) => (
                  <li key={i} className="break-words">
                    {line}
                  </li>
                ))}
              </ul>
            </>
          )}
          {unknown && <p className={twice.length ? "mt-2 text-[14px]" : "text-[14px] font-medium"}>{t("again.unknown")}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button ref={confirm} disabled={again.isPending} onClick={() => again.mutate({ runId })}>
              {t("again.confirm")}
            </Button>
            <Button variant="ghost" disabled={again.isPending} onClick={() => setAsking(false)}>
              {t("again.keep")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {/* What it did first: a press before it loads would skip what may happen twice. */}
          <Button variant="outline" disabled={again.isPending || did.isPending} onClick={press}>
            {t("again.run")}
          </Button>
          <span className="text-[13px] text-muted">{t("again.hint")}</span>
        </div>
      )}
      {again.error && (
        <p role="alert" className="text-[13px] text-danger">
          {again.error.message}
        </p>
      )}
    </div>
  );
}
