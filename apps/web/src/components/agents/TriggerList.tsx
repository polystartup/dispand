import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Ellipsis, Pause, Play, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api, orpc } from "../../lib/api.ts";
import { refused } from "../../lib/run-watch.ts";
import { AddToPage } from "../dashboard/AddToPage.tsx";
import { Empty, List } from "../settings/parts.tsx";
import { useAt } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { useFormat } from "../../lib/format.ts";
import { localTimezone } from "../../lib/timezone.ts";
import { ReleaseTrigger } from "./ReleaseTrigger.tsx";
import { DeleteTrigger } from "./DeleteTrigger.tsx";
import { TriggerSheet } from "./TriggerSheet.tsx";
import { DecidedBy, DecidesFor } from "./Deciders.tsx";
import { useStored } from "@/lib/message";
import { SpendAmount } from "../spending/ThisMonth.tsx";
import { useCan } from "../../lib/can.ts";

export type Trigger = Awaited<ReturnType<typeof api.triggers.list>>[number];

const DAY_MS = 86_400_000;
/** Deliveries a webhook trigger keeps waiting, at most (`MAX_WAITING_DELIVERIES`, `triggers/webhooks.ts`). */
const MAX_WAITING = 100;
/** Items a poll on hold keeps waiting before it stops reading (`MAX_HELD_POLL_ITEMS`, there too). */
const MAX_HELD_POLL_ITEMS = 1_000;

/** The agent's triggers: what makes it work. Each opens its sheet; a manual one can go on a page. */
export function TriggerList({ agentId }: { agentId: string }) {
  const { t } = useTranslation("agents");
  const at = useAt();
  const stored = useStored();
  const format = useFormat();
  const triggers = useQuery(orpc.triggers.list.queryOptions({ input: { agentId } }));
  /** Since when a trigger is on hold, as of when the list was read: its time today, its day too before, its date and age from 7 days on. */
  function since(heldAt: Date): string {
    const read = new Date(triggers.dataUpdatedAt);
    const count = Math.floor((read.getTime() - heldAt.getTime()) / DAY_MS);
    if (count >= 7) return t("triggers.hold.days", { date: format.date(heldAt, { month: "short", day: "numeric" }), count });
    const today = format.date(read) === format.date(heldAt);
    return format.dateTime(heldAt, { ...(today ? {} : { weekday: "short" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }
  /** What a trigger does, in a line: how it starts and, for a schedule, when it next fires. */
  function summary(tr: Trigger): string {
    const c = tr.config;
    if (tr.waitsFor) return t("triggers.waitsFor", { person: tr.waitsFor });
    if (tr.heldAt && tr.enabled && c.kind !== "manual") {
      if (tr.waitingForBudget) return t("triggers.hold.budget");
      const held = t(`triggers.hold.since.${c.kind === "primitive" && c.tableId === "job" ? "job" : c.kind}`, { since: since(tr.heldAt) });
      return c.kind === "schedule" ? held : `${held} · ${t("triggers.hold.waiting", { count: tr.waiting ?? 0 })}`;
    }
    // Its new Jobs wait for a budget: "waiting", never "off", which loses what arrives.
    if (tr.waitingForBudget && tr.enabled) return t("triggers.summary.waitingForBudget");
    if (c.kind === "manual") return t(c.placement === "chat" ? "triggers.summary.chat" : "triggers.summary.button");
    if (c.kind === "primitive") {
      if (c.tableId === "job") return t(tr.enabled ? "jobTrigger.summary" : "jobTrigger.summaryPaused");
      // On, it still starts nothing while a condition no longer fits its table.
      if (tr.enabled && tr.conditionProblem) return t("change.conditionBroken", { reason: stored(tr.conditionProblem) ?? "" });
      return t(tr.enabled ? "triggers.summary.tableChange" : "triggers.summary.tableChangePaused");
    }
    if (c.kind === "webhook") return t(tr.enabled ? "triggers.summary.webhook" : "triggers.summary.webhookPaused");
    if (c.kind === "poll") return tr.enabled ? t("triggers.summary.poll", { action: c.action }) : t("triggers.summary.pollPaused");
    if (!tr.enabled) return t("triggers.summary.schedulePaused");
    return tr.nextFireAt ? t("triggers.summary.scheduleNext", { when: at(tr.nextFireAt, c.timezone), timezone: c.timezone }) : t("triggers.summary.schedule");
  }
  const navigate = useNavigate();
  const start = useMutation(
    orpc.jobs.start.mutationOptions({ onSuccess: ({ runId }) => void navigate({ to: "/settings/workflows/runs/$runId", params: { runId } }) }),
  );
  // To a manager, the agent's triggers they can't open: someone's private ones, each with its person and what it cost this month.
  const manages = useCan("oversee");
  const closed = useQuery({ ...orpc.triggers.closed.queryOptions(), enabled: manages });
  const month = useQuery({ ...orpc.spending.month.queryOptions(), enabled: manages && (closed.data ?? []).some((c) => c.agentId === agentId) });
  const shut = (closed.data ?? []).filter((c) => c.agentId === agentId);
  const below = useRef<HTMLDivElement>(null);
  // undefined: closed; null: a new trigger.
  const [open, setOpen] = useState<Trigger | null | undefined>(undefined);

  if (refused(triggers.error) || (triggers.error && !triggers.data))
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("triggers.failed")}
      </p>
    );
  if (!triggers.data) return null;
  return (
    <>
      {/* The same button with and without triggers: the focus goes back to it once the first one is created. */}
      <div className="mb-4 flex justify-end">
        <Button onClick={() => setOpen(null)}>
          <Plus aria-hidden />
          {t("triggers.new")}
        </Button>
      </div>
      {triggers.data.length === 0 ? (
        <Empty title={t("triggers.emptyTitle")} text={t("triggers.emptyText")} />
      ) : (
        <>
          <List>
            {triggers.data.map((tr) => {
              const last = tr.lastFires[0];
              return (
                <li key={tr.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-4">
                  <button type="button" id={lineId(tr)} onClick={() => setOpen(tr)} className="min-h-11 min-w-0 flex-1 text-left">
                    <span className="block truncate text-[15px] font-medium">{tr.name}</span>
                    <span className="block text-[13px] text-muted">{summary(tr)}</span>
                    {tr.heldAt && tr.enabled && tr.kind === "schedule" && (
                      <span className="block text-[13px] text-muted">{t("triggers.hold.scheduleOnce")}</span>
                    )}
                    {tr.heldAt && tr.enabled && tr.kind === "webhook" && (tr.waiting ?? 0) >= MAX_WAITING && (
                      <span className="block text-[13px] text-danger">{t("triggers.hold.webhookFull", { count: tr.waiting })}</span>
                    )}
                    {tr.heldAt && tr.enabled && tr.kind === "poll" && (tr.waiting ?? 0) >= MAX_HELD_POLL_ITEMS && (
                      <span className="block text-[13px] text-danger">{t("triggers.hold.pollFull", { max: format.number(MAX_HELD_POLL_ITEMS) })}</span>
                    )}
                    {last && (
                      <span className={`block text-[13px] ${last.status === "refused" ? "text-danger" : "text-faint"}`}>
                        {t(last.message ? "triggers.lastMessage" : "triggers.last", {
                          when: at(last.scheduledFor, tr.config.kind === "schedule" ? tr.config.timezone : "UTC"),
                          status: t(`triggers.fire.${last.status}`),
                          message: stored(last.message),
                        })}
                      </span>
                    )}
                  </button>
                  {tr.config.kind === "manual" && tr.config.placement === "button" && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={t("triggers.startLabel", { name: tr.name })}
                      disabled={!tr.enabled || start.isPending}
                      onClick={() => start.mutate({ triggerId: tr.id, timezone: localTimezone() })}
                    >
                      {t("triggers.start")}
                    </Button>
                  )}
                  {tr.config.kind === "manual" && <AddToPage form={{ type: "trigger-form", triggerId: tr.id }} name={tr.name} size="sm" />}
                  {tr.config.kind !== "manual" && tr.enabled && <HoldMenu trigger={tr} />}
                </li>
              );
            })}
          </List>
          {start.error && (
            <p role="alert" className="mt-3 text-[13px] text-danger">
              {start.error.message}
            </p>
          )}
          <DecidedBy triggers={triggers.data} />
        </>
      )}
      <DecidesFor agentId={agentId} />
      <div ref={below} tabIndex={-1} className="outline-none">
        {shut.length > 0 && <ClosedTriggers agentId={agentId} rows={shut} month={month.data} onDeleted={() => below.current?.focus()} />}
      </div>
      {/* Its recent fires as last read (after a drop from What waits, say); its fields keep what was typed. */}
      {open !== undefined && (
        <TriggerSheet
          key={open?.id ?? "new"}
          agentId={agentId}
          trigger={open ? (triggers.data?.find((t) => t.id === open.id) ?? open) : undefined}
          onClose={() => setOpen(undefined)}
        />
      )}
    </>
  );
}

/** The id of a trigger's line in the list, which gets the focus back once its release dialog closes. */
const lineId = (trigger: Trigger) => `trigger-line-${trigger.id}`;

/** The "…" menu of a trigger that starts by itself: Hold, at once, as it loses nothing; or Release, which asks. A refusal shows under the line. */
function HoldMenu({ trigger }: { trigger: Trigger }) {
  const { t } = useTranslation("agents");
  const [releasing, setReleasing] = useState(false);
  const hold = useMutation(orpc.triggers.hold.mutationOptions());
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t("triggers.hold.menu", { name: trigger.name })}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48 rounded-xl border-0 p-2 shadow-pop">
          {trigger.heldAt ? (
            <DropdownMenuItem onSelect={() => setReleasing(true)} className="text-[13px]">
              <Play aria-hidden /> {t("triggers.hold.release")}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={hold.isPending} onSelect={() => hold.mutate({ id: trigger.id })} className="text-[13px]">
              <Pause aria-hidden /> {t("triggers.hold.hold")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {hold.error && (
        <p role="alert" className="basis-full text-[13px] text-danger">
          {hold.error.message}
        </p>
      )}
      {releasing && <ReleaseTrigger trigger={trigger} line={() => document.getElementById(lineId(trigger))} onClose={() => setReleasing(false)} />}
    </>
  );
}

/** A manager's row for a private trigger: whose it is and its cost this month, nothing else, and its deletion. */
function ClosedTriggers({
  agentId,
  rows,
  month,
  onDeleted,
}: {
  agentId: string;
  rows: { id: string; owner: { name: string } | null }[];
  month: Awaited<ReturnType<typeof api.spending.month>> | undefined;
  /** Its row, and the button pressed, are gone. */
  onDeleted: () => void;
}) {
  const { t } = useTranslation("tools");
  const lines = month?.byAgent.find((a) => a.agentId === agentId)?.triggers ?? [];
  const client = useQueryClient();
  const opener = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const personOf = (r: (typeof rows)[number]) => r.owner?.name ?? t("own.access.someone");
  const asked = rows.find((r) => r.id === deleting);
  return (
    <List>
      {asked && (
        <DeleteTrigger
          trigger={{ id: asked.id, name: t("own.access.managerTrigger", { person: personOf(asked) }), enabled: false }}
          opener={opener}
          onCancel={() => setDeleting(null)}
          onDone={() => client.invalidateQueries({ queryKey: orpc.triggers.key() }).then(onDeleted)}
        />
      )}
      {rows.map((r) => {
        const spend = lines.find((l) => l.triggerId === r.id)?.spend;
        return (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-4 text-[14px]">
            <span>{t("own.access.managerRow", { person: personOf(r) })}</span>
            {spend && (
              <span className="text-muted">
                <SpendAmount spend={spend} />
              </span>
            )}
            <Button
              ref={r.id === deleting ? opener : undefined}
              variant="outline"
              size="sm"
              aria-label={t("own.access.managerDeleteNamed", { person: personOf(r) })}
              onClick={() => setDeleting(r.id)}
            >
              {t("own.access.managerDelete")}
            </Button>
          </li>
        );
      })}
    </List>
  );
}
