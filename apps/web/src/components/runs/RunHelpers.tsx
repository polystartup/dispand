import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Status } from "../workflow/Runs.tsx";

/** What a helper's state reads as. */
const stateStatus = { running: "running", completed: "succeeded", failed: "failed", stopped: "stopped" } as const;

type Helper = NonNullable<Awaited<ReturnType<typeof orpc.jobs.helpers.call>>>[number];

/** Each helper after the one that started it, with how deep it is: one whose parent isn't listed stands at the top. */
function nested(helpers: Helper[]): { helper: Helper; depth: number }[] {
  const listed = new Set(helpers.map((h) => h.id));
  const out: { helper: Helper; depth: number }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const helper of helpers.filter((h) => (parentId === null ? !h.parentId || !listed.has(h.parentId) : h.parentId === parentId))) {
      out.push({ helper, depth });
      walk(helper.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** How long a stop asked, or failed, holds the button: its runner may not have stopped it, and it can be asked again. */
const STOPPING_MS = 15_000;

/** Stops one running helper; its row says Stopped once its session reports it. */
function StopHelper({ runId, helperId }: { runId: string; helperId: string }) {
  const { t } = useTranslation("runs");
  const stop = useMutation(orpc.runs.stopHelper.mutationOptions());
  const asked = stop.data?.outcome === "requested";
  // A stop that failed is the same one for as long: the server sends nothing more meanwhile.
  const waiting = asked || stop.data?.outcome === "failed";
  const { reset } = stop;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(reset, STOPPING_MS);
    return () => clearTimeout(timer);
  }, [waiting, reset]);
  const failed = stop.error?.message ?? (stop.data?.outcome === "failed" ? t("helpers.stopFailed") : null);
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <Button variant="outline" size="sm" disabled={stop.isPending || waiting} onClick={() => stop.mutate({ runId, helperId })}>
        {asked ? t("helpers.stopping") : t("helpers.stop")}
      </Button>
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {failed}
        </p>
      )}
    </div>
  );
}

/** What one helper was asked and the end of what it wrote, read once its row is opened; again while it runs, and once it ends. */
function HelperWords({ runId, helper, live }: { runId: string; helper: Helper; live: boolean }) {
  const { t } = useTranslation("runs");
  const words = useQuery({
    ...orpc.jobs.helper.queryOptions({ input: { runId, helperId: helper.id } }),
    queryKey: [...orpc.jobs.helper.queryKey({ input: { runId, helperId: helper.id } }), helper.status],
    refetchInterval: live ? 5000 : false,
  });
  const { prompt, text } = words.data ?? { prompt: "", text: "" };
  return (
    <>
      {prompt && (
        <>
          <span className="mt-3 block text-[13px] font-medium text-muted">{t("helpers.asked")}</span>
          <p className="whitespace-pre-wrap break-words rounded-xl bg-soft px-3 py-2 text-[14px]">{prompt}</p>
        </>
      )}
      {text && (
        <>
          <span className="mt-3 block text-[13px] font-medium text-muted">{t("helpers.wrote")}</span>
          <p className="whitespace-pre-wrap break-words border-s-[3px] border-selected ps-3 text-[14px]">{text}</p>
        </>
      )}
    </>
  );
}

/** One helper's row: its words are read only once it is opened. */
function HelperRow({ runId, helper: h, live }: { runId: string; helper: Helper; live: boolean }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0 flex-1" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer list-none">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <Status status={stateStatus[h.status]} />
          <span className="font-medium break-words">{h.description || t("helpers.untitled")}</span>
        </span>
        <span className="mt-0.5 block text-[13px] text-muted">
          {[
            h.durationMs > 0 ? format.duration(new Date(0), new Date(h.durationMs)) : format.duration(h.startedAt, h.endedAt),
            h.model,
            t("helpers.toolCalls", { count: h.toolCalls }),
            format.money.spend(h.costMicros),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </summary>
      {open && <HelperWords runId={runId} helper={h} live={live && h.status === "running"} />}
    </details>
  );
}

/**
 * A Job's helpers: what its CLI started inside its session (Claude Code's `Agent`), each with its state, time, model, tool
 * calls and cost, and, opened, what it was asked and the end of what it wrote. They are part of the Job, with its tools,
 * approvals and budget. One still running can be stopped alone, by whoever may stop the Job: the Job goes on.
 */
/** `stoppable`: the reader may stop the Job (`runs.stop`), and so each of its helpers still running. */
export function RunHelpers({ runId, live, stoppable = false }: { runId: string; live: boolean; stoppable?: boolean }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const helpers = useQuery({
    ...orpc.jobs.helpers.queryOptions({ input: { runId } }),
    // The Job ending is read once more: its helpers ended with it.
    queryKey: [...orpc.jobs.helpers.queryKey({ input: { runId } }), live],
    refetchInterval: live ? 5000 : false,
  });
  const list = helpers.data ?? [];
  if (list.length === 0) return null;
  const total = list.reduce((sum, h) => sum + h.costMicros, 0);

  return (
    <section aria-label={t("helpers.title")} className="mb-6 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 className="text-[16px] font-medium">{t("helpers.heading", { count: list.length })}</h2>
      <p className="mt-1 text-[14px] text-muted">{t("helpers.about", { cost: format.money.spend(total) })}</p>
      <ul className="mt-2 divide-y divide-line">
        {nested(list).map(({ helper: h, depth }) => (
          <li key={h.id} className="flex items-start gap-3 py-3" style={{ marginInlineStart: `${Math.min(depth, 4) * 1.5}rem` }}>
            <HelperRow runId={runId} helper={h} live={live} />
            {live && stoppable && h.status === "running" && <StopHelper runId={runId} helperId={h.id} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
