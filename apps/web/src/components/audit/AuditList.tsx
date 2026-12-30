import { AUDIT_CENTS, AUDIT_PRICES, type AuditDetails } from "@dispand/domain/audit/model";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { Empty } from "../settings/parts.tsx";
import { useFormat } from "../../lib/format.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { Status } from "../workflow/Runs.tsx";

type Filter = Omit<Parameters<typeof api.audit.list>[0], "cursor">;
type Row = Awaited<ReturnType<typeof api.audit.list>>["rows"][number];

/** `at` as stored has microseconds: read to the millisecond. */
const shownAt = (at: string) => new Date(`${at.slice(0, 23)}Z`);

const CENTS = new Set<string>(AUDIT_CENTS);
const PRICES = new Set<string>(AUDIT_PRICES);

/**
 * Which words a row's action takes: a pause says what paused it, a workspace team's change whether it was renamed or given or
 * refused a permission, strict permissions what they were switched to.
 */
function wordsFor({ action, details }: Row) {
  if (action === "job.paused") return details.reason === "planLimit" && details.scope === "runner" ? "runnerPlanLimit" : details.reason;
  if (action === "team.updated")
    return details.previousName !== undefined ? "renamed" : details.permissionsAdded ? "gave" : details.permissionsRemoved ? "took" : undefined;
  return action === "workspace.strictPermissionsSwitched" ? details.status : undefined;
}

/** A team's permissions, by their names on the Teams and permissions page. */
const permissionNames = (keys: string[], t: TFunction<"audit">) => keys.map((key) => t(`settings:teams.permissions.${key}` as never)).join(", ");

/** What a row's words name: the counts a limit moved from and to, how many rows a download held, or a team's permissions. */
function valuesFor({ action, details }: Row, t: TFunction<"audit">, number: (n: number) => string) {
  if (action === "team.updated" && (details.permissionsAdded ?? details.permissionsRemoved))
    return { permission: permissionNames(details.permissionsAdded ?? details.permissionsRemoved ?? [], t) };
  const mib = (n?: number) => (n === undefined ? t("noLimit") : t("mib", { size: number(n) }));
  if (action === "workspace.checkpointChanged") return { from: number(details.checkpointBefore ?? 0), to: number(details.checkpointAfter ?? 0) };
  if (action === "workspace.filesLimitChanged") return { from: mib(details.filesLimitMibBefore), to: mib(details.filesLimitMibAfter) };
  return action === "audit.downloaded" ? { count: details.items ?? 0, n: number(details.items ?? 0) } : {};
}

function Actor({ row }: { row: Row }) {
  const { t } = useTranslation("audit");
  if (row.actor.type === "user") return <span>{row.byYou ? t("actor.you") : (row.actorName ?? t("actor.formerMember"))}</span>;
  const agent = row.actorAgentId ? (row.agentName ?? t("actor.deletedAgent")) : null;
  if (row.actor.type === "scheduler") return <span>{t("actor.scheduler")}</span>;
  // An agent's unattended work (a trigger's firing, a poll): the agent itself.
  if (row.actor.type === "agent") return <span>{agent ?? t("actor.deletedAgent")}</span>;
  return (
    <span>
      {agent ?? t("actor.anAgent")}
      {" · "}
      {row.openable.includes(row.actor.runId) ? (
        <Link to="/settings/workflows/runs/$runId" params={{ runId: row.actor.runId }} className="text-accent underline underline-offset-2">
          {t("actor.itsJob")}
        </Link>
      ) : (
        <>
          {row.inPrivate.includes(row.actor.runId) && <>{t("privateConversation")} </>}
          <span className="font-mono break-all">{row.actor.runId}</span>
        </>
      )}
    </span>
  );
}

function Trace({ traceId, traceUrl }: { traceId: string; traceUrl: string | null }) {
  const { t } = useTranslation("audit");
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {t("trace.label")}{" "}
      {traceUrl ? (
        <a
          href={traceUrl.replaceAll("{traceId}", encodeURIComponent(traceId))}
          target="_blank"
          rel="noreferrer noopener"
          className="font-mono break-all text-accent underline underline-offset-2"
        >
          {traceId}
        </a>
      ) : (
        <span className="font-mono break-all">{traceId}</span>
      )}
      <Button variant="ghost" size="icon" aria-label={t("trace.copy")} onClick={() => void navigator.clipboard?.writeText(traceId).catch(() => undefined)}>
        <Copy aria-hidden />
      </Button>
    </span>
  );
}

/**
 * Audit rows, newest first, as `filter` narrows them: when, who, what, on what, how
 * it ended, the ids and names it names, and its trace, with a link where traces are opened
 * (`DISPAND_TRACE_URL`). A Job the reader can't open is its id, with no link, and says when it is in a private conversation. "Load more" reads the next page.
 */
export function AuditList({ filter = {}, live = false }: { filter?: Filter; live?: boolean }) {
  const { t } = useTranslation("audit");
  const { dateTimeSeconds, number } = useFormat();
  const plan = usePlanLimitText();
  // Amounts are stored in cents, prices in millionths of a dollar.
  const shown = (key: string, value: unknown) =>
    key === "window"
      ? plan.window(String(value))
      : key === "permissionsAdded" || key === "permissionsRemoved"
        ? permissionNames(value as string[], t)
        : typeof value !== "number"
          ? typeof value === "boolean"
            ? t(value ? "yes" : "no")
            : String(value)
          : CENTS.has(key)
            ? number(value / 100, { style: "currency", currency: "USD" })
            : PRICES.has(key)
              ? number(value / 1e6, { style: "currency", currency: "USD", maximumFractionDigits: 6 })
              : number(value);
  const options = orpc.audit.list.infiniteOptions({
    input: (cursor: string | undefined) => ({ ...filter, ...(cursor ? { cursor } : {}) }),
    initialPageParam: undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const pages = useInfiniteQuery({
    ...options,
    // A Job ending is read once more, whatever the polling had reached: its last rows came with it.
    queryKey: [...options.queryKey, live],
    // A Job still going writes rows as it goes.
    refetchInterval: live ? 5000 : false,
  });
  const trace = useQuery({ ...orpc.audit.traceUrl.queryOptions(), staleTime: Infinity });
  const rows = pages.data?.pages.flatMap((p) => p.rows) ?? [];
  const traceUrl = trace.data?.traceUrl ?? null;

  if (pages.error && !pages.data)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("failed")}
      </p>
    );
  if (pages.data && rows.length === 0) {
    return (
      <Empty title={t("emptyTitle")} text={t("emptyText")}>
        <span />
      </Empty>
    );
  }
  return (
    <>
      <ul data-focus-inset className="overflow-hidden rounded-2xl bg-surface p-1 shadow-card">
        {rows.map((row) => (
          <li key={row.id} className="rounded-xl px-4 py-3 text-[14px] even:bg-stripe">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{t(`action.${row.action}`, { ...row.details, context: wordsFor(row), ...valuesFor(row, t, number) })}</span>
              {row.result !== "ok" && <Status status={row.result} />}
              <span className="text-muted">
                {t(`resource.${row.resourceType}`)}
                {row.resourceId && row.openable.includes(row.resourceId) ? (
                  <>
                    {" "}
                    <Link
                      to="/settings/workflows/runs/$runId"
                      params={{ runId: row.resourceId }}
                      className="font-mono break-all text-accent underline underline-offset-2"
                    >
                      {row.resourceId}
                    </Link>
                  </>
                ) : (
                  row.resourceId && (
                    <>
                      {row.inPrivate.includes(row.resourceId) && <> · {t("privateConversation")}</>}
                      <span className="font-mono break-all"> {row.resourceId}</span>
                    </>
                  )
                )}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-[13px] text-muted">
              <time dateTime={row.at}>{dateTimeSeconds(shownAt(row.at))}</time>
              <Actor row={row} />
              {row.traceId && <Trace traceId={row.traceId} traceUrl={traceUrl} />}
            </div>
            {Object.keys(row.details).length > 0 && (
              <dl className="mt-1 flex flex-wrap gap-x-3 text-[13px]">
                {Object.entries(row.details).map(([key, value]) => (
                  <div key={key} className="flex gap-1">
                    <dt className="text-muted">{t(`detail.${key as keyof AuditDetails}`, { defaultValue: key })}</dt>
                    <dd className={key.endsWith("Id") ? "min-w-0 break-all font-mono" : undefined}>{shown(key, value)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </li>
        ))}
      </ul>
      {pages.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            {t("loadMore")}
          </Button>
        </div>
      )}
    </>
  );
}

/** A Job's page: what the Job did and met, as Audit recorded it. */
export function JobAudit({ jobId, live }: { jobId: string; live: boolean }) {
  const { t } = useTranslation("audit");
  return (
    <section aria-label={t("title")} className="mt-8">
      <h2 className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">{t("title")}</h2>
      <AuditList filter={{ jobId }} live={live} />
    </section>
  );
}
