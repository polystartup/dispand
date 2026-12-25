import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";

type Did = Awaited<ReturnType<typeof orpc.jobs.did.call>>;

/** Whether the Job says "Finished without changing anything" (on a CLI, that nothing was seen): never a conversation, nor one whose oldest rows are gone. */
export const changedNothing = (d: Did, succeeded: boolean) => succeeded && d.kept && d.changed === false && !d.conversation;

/** The parts whose count isn't zero, in order: "3 created, 1 failed". */
export const joined = (parts: [number, string][]) =>
  parts
    .filter(([n]) => n > 0)
    .map(([, words]) => words)
    .join(", ");

/** The lines of what a Job did: rows per table, tool actions and how they ended, what it asked, memory, consults, refusals. */
export function didLines(d: Did, t: TFunction<"runs">): string[] {
  return [
    ...d.tables.map((tb) =>
      t("did.line", {
        subject: tb.name ?? t("did.deletedTable"),
        counts: joined([
          [tb.created, t("did.rows.created", { count: tb.created })],
          [tb.changed, t("did.rows.changed", { count: tb.changed })],
          [tb.deleted, t("did.rows.deleted", { count: tb.deleted })],
          [tb.refused, t("did.rows.refused", { count: tb.refused })],
          [tb.failed, t("did.rows.failed", { count: tb.failed })],
        ]),
      }),
    ),
    ...d.actions.map((a) =>
      t("did.line", {
        subject: a.action ? `${a.name} · ${a.action}` : a.name,
        counts: joined([
          [a.ok, t("did.calls.ok", { count: a.ok })],
          [a.failed, t("did.calls.failed", { count: a.failed })],
          [a.refused, t("did.calls.refused", { count: a.refused })],
        ]),
      }),
    ),
    ...(d.questions.asked ? [t("did.questions", { count: d.questions.asked, answered: d.questions.answered })] : []),
    ...(d.approvals.asked ? [t("did.approvals", { count: d.approvals.asked, allowed: d.approvals.allowed, denied: d.approvals.denied })] : []),
    ...(d.memoryWrites ? [t("did.memory", { count: d.memoryWrites })] : []),
    ...(d.handed ? [t("did.handed", { count: d.handed })] : []),
    ...(d.consults ? [t("did.consults", { count: d.consults })] : []),
    ...(d.refused ? [t("did.refused", { count: d.refused })] : []),
  ];
}

/**
 * What a Job did, from its own Audit rows (`jobs.did`): rows per table, tool actions and how they
 * ended, what it asked, memory written, consults, refusals. A Job that ended having changed nothing
 * says so, neutrally; on a CLI, what it did in its own shell isn't seen, and the block says that.
 */
export function RunDid({ runId, live, succeeded }: { runId: string; live: boolean; succeeded: boolean }) {
  const { t } = useTranslation("runs");
  const did = useQuery({
    ...orpc.jobs.did.queryOptions({ input: { runId } }),
    // The Job ending is read once more, whatever the polling had reached.
    queryKey: [...orpc.jobs.did.queryKey({ input: { runId } }), live],
    refetchInterval: live ? 5000 : false,
  });
  if (!did.data) return null;
  const d = did.data;
  const lines = didLines(d, t);
  const nothing = changedNothing(d, succeeded);
  if (!lines.length && !nothing && d.kept) return null;

  return (
    <section aria-label={t("did.title")} className="mb-6 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 className="text-[16px] font-medium">{t("did.title")}</h2>
      {lines.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 text-[14px]">
          {lines.map((line, i) => (
            <li key={i} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      )}
      {nothing && <p className="mt-2 text-[14px] text-muted">{d.ranOn === "api" ? t("did.nothing") : t("did.nothingSeen")}</p>}
      {!d.kept && <p className="mt-2 text-[13px] text-muted">{t("did.notKept")}</p>}
      <p className="mt-2 text-[13px] text-muted">
        {t("did.outside")}
        {d.ranOn === "cli" && ` ${t("did.cli")}`}
      </p>
    </section>
  );
}
