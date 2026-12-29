import { useMutation, useQuery } from "@tanstack/react-query";
import { type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { focusHolder, SeeWhatWaits } from "../spending/WhatWaits.tsx";
import { useCan } from "../../lib/can.ts";

type Held = Awaited<ReturnType<typeof api.workspace.held>>;

/** Whether the tab's workspace, or its automations, are on hold. Asked again on its own: a hold begins and ends while a page stays open. */
export const useHeld = () => useQuery({ ...orpc.workspace.held.queryOptions(), refetchInterval: 30_000 });

const DAY = 24 * 3600_000;
const DATE = { month: "short", day: "numeric" } as const;

/** Since when, in words: the time today ("9:12"), else its date, with the time until it is a week old, then its age ("Dec 2 (8 days)"). */
function useSince() {
  const { t } = useTranslation("shell");
  const format = useFormat();
  return (at: Date, { dateOnly = false } = {}) => {
    const now = new Date();
    if (at.toDateString() === now.toDateString()) return format.time(at);
    if (dateOnly) return t("automations.date", { date: format.date(at, DATE) });
    const days = Math.floor((now.getTime() - at.getTime()) / DAY);
    if (days >= 7) return t("automations.dateAge", { date: format.date(at, DATE), count: days });
    return t("automations.date", { date: format.dateTime(at, { ...DATE, hour: "numeric", minute: "2-digit" }) });
  };
}

/** At the top of every page while the workspace's automations are on hold: since when, by whom, how much waits and what goes on; a manager releases them there. */
export function AutomationsNotice({ held: { automationsHeldAt, automationsHeldBy: name, waiting } }: { held: Held }) {
  const { t } = useTranslation("shell");
  const format = useFormat();
  const since = useSince();
  const { current } = useWorkspaces();
  const manages = useCan("budgets");
  if (!automationsHeldAt || !waiting) return null;
  const at = { since: since(automationsHeldAt) };
  const { count, more, atLeast, stoppedPolls } = waiting;
  // Counted up to a bound: past it, "1,000+"; "at least" when not all that waits could be checked.
  const shown = `${format.number(count)}${more ? "+" : ""}`;
  return (
    <section
      aria-label={t("automations.region")}
      className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-b border-line bg-surface px-5 py-2.5 text-[14px]"
    >
      <p className="wrap-anywhere">
        {/* Announced alone, once: the count beside it changes as things come in. */}
        <span role="status">{name ? t("automations.held", { ...at, name }) : t("automations.heldNobody", at)}</span>{" "}
        {atLeast ? t("automations.waitingAtLeast", { count, shown }) : t("automations.waiting", { count, shown })}
        {stoppedPolls.length > 0 && <> {t("automations.stopped", { names: format.list(stoppedPolls), count: stoppedPolls.length })}</>}{" "}
        {t("automations.goesOn")}
      </p>
      {current && manages && (
        <div className="flex flex-wrap gap-2">
          <Release count={count} shown={atLeast ? t("automations.atLeast", { shown }) : shown} oldest={waiting.oldest} atLeast={atLeast} />
          <SeeWhatWaits budgets={[{ subject: { scope: "automations" }, period: "month", about: t("automations.region") }]} manages />
        </div>
      )}
    </section>
  );
}

function Release({ count, shown, oldest, atLeast }: { count: number; shown: string; oldest: Date | null; atLeast: boolean }) {
  const { t } = useTranslation("shell");
  const since = useSince();
  const release = useMutation(orpc.workspace.releaseAutomations.mutationOptions());
  return (
    <Asks
      label={t("automations.release.open")}
      // As it was when it opened: what comes in meanwhile changes neither its words nor its button.
      words={() => ({
        title: t("automations.release.title", { count, shown }),
        text: atLeast
          ? t("automations.release.textAtLeast")
          : count && oldest
            ? t("automations.release.text", { since: since(oldest, { dateOnly: true }) })
            : t("automations.release.nothing"),
        act: t("automations.release.act", { count, shown }),
        keep: t("automations.release.keep"),
      })}
      failed={t("automations.release.failed")}
      change={release}
    />
  );
}

/** Holds every automation of the workspace, for a manager, while neither they nor the workspace is on hold. */
export function HoldAutomations() {
  const { t } = useTranslation("shell");
  const { current } = useWorkspaces();
  const manages = useCan("budgets");
  const { data } = useHeld();
  const hold = useMutation(orpc.workspace.holdAutomations.mutationOptions());
  if (!current || !manages || !data || data.held || data.automationsHeldAt) return null;
  return (
    <Asks
      label={t("automations.hold.open")}
      words={() => ({
        title: t("automations.hold.title", { workspace: current.name }),
        text: t("automations.hold.text"),
        act: t("automations.hold.open"),
        keep: t("automations.hold.cancel"),
      })}
      failed={t("automations.hold.failed")}
      change={hold}
    />
  );
}

type Words = { title: string; text: string; act: string; keep: string };

/** A button that asks before it acts. Once it acted it is gone, and the page's main landmark takes the focus. */
function Asks({
  label,
  words,
  failed,
  change,
}: {
  label: string;
  words: () => Words;
  failed: string;
  change: { mutate: (input: undefined, on: { onSuccess: () => void }) => void; reset: () => void; isPending: boolean; isError: boolean };
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<Words | null>(null);
  return (
    <>
      <Button
        ref={opener}
        type="button"
        variant="outline"
        aria-haspopup="dialog"
        onClick={() => {
          change.reset();
          setAsked(words());
        }}
      >
        {label}
      </Button>
      {/* Kept open while the request is under way, so what it answers is shown here. */}
      <Dialog open={!!asked} onOpenChange={(next) => !next && !change.isPending && setAsked(null)}>
        {asked && (
          <DialogContent onCloseAutoFocus={(e) => returnFocus(e, opener)}>
            <DialogTitle>{asked.title}</DialogTitle>
            <DialogDescription>{asked.text}</DialogDescription>
            {change.isError && (
              <p role="alert" className="text-[13px] text-danger">
                {failed}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={change.isPending} onClick={() => setAsked(null)}>
                {asked.keep}
              </Button>
              <Button disabled={change.isPending} onClick={() => change.mutate(undefined, { onSuccess: () => setAsked(null) })}>
                {asked.act}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function returnFocus(e: Event, opener: RefObject<HTMLButtonElement | null>) {
  e.preventDefault();
  const main = document.querySelector("main");
  if (opener.current?.isConnected) opener.current.focus();
  else if (main) focusHolder(main);
}
