import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { createContext, type MouseEvent, type ReactNode, type RefObject, useContext, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { invalidatePaths } from "../../lib/query-client.ts";

type Waits = Awaited<ReturnType<typeof api.spending.waits>>;
type JobGroup = NonNullable<Waits["started"]>;
type Items = Waits["items"][number];
/** Whose budget, as `spending.waits` names it. */
export type WaitsSubject = Parameters<typeof api.spending.waits>[0]["subject"];
/** A reached budget the sheet opens on: whose, its period, and the words its opener says of it. */
export type WaitsBudget = { subject: WaitsSubject; period: "day" | "month"; about: string };

/** A budget's subject from its scope and its agent's or trigger's id. */
export const waitsSubject = (scope: "workspace" | "agent" | "trigger", id: string | null | undefined): WaitsSubject =>
  scope === "agent" ? { scope, agentId: id ?? "" } : scope === "trigger" ? { scope, triggerId: id ?? "" } : { scope };

/** Each control full width on a phone, stacked. */
const control = "w-full sm:w-auto";

/** What a stop or a drop changes: the groups, the budgets' reads and items, the Jobs, and the triggers' waiting fires. */
const CHANGED = ["spending", "questions", "runs", "jobs", "triggers"];

/** Whether a budget holds anything this reader is told of. */
const holdsAny = (w: Waits) => !!(w.started || w.triggers.length || w.workflowRuns || w.consults || w.items.length || w.otherJobs);

/** A confirmation as its opener named it: its words, and the action on exactly what it counted, which says what it did. */
type Asking = { title: string; body: string; act: string; keep: string; failed: string; run: () => Promise<string> };
type Opens = (e: MouseEvent<HTMLButtonElement>) => void;
/** What a budget's groups may ask: to stop a group's Jobs, to drop a trigger's items. */
type Askers = { stop: (runIds: string[]) => Opens; drop: (items: Items) => Opens };

/** What the reader opens the sheet on: these budgets, from this button (the focus goes back to it), reading as one who manages the workspace or not. */
type Opened = { budgets: WaitsBudget[]; manages: boolean };
/** Opens the host's sheet. */
const Host = createContext<((opened: Opened, from: HTMLElement) => void) | null>(null);

/** The router's navigations, as the host hears them: each as it starts and as it ends, and whether it goes to another place. */
type Navigations = { subscribe: (type: "onBeforeNavigate" | "onResolved", fn: (event: { hrefChanged: boolean }) => void) => () => void };

/**
 * The What waits sheet, outside the pages that open it (the app's shell holds one): what a stop or
 * a drop changes (a stopped Job's holds, a budget no longer reached) may take its opener away, never
 * the open sheet. Every navigation to another place closes it, as it starts and as it ends: the
 * page it was opened on goes, and one opened on a page still shown while another loads too.
 */
export function WhatWaitsHost({ navigations, children }: { navigations?: Navigations; children: ReactNode }) {
  const { t } = useTranslation("spending");
  // The budgets it shows, kept while it closes.
  // `opens` counts its openings: each mounts its content afresh, even one during the last one's slide-out.
  const [state, setState] = useState<Opened & { open: boolean; opens: number }>({ budgets: [], manages: false, open: false, opens: 0 });
  // Its opener, and what holds it (a dialog, else the page's main landmark), which takes the focus if the opener went.
  const opener = useRef<{ button: HTMLElement; holder: HTMLElement | null } | null>(null);
  // Closed by a navigation: the next page has the focus to give, not this sheet.
  const navigated = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!navigations) return;
    const close = ({ hrefChanged }: { hrefChanged: boolean }) => {
      if (!hrefChanged) return;
      navigated.current = true;
      setState((s) => ({ ...s, open: false }));
    };
    const off = [navigations.subscribe("onBeforeNavigate", close), navigations.subscribe("onResolved", close)];
    return () => {
      for (const unsubscribe of off) unsubscribe();
    };
  }, [navigations]);
  const open = (opened: Opened, from: HTMLElement) => {
    opener.current = { button: from, holder: from.closest<HTMLElement>('[role="dialog"], main') };
    navigated.current = false;
    setState((s) => ({ ...opened, open: true, opens: s.opens + 1 }));
  };
  return (
    <Host.Provider value={open}>
      {children}
      <Sheet open={state.open} onOpenChange={(next) => !next && setState((s) => ({ ...s, open: false }))}>
        <SheetContent
          key={state.opens}
          className="w-full overflow-y-auto bg-surface sm:max-w-md"
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const back = opener.current;
            if (navigated.current || !back) return;
            if (back.button.isConnected) back.button.focus();
            else if (back.holder?.isConnected) focusHolder(back.holder);
          }}
        >
          <SheetHeader className="px-6 pt-6">
            <SheetTitle ref={title} tabIndex={-1} className="text-[20px] tracking-tight">
              {t("waits.title")}
            </SheetTitle>
          </SheetHeader>
          <Groups budgets={state.budgets} manages={state.manages} title={title} open={state.open} />
        </SheetContent>
      </Sheet>
    </Host.Provider>
  );
}

/** Focuses what held a gone opener: a dialog takes it as it is; the page's main landmark only until the focus moves on, so clicks on its text never focus it. */
function focusHolder(holder: HTMLElement) {
  if (!holder.hasAttribute("tabindex")) {
    holder.setAttribute("tabindex", "-1");
    holder.addEventListener("blur", () => holder.removeAttribute("tabindex"), { once: true });
  }
  holder.focus({ preventScroll: true });
}

/**
 * "See what waits": opens a sheet of what reached budgets hold now, in groups, as `spending.waits`
 * reads them. Each group of Jobs may be stopped, and each trigger's waiting items dropped, after a
 * confirmation naming the counts it acts on. A paused Job opens it on every budget holding it.
 * Outside a `WhatWaitsHost`, it brings its own.
 */
export function SeeWhatWaits({
  budgets,
  manages,
  label,
  className,
}: {
  budgets: WaitsBudget[];
  /** The reader manages the workspace: what started work they can't stop is (another person's chat), said as such. */
  manages: boolean;
  label?: string;
  className?: string;
}) {
  const { t } = useTranslation("spending");
  const open = useContext(Host);
  if (budgets.length === 0) return null;
  if (!open)
    return (
      <WhatWaitsHost>
        <SeeWhatWaits budgets={budgets} manages={manages} label={label} className={className} />
      </WhatWaitsHost>
    );
  return (
    // A button, not a submit: openers sit in forms (an agent's settings, a trigger's sheet), which it must never save.
    <Button
      type="button"
      variant="outline"
      className={className}
      aria-label={label}
      aria-haspopup="dialog"
      onClick={(e) => open({ budgets, manages }, e.currentTarget)}
    >
      {t("waits.see")}
    </Button>
  );
}

/**
 * The open sheet's body: each budget's groups, read as it opens, and the one confirmation, which
 * outlives the group that opened it but never the sheet: closing (`open` false, while it slides
 * away) closes it too. With several budgets (a Job held by more than one), only those holding
 * something are shown, or that couldn't be read.
 */
function Groups({ budgets, manages, title, open }: Opened & { title: RefObject<HTMLHeadingElement | null>; open: boolean }) {
  const { t } = useTranslation("spending");
  const queryClient = useQueryClient();
  const counted = useCounted();
  const reads = useQueries({ queries: budgets.map((b) => orpc.spending.waits.queryOptions({ input: { subject: b.subject } })) });
  // Offline, a write fails at once, as its confirmation says, rather than waiting to run on reconnect.
  const stop = useMutation({ ...orpc.spending.stopJobs.mutationOptions(), networkMode: "always" });
  const drop = useMutation({ ...orpc.spending.dropItems.mutationOptions(), networkMode: "always" });
  const [asking, setAsking] = useState<Asking | null>(null);
  const [said, setSaid] = useState("");
  // The button that opened the confirmation, which gets the focus back when it is cancelled.
  const opener = useRef<HTMLElement | null>(null);
  // Read again once the write answered, without holding its confirmation on the reads.
  const reread = () => void invalidatePaths(queryClient, CHANGED);
  const ask =
    (a: Asking): Opens =>
    (e) => {
      opener.current = e.currentTarget;
      // A result said again, the same words, is announced again.
      setSaid("");
      setAsking(a);
    };
  // The ids are taken as the confirmation opens: a read meanwhile changes neither its words nor what it sends.
  const askers = (subject: WaitsSubject): Askers => ({
    stop: (runIds) =>
      ask({
        title: t("waits.stop.title", { count: runIds.length }),
        body: t("waits.stop.body"),
        act: t("waits.stop.act"),
        keep: t("waits.stop.keep"),
        failed: t("waits.stop.failed"),
        run: async () => {
          const { jobs } = await stop.mutateAsync({ subject, runIds });
          reread();
          return t("waits.stop.done", { count: jobs });
        },
      }),
    drop: ({ name, pollItemIds, tableChangeIds }) => {
      const list = counted(pollItemIds.length, tableChangeIds.length);
      return ask({
        title: t("waits.drop.title", { list, name }),
        body: t("waits.drop.body"),
        act: t("waits.drop.act"),
        keep: t("waits.drop.keep"),
        failed: t("waits.drop.failed"),
        run: async () => {
          const { items } = await drop.mutateAsync({ subject, pollItemIds, tableChangeIds });
          reread();
          // In its confirmation's words, unless some were no longer waiting.
          return items === pollItemIds.length + tableChangeIds.length ? t("waits.drop.doneList", { list }) : t("waits.drop.done", { count: items });
        },
      });
    },
  });
  const shown = budgets.flatMap((budget, i) => {
    const read = reads[i];
    return read && (budgets.length === 1 || !read.data || read.isError || holdsAny(read.data)) ? [{ budget, read }] : [];
  });
  return (
    <div className="flex flex-col gap-6 px-6 pb-6">
      {/* Kept in the accessibility tree, and live while the confirmation hides the rest of the page. */}
      <p role="status" aria-live="polite" className="text-[14px] empty:sr-only">
        {said}
      </p>
      {shown.map(({ budget, read }) => (
        <Budget key={JSON.stringify(budget.subject)} budget={budget} manages={manages} waits={read.data} failed={read.isError} ask={askers(budget.subject)} />
      ))}
      {shown.length === 0 && <p className="text-[14px]">{t("waits.nothing")}</p>}
      <Dialog open={!!asking && open} onOpenChange={(next) => !next && setAsking(null)}>
        {asking && open && (
          <Confirm
            asking={asking}
            opener={opener}
            title={title}
            onDone={(text) => {
              setSaid(text);
              setAsking(null);
            }}
          />
        )}
      </Dialog>
    </div>
  );
}

/** One budget's groups: its Jobs by who started them or by trigger, its waiting items by trigger, and what the reader may only count. */
function Budget({ budget, manages, waits: w, failed, ask }: { budget: WaitsBudget; manages: boolean; waits: Waits | undefined; failed: boolean; ask: Askers }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const counted = useCounted();
  const id = useId();
  // A day's work paused today; a month's, on a day of it.
  const when = (d: Date) =>
    budget.period === "day" ? format.time(d) : format.dateTime(d, { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
  const paused = (g: JobGroup) =>
    g.since ? t(`waits.pausedSince_${budget.period}`, { count: g.count, time: when(g.since) }) : t("waits.paused", { count: g.count });
  // Keyed by its title, a trigger's by its id: two triggers may share a name.
  const jobs = (g: JobGroup | null, name: string, lines: string[] = [], key = name) =>
    g && (
      <Group key={key} title={name} lines={[paused(g), ...lines]}>
        {g.runIds.length > 0 && <Opener label={t("waits.stop.open")} onClick={ask.stop(g.runIds)} />}
      </Group>
    );
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  // Started work the reader reads but can't stop: another person's chat to a manager, anyone else's to a member.
  const theirs = !!w?.started && w.started.runIds.length < w.started.count;
||||||| 018aaf210
  // Started work the reader reads but can't stop: another person's chat to a manager, anyone else's to a member.
  const theirs = !!w?.started && w.started.runIds.length < w.started.count;
  const other = w
    ? [...(w.other.jobs ? [t("waits.otherJobs", { count: w.other.jobs })] : []), ...(w.other.items ? [t("waits.otherItems", { count: w.other.items })] : [])]
    : [];
=======
  // Work the reader reads but can't stop: another person's chat to a manager, anyone else's to a member; a workflow run, to all but its starter.
  const theirs = (g: JobGroup | null | undefined) => !!g && g.runIds.length < g.count;
  const other = w
    ? [...(w.other.jobs ? [t("waits.otherJobs", { count: w.other.jobs })] : []), ...(w.other.items ? [t("waits.otherItems", { count: w.other.items })] : [])]
    : [];
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h3 id={id} className="text-[14px] text-muted">
        {budget.about}
      </h3>
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {t("waits.failed")}
        </p>
      )}
      {w && !failed && !holdsAny(w) && <p className="text-[14px]">{t("waits.nothing")}</p>}
      {w && (
        <>
          {jobs(w.started, t("waits.started"), theirs(w.started) ? [t(manages ? "waits.chatsTheirs" : "waits.ownOnly")] : [])}
          {w.triggers.map((g) => jobs(g, t("waits.jobsFrom", { name: g.deleted ? t("deleted", { name: g.name }) : g.name }), [], g.triggerId))}
          {jobs(w.workflowRuns, t("waits.workflowRuns"), theirs(w.workflowRuns) ? [t("waits.ownOnly")] : [])}
          {jobs(w.consults, t("waits.consults"))}
          {w.items.map((i) => (
            <Group
              key={`items:${i.triggerId}`}
              title={t("waits.itemsFrom", { name: i.name })}
              lines={[t(`waits.waiting_${budget.period}`, { list: counted(i.pollItems, i.tableChanges), first: when(i.firstSeen), last: when(i.lastSeen) })]}
            >
              {i.pollItemIds.length + i.tableChangeIds.length > 0 && <Opener label={t("waits.drop.open")} onClick={ask.drop(i)} />}
            </Group>
          ))}
          {w.otherJobs > 0 && <Group title={null} lines={[t("waits.otherJobs", { count: w.otherJobs })]} />}
        </>
      )}
    </section>
  );
}

/** "23 items and 2 table changes", as the budget item counts them; each left out when none. */
function useCounted() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (pollItems: number, tableChanges: number) =>
    format.list([
      ...(pollItems ? [t("budget.count.pollItems", { count: pollItems })] : []),
      ...(tableChanges ? [t("budget.count.tableChanges", { count: tableChanges })] : []),
    ]);
}

function Group({ title, lines, children }: { title: string | null; lines: string[]; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl bg-hover px-4 py-3">
      {title && <h4 className="text-[14px] font-medium">{title}</h4>}
      {lines.map((line) => (
        <p key={line} className="text-[13px] text-muted">
          {line}
        </p>
      ))}
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

function Opener({ label, onClick }: { label: string; onClick: Opens }) {
  return (
    <Button type="button" variant="outline" className={control} aria-haspopup="dialog" onClick={onClick}>
      {label}
    </Button>
  );
}

/**
 * A confirmation that opens on its safe choice, first. Cancelled, it gives the focus back to its
 * opener (or the sheet's title, if its group went meanwhile); once it acted, to the sheet's title,
 * since its opener may be gone once the groups are read again. It can't be dismissed while it acts.
 */
function Confirm({
  asking,
  opener,
  title,
  onDone,
}: {
  asking: Asking;
  opener: RefObject<HTMLElement | null>;
  title: RefObject<HTMLHeadingElement | null>;
  onDone: (said: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const acted = useRef(false);
  const safe = useRef<HTMLButtonElement>(null);
  const confirm = async () => {
    setPending(true);
    setFailed(false);
    let said: string;
    try {
      said = await asking.run();
    } catch {
      // Said, and left open to try again.
      setPending(false);
      setFailed(true);
      return;
    }
    acted.current = true;
    onDone(said);
  };
  const hold = (e: { preventDefault: () => void }) => {
    if (pending) e.preventDefault();
  };
  return (
    <DialogContent
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        safe.current?.focus();
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        (acted.current || !opener.current?.isConnected ? title.current : opener.current)?.focus();
      }}
      onEscapeKeyDown={hold}
      onInteractOutside={hold}
    >
      <DialogTitle>{asking.title}</DialogTitle>
      <DialogDescription>{asking.body}</DialogDescription>
      <div className="flex flex-col gap-2 sm:flex-row">
        <DialogClose asChild>
          <Button ref={safe} variant="outline" className={control} disabled={pending}>
            {asking.keep}
          </Button>
        </DialogClose>
        <Button variant="ghost" className={`${control} text-danger`} disabled={pending} onClick={() => void confirm()}>
          {asking.act}
        </Button>
      </div>
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {asking.failed}
        </p>
      )}
    </DialogContent>
  );
}
