import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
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

/**
 * A Job's helpers: what its CLI started inside its session (Claude Code's `Agent`), each with its state, time, model, tool
 * calls and cost, and, opened, what it was asked and the end of what it wrote. They are part of the Job, with its tools,
 * approvals and budget; nothing here acts on them.
 */
export function RunHelpers({ runId, live }: { runId: string; live: boolean }) {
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
          <li key={h.id} className="py-3" style={{ marginInlineStart: `${Math.min(depth, 4) * 1.5}rem` }}>
            <details>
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
              {h.prompt && (
                <>
                  <span className="mt-3 block text-[13px] font-medium text-muted">{t("helpers.asked")}</span>
                  <p className="whitespace-pre-wrap break-words rounded-xl bg-soft px-3 py-2 text-[14px]">{h.prompt}</p>
                </>
              )}
              {h.text && (
                <>
                  <span className="mt-3 block text-[13px] font-medium text-muted">{t("helpers.wrote")}</span>
                  <p className="whitespace-pre-wrap break-words border-s-[3px] border-selected ps-3 text-[14px]">{h.text}</p>
                </>
              )}
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
