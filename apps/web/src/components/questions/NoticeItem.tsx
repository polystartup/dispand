import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { answeredByAnother, answeredFirst, type OnDone } from "../../lib/refusal.ts";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import { useAmount, useResetDate } from "../spending/ThisMonth.tsx";
import { SeeWhatWaits, waitsSubject } from "../spending/WhatWaits.tsx";
import { JobLimitItem } from "./JobLimitItem.tsx";

export type NoticeEntry = Awaited<ReturnType<typeof api.questions.notices>>[number];
type Reached = Extract<NoticeEntry["notice"], { notice: "reached" }>;
type Answer = NonNullable<NoticeEntry["answer"]>;
type Waiting = NonNullable<NoticeEntry["waiting"]>;

/** What an export holds, who is told, and how a copy is loaded. */
const EXPORT_DOCS = "https://github.com/polystartup/dispand/blob/main/docs/user/workspace/export.md";
const LOAD_DOCS = `${EXPORT_DOCS}#load-a-copy`;

/** Each control full width on a phone, stacked. */
const control = "w-full sm:w-auto";

/** When a reached budget's work goes on, in its time zone: "at midnight", "on 1 December", for its words and its Wait. */
function useReset() {
  const { t } = useTranslation("questions");
  const resetDate = useResetDate();
  return (notice: Pick<Reached, "period" | "end" | "timeZone">) => {
    const date = resetDate(new Date(notice.end), notice.timeZone);
    const zoned = notice.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
    const reset =
      notice.period === "day" ? t(zoned ? "budget.reset.dayZoned" : "budget.reset.day", { zone: notice.timeZone }) : t("budget.reset.month", { date });
    return { reset, date, until: (key: "wait" | "waited") => t(`budget.${key}.${notice.period}`, { date }) };
  };
}

type Other = NonNullable<NoticeEntry["others"]>[number];

/**
 * The other limits on a reached budget's work, as its open item reads them now: one line each
 * ("This workspace: $8.10 of $10 this month · resets on December 1", or "…: reached · pauses until
 * midnight"), the trigger spending most, and, when another is reached too, what a top-up of this
 * one leaves held: "Its work still waits: the workspace budget is reached too, until December 1."
 */
function useOthers() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const resetOf = useReset();
  return (entry: NoticeEntry, notice: Reached, timeZone: string) => {
    const others = entry.others ?? [];
    // Midnight in the budget time zone, named when it isn't the reader's.
    const zone = timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone ? "" : ` (${timeZone})`;
    const named = (o: Other) =>
      o.scope === "agent" ? o.name : o.scope === "trigger" ? t("budget.others.trigger", { name: o.name }) : t(`budget.others.${o.scope}`);
    const lines = others.map((o) => {
      const { reset, date } = resetOf({ period: o.period, end: new Date(o.resetsAt).toISOString(), timeZone });
      return o.reached
        ? t(`budget.others.reached.${o.period}`, { name: named(o), date, zone })
        : t("budget.others.under", {
            name: named(o),
            spent: format.money.spend(o.limitMicros - o.leftMicros),
            limit: format.money.spend(o.limitMicros),
            period: t(`budget.others.period.${o.period}`),
            reset,
          });
    });
    // The limits that hold all of this budget's work (the workspace's over an agent's or a trigger's,
    // an agent's over its trigger's), spent: a top-up of this one leaves it held until the latest of their resets.
    const contains = (o: Other) =>
      (o.scope === "workspace" && (notice.scope === "agent" || notice.scope === "trigger")) || (o.scope === "agent" && notice.scope === "trigger");
    const holding = others.filter((o) => contains(o) && o.leftMicros === 0);
    const last = holding.reduce<(typeof holding)[number] | null>((l, o) => (!l || new Date(o.resetsAt) > new Date(l.resetsAt) ? o : l), null);
    const still = last
      ? t(`budget.still.${last.period}`, {
          count: holding.length,
          list: format.list(holding.map((o) => t(`budget.still.names.${o.scope}`, { name: o.scope === "agent" || o.scope === "trigger" ? o.name : "" }))),
          date: resetOf({ period: last.period, end: new Date(last.resetsAt).toISOString(), timeZone }).date,
          zone,
        })
      : null;
    const top = entry.topTrigger ? t("budget.topTrigger", { name: entry.topTrigger.name, amount: format.money.spend(entry.topTrigger.spentMicros) }) : null;
    return { lines, still, top, last };
  };
}

/** What a reached budget holds, as counts naming nothing: "Paused: 3 Jobs and 1 chat. Waiting: 23 items.", each part left out when empty. */
function useHeld() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (waiting: Waiting | undefined) => {
    if (!waiting) return [];
    const of = (kinds: (keyof Waiting)[]) => kinds.filter((k) => waiting[k] > 0).map((k) => t(`budget.count.${k}`, { count: waiting[k] }));
    const paused = of(["jobs", "chats", "consults", "workflowRuns"]);
    const held = of(["pollItems", "tableChanges"]);
    return [
      ...(paused.length ? [t("budget.body.paused", { list: format.list(paused) })] : []),
      ...(held.length ? [t("budget.body.waiting", { list: format.list(held) })] : []),
    ];
  };
}

/**
 * What a member reads of a reached budget's answered item (`chosenOf` in the domain's `spending/items.ts`):
 * "Ana chose to wait until midnight.", "Ana let it spend $10 more."
 */
export function useChosen() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const resetOf = useReset();
  return (chosen: { name: string; answer: Answer; period: Reached["period"]; end: string; timeZone: string }) => {
    const { name, answer } = chosen;
    if (answer.action === "topped-up") return t("budget.chose.toppedUp", { name, amount: format.money.limit(answer.cents) });
    // Waited, or muted: they chose to wait, and not to be told again this month.
    return t(`budget.chose.waited.${chosen.period}`, { name, date: resetOf(chosen).date });
  };
}

/** What an automations hold's notice says: who held them, while they may still open the workspace, a link to Spending, acknowledged or released. */
function useAutomationsHeldWords() {
  const { t } = useTranslation("questions");
  return (entry: NoticeEntry, open: boolean) => {
    const { name = null, workspace = "" } = entry.heldBy ?? {};
    return {
      title: name ? t("notice.automationsHeld.title", { name, workspace }) : t("notice.automationsHeld.titleNobody", { workspace }),
      text: open ? [t("notice.automationsHeld.text")] : [],
      lines: [],
      link: t("notice.openSpending"),
      act: t("notice.acknowledge"),
      acted: t("notice.acknowledged"),
      mute: null,
      others: [] as string[],
      still: null,
      failed: t("notice.acknowledgeFailed"),
      done: entry.answer?.action === "released" ? t("notice.automationsHeld.released") : t("notice.acknowledged"),
    };
  };
}

/** What an export's or an import's notice says: who made it, of which workspace, when, and why an export was made. */
function useCopyWords() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (notice: Extract<NoticeEntry["notice"], { notice: "exported" | "imported" }>) => ({
    title: t(`notice.${notice.notice}.title`, {
      ...{ owner: notice.by ?? t("notice.exported.someone"), workspace: notice.workspace, date: format.date(notice.at) },
    }),
    text: notice.notice === "exported" ? [t(`notice.exported.${notice.purpose}`, { workspace: notice.workspace })] : [],
    lines: [],
    link: null,
    act: t("notice.acknowledge"),
    acted: t("notice.acknowledged"),
    mute: null,
    others: [] as string[],
    still: null,
    failed: t("notice.acknowledgeFailed"),
    done: t("notice.acknowledged"),
  });
}

/**
 * What an access item says: the trigger or scheduled workflow that waits for its person to get access back, what they may no longer
 * open (the agent by name only while they may open it, or the account its poll reads), and whom to ask. Never acknowledged: it closes as a tick finds access back.
 */
function useAccessHeldWords() {
  const { t } = useTranslation("questions");
  return (entry: NoticeEntry, notice: Extract<NoticeEntry["notice"], { notice: "accessHeld" }>, open: boolean) => {
    const { name = null, agent = null, ask = null } = entry.access ?? {};
    const title =
      notice.closed === "account"
        ? name
          ? t("notice.accessHeld.account", { name })
          : t("notice.accessHeld.accountNobody")
        : notice.closed !== "agent"
          ? t(`notice.accessHeld.${notice.source.kind === "workflow" ? "workflow" : "trigger"}`)
          : notice.source.kind === "workflow"
            ? name
              ? t("notice.accessHeld.workflowAgent", { name })
              : t("notice.accessHeld.workflow")
            : !name
              ? t("notice.accessHeld.agentNobody")
              : agent
                ? t("notice.accessHeld.agentNamed", { name, agent })
                : t("notice.accessHeld.agent", { name });
    return {
      title,
      text: open ? [t("notice.accessHeld.text"), ask ? t("notice.accessHeld.ask", { name: ask }) : t("notice.accessHeld.askManager")] : [],
      lines: [],
      link: null,
      act: null,
      acted: "",
      mute: null,
      others: [] as string[],
      still: null,
      failed: t("notice.acknowledgeFailed"),
      done: t("notice.accessHeld.released"),
    };
  };
}

/** What a plugin scan's notice says: fixed words, its plugin and who installed it read now, a link to the plugin, acknowledged. */
function usePluginScanWords() {
  const { t } = useTranslation("questions");
  return (entry: NoticeEntry, notice: Extract<NoticeEntry["notice"], { notice: "pluginScan" }>) => {
    const plugin = entry.plugin?.name ?? "";
    const by = entry.plugin?.by;
    const late = notice.scan === "lateWarnings";
    const off = notice.scan === "autoOff" || notice.scan === "notesOff" ? notice.scan : null;
    const title = late ? t("notice.lateScan.title", { plugin, count: notice.count }) : t(off ? `notice.${off}.title` : "notice.malware.title", { plugin });
    const text = late
      ? by
        ? t("notice.lateScan.text", { name: by.name })
        : t("notice.lateScan.textSomeone")
      : t(off ? `notice.${off}.text` : entry.plugin?.withheld ? "notice.malware.textNative" : "notice.malware.text");
    return {
      title,
      text: [text],
      lines: [],
      link: t("notice.openPlugin"),
      plugin: entry.plugin?.id,
      act: t("notice.acknowledge"),
      acted: t("notice.acknowledged"),
      mute: null,
      others: [] as string[],
      still: null,
      failed: t("notice.acknowledgeFailed"),
      done: t("notice.acknowledged"),
    };
  };
}

/** What an item of Jobs at their limit per Job says: which, what waits while it is open, and how it was closed. */
function useJobLimitWords() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return ({ status, answer, jobLimit }: NoticeEntry, { source, agentName: agent = "" }: Extract<NoticeEntry["notice"], { notice: "jobLimit" }>) => {
    const jobs = jobLimit?.jobs ?? [];
    const count = jobs.length;
    // One running past a lowered limit waits only at its next model call.
    const held = jobs.every((j) => j.paused);
    let title = count
      ? t("jobLimit.title", { count, agent, limit: format.money.limit(jobs[0]!.limitCents) })
      : // Closed, its Jobs aren't on it any more.
        t("jobLimit.titleThen", { agent });
    let waits = [t(held ? "jobLimit.text" : "jobLimit.running")];
    if (source.kind === "gone") {
      title = t("jobLimit.gone");
      waits = [];
    } else if (source.kind === "conversation") {
      // Of a conversation they can't read: that a private one paused, and since when, as a budget's item says it.
      const since = jobs[0]?.pausedAt;
      title = t("jobLimit.private");
      waits = [...(since ? [t("budget.reopened.private", { time: format.time(since) })] : []), t(since ? "jobLimit.privateText" : "jobLimit.privateNext")];
    }
    let done = t("jobLimit.done.released");
    if (answer?.action === "let-go-on") done = t("jobLimit.done.letGoOn", { amount: format.money.limit(answer.cents) });
    else if (answer?.action === "stopped") done = t("jobLimit.done.stopped");
    return { title, text: status === "pending" ? waits : [], done };
  };
}

/** What a notice says: its title, its text, lines under it, the link it offers, its action while it waits, what that action does, and how it was closed. */
function useNoticeWords() {
  const { t } = useTranslation("questions");
  const { t: ts } = useTranslation("spending");
  const format = useFormat();
  const amount = useAmount();
  const resetDate = useResetDate();
  const resetOf = useReset();
  const heldOf = useHeld();
  const othersOf = useOthers();
  const jobLimitOf = useJobLimitWords();
  const pluginScanOf = usePluginScanWords();
  const automationsHeldOf = useAutomationsHeldWords();
  const accessHeldOf = useAccessHeldWords();
  const copyOf = useCopyWords();
  return (entry: NoticeEntry) => {
    const notice = entry.notice;
    // Once closed, it says what happened, and nothing of what waits now.
    const open = entry.status === "pending";
    switch (notice.notice) {
      case "warned": {
        const { line, split } = amount({ estimatedMicros: notice.estimatedMicros, subscriptionMicros: notice.subscriptionMicros, limitCents: null });
        const month = format.date(notice.start, { month: "long", timeZone: notice.timeZone });
        const text = t("notice.warned.text", {
          amount: line,
          limit: format.money.limit(notice.limitCents),
          date: resetDate(new Date(notice.end), notice.timeZone),
        });
        // The subscription-use line once, when the amount holds some.
        const lines = [...(split ? [split] : []), ...(notice.subscriptionMicros > 0 ? [ts("subscriptionUse")] : [])];
        return {
          title: t("notice.warned.title", { month }),
          text: [text],
          lines,
          link: t("notice.openSpending"),
          act: t("notice.acknowledge"),
          acted: t("notice.acknowledged"),
          mute: null,
          others: [] as string[],
          still: null,
          failed: t("notice.acknowledgeFailed"),
          done: t("notice.acknowledged"),
        };
      }
      case "reached": {
        const { lines: others, still, top, last } = othersOf(entry, notice, entry.timeZone ?? notice.timeZone);
        // Its work goes on at the latest reset of the limits holding it: this one's, or a later one's.
        const goesOnAt =
          last && new Date(last.resetsAt) > new Date(notice.end)
            ? { period: last.period, end: new Date(last.resetsAt).toISOString(), timeZone: entry.timeZone ?? notice.timeZone }
            : notice;
        const { reset } = resetOf(goesOnAt);
        // Its own reset for what a person chooses: what its answer keeps.
        const { until } = resetOf(notice);
        const a = notice.amounts;
        // Held with its period not spent: only the next call's worst case didn't fit what was left.
        const short = !!a && a.estimatedMicros + a.subscriptionMicros < a.limitCents * 10_000;
        const head = short ? "budget.titleShort" : "budget.title";
        const title =
          notice.scope === "workspace"
            ? t(`${head}.workspace`)
            : t(`${head}.${notice.scope}.${notice.period}`, {
                agent: (notice.scope === "trigger" ? notice.agentName : notice.name) ?? "",
                trigger: notice.name ?? "",
              });
        const answer = entry.answer;
        const done =
          answer?.action === "waited"
            ? until("waited")
            : answer?.action === "muted"
              ? t("budget.muted")
              : answer?.action === "topped-up"
                ? t(`budget.toppedUp.${notice.period}`, { amount: format.money.limit(answer.cents) })
                : answer?.action === "raised"
                  ? answer.budget
                    ? t(`budget.raised.${answer.budget.period}`, { amount: format.money.limit(answer.budget.cents) })
                    : t("budget.removed")
                  : t("budget.wentOn", { reset });
        const spent = a ? amount({ estimatedMicros: a.estimatedMicros, subscriptionMicros: a.subscriptionMicros, limitCents: a.limitCents }) : null;
        const body = spent
          ? [
              a?.reserveMicros != null
                ? t("budget.body.reserve", { amount: spent.line, reserve: format.money.spend(a.reserveMicros) })
                : t("budget.body.amount", { amount: spent.line }),
              t(short ? "budget.body.pausedAt" : "budget.body.reached", { time: format.time(notice.reachedAt) }),
              ...heldOf(entry.waiting),
            ].join(" ")
          : null;
        // Opened again for a person's own work: what paused, and since when, never whose; once closed, only when it did.
        const reopened = notice.reopened
          ? t(`budget.${open ? "reopened" : "reopenedThen"}.${notice.reopened.kind}`, { time: format.time(notice.reopened.since) })
          : null;
        return {
          title,
          text: [...(reopened ? [reopened] : []), ...(body ? [body] : []), ...(open ? [t("budget.goesOn", { reset })] : [])],
          // The subscription-use line once, when the amount holds some.
          lines: [...(spent?.split ? [spent.split] : []), ...(a && a.subscriptionMicros > 0 ? [ts("subscriptionUse")] : []), ...(top ? [top] : [])],
          others,
          still,
          link: t("notice.changeBudget"),
          act: until("wait"),
          // What the work does now: it waits until the latest reset holding it, whatever this budget's own.
          acted: t(`budget.done.waited.${goesOnAt.period}`, { date: resetOf(goesOnAt).date }),
          // An agent's or a trigger's: not told again this month.
          mute: notice.scope === "agent" || notice.scope === "trigger" ? t("budget.mute") : null,
          failed: t("budget.waitFailed"),
          done,
        };
      }
      // Jobs held at their limit per Job: answered by letting them go on or stopping them, never acknowledged.
      case "jobLimit":
        return {
          ...jobLimitOf(entry, notice),
          lines: [],
          link: t("jobLimit.changeLimit"),
          act: null,
          acted: "",
          mute: null,
          others: [] as string[],
          still: null,
          failed: t("jobLimit.failed"),
        };
      // A scan that finished after its plugin was installed: fixed words, the plugin and who installed it read now.
      case "pluginScan":
        return pluginScanOf(entry, notice);
      case "exported":
      case "imported":
        return copyOf(notice);
      case "automationsHeld":
        return automationsHeldOf(entry, open);
      case "accessHeld":
        return accessHeldOf(entry, notice, open);
      // The upgrade notice (unnamed here: a web file naming that word is taken for a WebSocket upgrade, `server/upgrade-entries.test.ts`).
      default: {
        const values = { budget: format.money.limit(notice.budgetCents), jobLimit: format.money.limit(notice.jobLimitCents) };
        const text = t("notice.upgrade.text", values);
        return {
          title: t("notice.upgrade.title", values),
          text: [text],
          lines: [],
          link: t("notice.changeBudget"),
          act: t("notice.acknowledge"),
          acted: t("notice.acknowledged"),
          mute: null,
          others: [] as string[],
          still: null,
          failed: t("notice.acknowledgeFailed"),
          done: t("notice.acknowledged"),
        };
      }
    }
  };
}

/**
 * A top-up of a reached budget for its period only, as a manager answers its item: prefilled with a
 * quarter of its limit rounded up to a whole dollar, the currency outside the value.
 */
function TopUp({
  questionId,
  notice,
  still,
  onDone,
}: {
  questionId: string;
  notice: Reached & { amounts: NonNullable<Reached["amounts"]> };
  /** What still holds its work once it is topped up, said before it is, and in what it announces. */
  still: string | null;
  onDone?: OnDone;
}) {
  const { t, i18n } = useTranslation("questions");
  const { t: ts } = useTranslation("spending");
  const format = useFormat();
  const id = useId();
  const [value, setValue] = useState(() => amountText(Math.max(100, Math.ceil(notice.amounts.limitCents / 400) * 100), i18n.language));
  const cents = parseCents(value);
  const valid = cents !== null && cents > 0;
  const invalid = ts("workspace.invalidAmount", { max: format.money.limit(MAX_CENTS) });
  const topUp = useMutation(
    orpc.spending.topUp.mutationOptions({
      // What it did, as the server found it once the top-up let go what it could: some of its work may still wait on another limit.
      onSuccess: (done, input) => {
        const amount = format.money.limit(input.cents);
        onDone?.(
          !done.stillWaits
            ? t(`budget.done.toppedUp.${notice.period}`, { amount })
            : still
              ? t(`budget.done.toppedUpHeld.${notice.period}`, { amount, still })
              : t(`budget.done.toppedUpWaits.${notice.period}`, { amount }),
        );
      },
      onError: answeredByAnother(onDone),
    }),
  );
  const subject =
    notice.scope === "agent"
      ? { scope: "agent" as const, agentId: notice.agentId ?? "" }
      : notice.scope === "trigger"
        ? { scope: "trigger" as const, triggerId: notice.triggerId ?? "" }
        : { scope: "workspace" as const };
  return (
    <>
      {still && (
        <p id={`${id}-still`} className="text-[13px]">
          {still}
        </p>
      )}
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          // Bound to this item: refused once it was answered, or if its period ended meanwhile.
          if (valid) topUp.mutate({ subject, cents, questionId });
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor={id} className="text-[13px] text-muted">
            {t(`budget.topUpLabel.${notice.period}`)}
          </label>
          <MoneyInput
            id={id}
            value={value}
            onChange={setValue}
            aria-invalid={!valid || undefined}
            aria-describedby={valid ? undefined : `${id}-invalid`}
            className="w-full sm:w-32"
          />
        </div>
        <Button type="submit" className={control} disabled={!valid || topUp.isPending} aria-describedby={still ? `${id}-still` : undefined}>
          {t(`budget.topUp.${notice.period}`, { amount: format.money.limit(valid ? cents : 0) })}
        </Button>
        {!valid && (
          <p id={`${id}-invalid`} className="text-[13px] text-danger">
            {invalid}
          </p>
        )}
        {topUp.isError && (
          <p role="alert" className="text-[13px] text-danger">
            {/* Answered meanwhile, or its budget changed: what it shows now is read again (`onSettled`). */}
            {answeredFirst(topUp.error) ?? ((topUp.error as { code?: string }).code === "CONFLICT" ? t("budget.topUpChanged") : t("budget.topUpFailed"))}
          </p>
        )}
      </form>
    </>
  );
}

/**
 * A notice of the Inbox: what it tells, a link to where its budget lives, and its actions while it
 * waits, the first answer settling it for everyone who manages the workspace; then how it was closed, by whom and when. `onDone` hears what an action did, for the Inbox to say.
 */
export function NoticeItem({ notice: askedNotice, onDone }: { notice: NoticeEntry; onDone?: OnDone }) {
  // Shown with its hidden characters written out (`visibleText`).
  const notice = visibleDeep(askedNotice);
  const { t } = useTranslation("questions");
  const { t: ts } = useTranslation("spending");
  const format = useFormat();
  const words = useNoticeWords()(notice);
  const managersChange = ts("workspace.managersChange");
  const acknowledge = useMutation(
    orpc.questions.acknowledge.mutationOptions({
      onSuccess: () => onDone?.(words.acted),
      onError: answeredByAnother(onDone),
    }),
  );
  const mute = useMutation(
    orpc.questions.mute.mutationOptions({
      onSuccess: () => onDone?.(t("budget.muted")),
      onError: answeredByAnother(onDone),
    }),
  );
  const open = notice.status === "pending";
  const n = notice.notice;
  // A budget's item goes to a manager, who may top it up; a private agent's to its owner, who may not unless they manage the workspace.
  const topUp = n.notice === "reached" && n.amounts && !notice.managersChange ? { ...n, amounts: n.amounts } : null;
  // What a reached budget holds, from its item.
  const waits =
    n.notice === "reached" ? { subject: waitsSubject(n.scope, n.scope === "agent" ? n.agentId : n.triggerId), period: n.period, about: words.title } : null;
  return (
    <article aria-label={t("notice.label", { title: words.title })} className="rounded-3xl bg-paper p-4 sm:p-6 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("notice.tag")}</span>
        <span>{format.dateTime(notice.createdAt)}</span>
      </p>
      <h3 tabIndex={-1} className="text-[15px] font-medium">
        {words.title}
      </h3>
      {words.text.map((text) => (
        <p key={text} className="mt-1 text-[14px]">
          {text}
        </p>
      ))}
      {words.lines.map((line) => (
        <p key={line} className="mt-1 text-[13px] text-muted">
          {line}
        </p>
      ))}
      {open && words.others.length > 0 && (
        <div className="mt-2 text-[13px] text-muted">
          <p>{t("budget.others.title")}</p>
          <ul className="list-disc pl-5">
            {words.others.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {open ? (
        <div className="mt-4 flex flex-col gap-3">
          {topUp && <TopUp questionId={notice.id} notice={topUp} still={words.still} onDone={onDone} />}
          {n.notice === "jobLimit" && notice.jobLimit && <JobLimitItem questionId={notice.id} notice={n} {...notice.jobLimit} onDone={onDone} />}
          {notice.managersChange && <p className="text-[13px] text-muted">{managersChange}</p>}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            {words.act && (
              <Button variant="outline" className={control} disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ questionId: notice.id })}>
                {words.act}
              </Button>
            )}
            {waits && <SeeWhatWaits budgets={[waits]} manages={!notice.managersChange} className={control} />}
            {words.mute && (
              <Button variant="outline" className={control} disabled={mute.isPending} onClick={() => mute.mutate({ questionId: notice.id })}>
                {words.mute}
              </Button>
            )}
            {(n.notice === "exported" || n.notice === "imported") && (
              <Button variant="outline" asChild className={control}>
                <a href={n.notice === "exported" ? EXPORT_DOCS : LOAD_DOCS} target="_blank" rel="noreferrer">
                  {t(`notice.${n.notice}.docs`)}
                </a>
              </Button>
            )}
            {words.link && (
              <Button variant="outline" asChild className={control}>
                {"plugin" in words && typeof words.plugin === "string" && words.plugin ? (
                  <Link to="/settings/plugins/installed" search={{ plugin: words.plugin }}>
                    {words.link}
                  </Link>
                ) : (
                  <Link to="/settings/spending">{words.link}</Link>
                )}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <p className="mt-3 text-[13px] text-faint">
          {words.done}
          {notice.answeredBy && ` · ${notice.answeredBy.you ? t("notice.byYou") : t("notice.by", { name: notice.answeredBy.name })}`}
          {notice.answeredAt ? ` · ${format.dateTimeSeconds(notice.answeredAt)}` : ""}
        </p>
      )}
      {(acknowledge.isError || mute.isError) && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {answeredFirst(acknowledge.error ?? mute.error) ?? words.failed}
        </p>
      )}
    </article>
  );
}
