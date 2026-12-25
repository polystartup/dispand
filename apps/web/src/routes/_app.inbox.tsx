import { type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type FailureEntry, FailureItem } from "../components/questions/FailureItem.tsx";
import type { FailingPoll, HeldRunner, LostSignIn } from "../components/questions/StuckItem.tsx";
import { InboxItem } from "../components/questions/InboxItem.tsx";
import { NoticeItem } from "../components/questions/NoticeItem.tsx";
import { Empty } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { notificationPermission } from "../components/shell/NotificationsBell.tsx";
import { NotifyPrompt, PUSH_ON } from "../components/shell/NotifyPrompt.tsx";
import { api, orpc } from "../lib/api.ts";
import { useFormat } from "../lib/format.ts";
import { loadPart } from "../lib/chunk-reload.ts";
import { currentSubscription, iosOutsideHomeScreen, pushSupported, refreshDevice, turnOffDevice, turnOnDevice } from "../lib/push.ts";
import { useWaitingSetups } from "../lib/waiting-setups.ts";

// Its rows are the setup card's, which bring the chat stack: loaded once an entry needs them.
const StuckSignIn = lazy(() => loadPart(() => import("../components/questions/StuckItem.tsx").then((m) => ({ default: m.StuckSignIn }))));
const StuckPoll = lazy(() => loadPart(() => import("../components/questions/StuckItem.tsx").then((m) => ({ default: m.StuckPoll }))));
const StuckRunner = lazy(() => loadPart(() => import("../components/questions/StuckItem.tsx").then((m) => ({ default: m.StuckRunner }))));
const SetupItem = lazy(() => loadPart(() => import("../components/questions/SetupItem.tsx").then((m) => ({ default: m.SetupItem }))));

// `item`: the one a push was about (`public/sw.js`), scrolled to once the list shows. `actor`: the agent whose inbox is shown, none for yours.
export const Route = createFileRoute("/_app/inbox")({
  component: Inbox,
  validateSearch: z.object({ item: z.string().optional(), actor: z.string().optional() }),
});

const NotLoaded = ({ children }: { children: string }) => (
  <p role="alert" className="text-[14px] text-danger">
    {children}
  </p>
);

/**
 * What needs you: every Question and Approval that waits, answerable in place, your conversations' setups with a step
 * for you, and your runs that failed by themselves until you acknowledge them; then what is done. Or an agent's inbox, read-only.
 */
function Inbox() {
  const { t } = useTranslation("questions");
  const { item, actor } = Route.useSearch();
  const navigate = Route.useNavigate();
  const agents = useQuery(orpc.agents.list.queryOptions());
  const items = useQuery(orpc.questions.list.queryOptions({ input: { status: "all", ...(actor ? { agentId: actor } : {}) } }));
  // An answer another person gave to the caller's personal action waits for them, with what is pending.
  const waiting = (q: NonNullable<typeof items.data>[number]) => q.status === "pending" || q.yoursToConsent === true;
  const open = items.data?.filter(waiting) ?? [];
  const done = items.data?.filter((q) => !waiting(q)) ?? [];
  // Your own failures and notices, not an agent's inbox's.
  const failures = useQuery({ ...orpc.runs.failures.queryOptions(), enabled: !actor });
  const failed = actor ? [] : (failures.data ?? []);
  // Read again each minute too: a runner becomes stuck by time alone, which no Inbox change says.
  const stuckList = useQuery({ ...orpc.questions.stuck.queryOptions(), enabled: !actor, refetchInterval: 60_000 });
  const stuckCount = actor ? 0 : (stuckList.data?.signIns.length ?? 0) + (stuckList.data?.runners.length ?? 0) + (stuckList.data?.polls.length ?? 0);
  const toldList = useQuery({ ...orpc.questions.notices.queryOptions({ input: { status: "all" } }), enabled: !actor });
  const told = actor ? [] : (toldList.data ?? []);
  const setupList = useWaitingSetups(!actor);
  const setups = actor ? [] : (setupList.data ?? []);
  // With the questions, newest first: what waits by when it came, what is done by when it was.
  const newest = (a: { at: Date }, b: { at: Date }) => new Date(b.at).getTime() - new Date(a.at).getTime();
  const waitingNow = [
    ...open.map((q) => ({ id: q.id, at: q.createdAt, show: () => <InboxItem item={q} {...noticesOf(q.id)} /> })),
    ...told.filter((n) => n.status === "pending").map((n) => ({ id: n.id, at: n.createdAt, show: () => <NoticeItem notice={n} onDone={acted(n.id)} /> })),
    ...setups.map((s) => ({
      id: s.runId,
      at: s.at,
      show: () => (
        <Suspense fallback={null}>
          <SetupItem entry={s} onChanged={() => void setupList.refetch()} onGone={acted(s.runId)} />
        </Suspense>
      ),
    })),
  ].sort(newest);
  const doneNow = [
    ...done.map((q) => ({ at: q.answeredAt ?? q.createdAt, q, n: undefined })),
    ...told.filter((n) => n.status !== "pending").map((n) => ({ at: n.answeredAt ?? n.createdAt, q: undefined, n })),
  ].sort(newest);
  // What answers to a plugin update's items couldn't make, by question: kept here, as an answered Approval moves from Waiting to Done.
  const [notices, setNotices] = useState<Record<string, string[]>>({});
  const noticesOf = (id: string) => ({
    notices: notices[id],
    onNotices: (said: string[]) => setNotices((prev) => ({ ...prev, [id]: [...(prev[id] ?? []), ...said] })),
  });
  // Scrolled to once it shows, whichever list brings it (a notice comes with the notices).
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    const shown = item && scrolled.current !== item ? document.getElementById(`item-${item}`) : null;
    if (!shown) return;
    shown.scrollIntoView({ block: "center" });
    scrolled.current = item ?? null;
  }, [item, items.data, toldList.data]);
  // After an action on a notice or a setup: what it did, said as a polite status (shown when another person had
  // answered it `first`, as nothing the reader did says it), and focus on the next waiting
  // item's heading, or on Done's once none is left (there once the lists are read again).
  const [said, setSaid] = useState({ text: "", first: false });
  const focusTo = useRef<string | null>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const acted =
    (id: string) =>
    (text: string, first = false) => {
      const ids = waitingNow.map((e) => e.id);
      const at = ids.indexOf(id);
      focusTo.current = ids[at + 1] ?? ids[at - 1] ?? "done";
      setSaid({ text, first });
    };
  useEffect(() => {
    const to = focusTo.current;
    if (!to) return;
    const li = to === "done" ? null : document.getElementById(`item-${to}`);
    const target = to === "done" ? doneHeading.current : (li?.querySelector<HTMLElement>("h3") ?? li?.querySelector<HTMLElement>("article"));
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus();
    focusTo.current = null;
  });
  return (
    <>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-4 [&>header]:mb-0">
        <PageHeader title={t("inbox.title")} subtitle={t("inbox.subtitle")} />
        <label className="flex max-w-full items-center gap-3 text-sm [&>span]:shrink-0">
          <span className="text-muted">{t("inbox.actor")}</span>
          <select
            className="h-11 min-w-0 max-w-48 rounded-xl bg-soft px-3 font-medium"
            value={actor ?? ""}
            onChange={(e) => void navigate({ search: e.target.value ? { actor: e.target.value } : {} })}
          >
            <option value="">{t("inbox.me")}</option>
            {agents.data?.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!actor && waitingNow.length > 0 && <FirstWaitPrompt />}
      {items.error && !items.data && <NotLoaded>{t("inbox.failed")}</NotLoaded>}
      {items.data &&
        waitingNow.length === 0 &&
        failed.length === 0 &&
        stuckCount === 0 &&
        (actor || (failures.data && toldList.data && setupList.data && stuckList.data)) && (
          <Empty
            illustration={doneNow.length === 0 ? "inbox" : undefined}
            title={t(actor ? "inbox.agentEmptyTitle" : "inbox.emptyTitle")}
            text={t(actor ? "inbox.agentEmptyText" : "inbox.emptyText")}
          />
        )}
      {!actor && toldList.error && !toldList.data && <NotLoaded>{t("notice.loadFailed")}</NotLoaded>}
      {!actor && setupList.error && !setupList.data && <NotLoaded>{t("setup.loadFailed")}</NotLoaded>}
      {waitingNow.length > 0 && (
        <section aria-labelledby="inbox-waiting">
          <h2 id="inbox-waiting" className="sr-only">
            {t("inbox.waiting")}
          </h2>
          <ul className="flex flex-col gap-4">
            {waitingNow.map((e) => (
              <li key={e.id} id={`item-${e.id}`}>
                {e.show()}
              </li>
            ))}
          </ul>
        </section>
      )}
      <p role="status" className={said.first ? "mt-4 text-[14px] text-muted" : "sr-only"}>
        {said.text}
      </p>
      {!actor && <StuckGroup list={stuckList} />}
      {!actor && <FailedGroup list={failures} />}
      {doneNow.length > 0 && (
        <section aria-label={t("inbox.done")} className="mt-10">
          <h2 ref={doneHeading} tabIndex={-1} className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">
            {t("inbox.done")}
          </h2>
          <ul className="flex flex-col gap-4">
            {doneNow.map((e) => (
              <li key={(e.q ?? e.n).id} id={`item-${(e.q ?? e.n).id}`}>
                {e.q ? <InboxItem item={e.q} {...noticesOf(e.q.id)} /> : <NoticeItem notice={e.n} />}
              </li>
            ))}
          </ul>
        </section>
      )}
      <BrowserOptIn />
    </>
  );
}

/** The Stuck group (`questions.stuck`): what can't go on by itself, each item with its one way out. */
function StuckGroup({ list }: { list: UseQueryResult<{ signIns: LostSignIn[]; runners: HeldRunner[]; polls: FailingPoll[] }> }) {
  const { t } = useTranslation("questions");
  const queryClient = useQueryClient();
  // A runner becomes stuck by time alone, which no Inbox change says: the bell is counted again when the list changes.
  useEffect(() => {
    if (list.data) void queryClient.invalidateQueries({ queryKey: orpc.questions.count.key() });
  }, [list.data, queryClient]);
  const lost = list.data?.signIns ?? [];
  const held = list.data?.runners ?? [];
  const failing = list.data?.polls ?? [];
  if (list.error && !list.data) return <NotLoaded>{t("stuck.loadFailed")}</NotLoaded>;
  if (lost.length + held.length + failing.length === 0) return null;
  return (
    <section aria-labelledby="inbox-stuck" className="mt-10">
      <h2 id="inbox-stuck" className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">
        {t("stuck.section")}
      </h2>
      <ul className="flex flex-col gap-4">
        {held.map((runner) => (
          <li key={runner.id} id={`item-${runner.id}`}>
            <Suspense fallback={null}>
              <StuckRunner runner={runner} />
            </Suspense>
          </li>
        ))}
        {failing.map((poll) => (
          <li key={poll.id} id={`item-${poll.id}`}>
            <Suspense fallback={null}>
              <StuckPoll poll={poll} />
            </Suspense>
          </li>
        ))}
        {lost.map((tool) => (
          <li key={tool.id} id={`item-${tool.id}`}>
            <Suspense fallback={null}>
              <StuckSignIn tool={tool} />
            </Suspense>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Your runs that failed by themselves (`runs.failures`). */
function FailedGroup({ list }: { list: UseQueryResult<FailureEntry[]> }) {
  const { t } = useTranslation("questions");
  const failed = list.data ?? [];
  if (list.error && !list.data)
    return (
      <p role="alert" className="mt-6 text-[14px] text-danger">
        {t("failure.loadFailed")}
      </p>
    );
  if (failed.length === 0) return null;
  return (
    <section aria-label={t("failure.section")} className="mt-10">
      <h2 className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">{t("failure.section")}</h2>
      <ul className="flex flex-col gap-4">
        {failed.map((f) => (
          <li key={f.id}>
            <FailureItem failure={f} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The first time something waits for you and no device of yours gets notifications: asked once, at the top. */
function FirstWaitPrompt() {
  const devices = useQuery(orpc.push.list.queryOptions());
  return devices.data?.devices.length === 0 ? <NotifyPrompt className="mb-6 text-[14px]" /> : null;
}

/** Where this browser is: not able, an iPhone outside its Home Screen app, blocked, not on yet (`default`, `off`: allowed but not subscribed), or on. */
type OptIn = ReturnType<typeof notificationPermission> | "off" | "ios";

/**
 * Opt-in: the browser asks only when the owner clicks, and nothing here is needed for the app.
 * Turned on, this browser is subscribed to Web Push, so what agents wait on reaches it with no tab open.
 * Below, each device that gets them, to remove one (a lost phone) from any browser.
 */
function BrowserOptIn() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const devices = useQuery(orpc.push.list.queryOptions());
  // Read after hydration: the server can't know the browser's permission.
  const [state, setState] = useState<OptIn | null>(null);
  // This browser's device in the list, once it said so.
  const [mine, setMine] = useState<string | null>(null);
  const [failed, setFailed] = useState<"on" | "action" | null>(null);
  useEffect(() => {
    const permission = notificationPermission();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (permission === "unsupported" && iosOutsideHomeScreen()) return setState("ios");
    if (permission !== "granted" || !pushSupported()) return setState(permission);
    // Subscribed: said again, so the server has its current language. Removed from the list, or signed out since: off.
    void currentSubscription()
      .then(async (subscription) => {
        const id = subscription ? await refreshDevice(subscription) : null;
        setMine(id);
        setState(id ? "granted" : "off");
      })
      .catch(() => setState("off"));
  }, []);
  // Turned on from the prompt at the top of this page (`NotifyPrompt`): on here too, with this browser in the list.
  const { refetch } = devices;
  useEffect(() => {
    const on = (e: Event) => {
      setMine((e as CustomEvent<string>).detail);
      setState("granted");
      void refetch();
    };
    window.addEventListener(PUSH_ON, on);
    return () => window.removeEventListener(PUSH_ON, on);
  }, [refetch]);
  if (state === null) return null;
  const turnOn = async () => {
    setFailed(null);
    try {
      const { permission, id } = await turnOnDevice();
      if (id) setMine(id);
      setState(permission);
      void devices.refetch();
    } catch {
      setFailed("on");
    }
  };
  // Removing this browser's own row is turning it off: its subscription goes too.
  const remove = async (id: string | null) => {
    setFailed(null);
    try {
      if (id === null || id === mine) {
        await turnOffDevice();
        setMine(null);
        setState("off");
      } else {
        await api.push.remove({ id });
      }
      void devices.refetch();
    } catch {
      setFailed("action");
    }
  };
  const list = devices.data?.devices ?? [];
  if ((state === "unsupported" || state === "ios") && list.length === 0) {
    return <p className="mt-8 text-[13px] text-faint">{t(`inbox.browser.${state}`)}</p>;
  }
  return (
    <section aria-labelledby="inbox-browser" className="mt-8 rounded-3xl bg-paper px-5 py-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 id="inbox-browser" className="text-[15px] font-medium">
            {t("inbox.browser.title")}
          </h2>
          <p className="text-[13px] text-muted">{t(`inbox.browser.${state === "off" ? "default" : state}`)}</p>
        </div>
        {(state === "default" || state === "off") && (
          <Button variant="outline" onClick={() => void turnOn()}>
            {t("inbox.browser.turnOn")}
          </Button>
        )}
        {state === "granted" && mine && (
          <Button variant="outline" onClick={() => void remove(null)}>
            {t("inbox.browser.turnOff")}
          </Button>
        )}
      </div>
      {failed && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t(failed === "on" ? "inbox.browser.failed" : "inbox.browser.actionFailed")}
        </p>
      )}
      {list.length > 0 && (
        <>
          <h3 className="mt-4 mb-2 text-[13px] font-medium text-muted">{t("inbox.browser.devices")}</h3>
          <ul className="flex flex-col gap-2">
            {list.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-[14px]">
                <span className="min-w-0">
                  {t("inbox.browser.device", { device: d.label, date: format.date(d.createdAt) })}
                  {d.id === mine && <span className="ml-2 rounded-full bg-soft px-2 py-0.5 text-[12px] text-muted">{t("inbox.browser.thisBrowser")}</span>}
                </span>
                <Button variant="ghost" aria-label={t("inbox.browser.removeLabel", { device: d.label })} onClick={() => void remove(d.id)}>
                  {t("inbox.browser.remove")}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
