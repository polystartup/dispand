import { type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Trans, useTranslation } from "react-i18next";
import { type Answered, ApprovalGroup, GroupSummary, together } from "../components/questions/ApprovalGroup.tsx";
import { type FailureEntry, FailureItem } from "../components/questions/FailureItem.tsx";
import type { FailingPoll, HeldRunner, LostSignIn } from "../components/questions/StuckItem.tsx";
import { type InboxEntry, InboxItem } from "../components/questions/InboxItem.tsx";
import { NoticeItem } from "../components/questions/NoticeItem.tsx";
import { type NoteEntry, NoteItem } from "../components/questions/NoteItem.tsx";
import { PageRequestItem } from "../components/questions/PageRequestItem.tsx";
import { Empty } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { NotifyPrompt } from "../components/shell/NotifyPrompt.tsx";
import { orpc } from "../lib/api.ts";
import { loadPart } from "../lib/chunk-reload.ts";
import { moveFocus } from "../lib/move-focus.ts";
import type { OnDone } from "../lib/refusal.ts";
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

/** With the questions, newest first: what waits by when it came, what is done by when it was. */
const newest = (a: { at: Date }, b: { at: Date }) => new Date(b.at).getTime() - new Date(a.at).getTime();

/** What an item takes the focus on: its heading, else the whole item. */
function itemHeading(id: string) {
  const li = document.getElementById(`item-${id}`);
  return li?.querySelector<HTMLElement>("h3") ?? li?.querySelector<HTMLElement>("article");
}

/**
 * What needs you: every Question and Approval that waits, answerable in place, your conversations' setups with a step
 * for you, and your runs that failed by themselves until you acknowledge them; then what is done. Or an agent's inbox, read-only.
 */
function Inbox() {
  const { t } = useTranslation("questions");
  const { item, actor } = Route.useSearch();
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
  const { list: requestList, requests } = usePageRequests(!actor);
  // The notes agents left you: below what waits, as nothing waits on them.
  const updates = useQuery({ ...orpc.notes.list.queryOptions(), enabled: !actor });
  const setupList = useWaitingSetups(!actor);
  const setups = actor ? [] : (setupList.data ?? []);
  const show = (q: InboxEntry, onStarted?: (started: boolean) => void) => (
    <InboxItem
      item={q}
      onStarted={onStarted}
      {...noticesOf(q.id)}
      onActed={(text, stays) => acted(q.id, stays)(text)}
      onMoved={(text) => acted(q.id)(text, true)}
    />
  );
  const waitingNow: { id: string; cards?: string[]; at: Date; show: () => ReactNode }[] = [
    ...together(open).map(({ id, items: of, alone }) => ({
      id,
      // Its cards in the order shown: after an answer to one, the focus goes to the next.
      cards: of.map((q) => q.id),
      at: of[0]!.createdAt,
      show: () => (alone ? show(of[0]!) : <ApprovalGroup items={of} target={item} show={show} onAnswered={toldAnswered} />),
    })),
    ...told.filter((n) => n.status === "pending").map((n) => ({ id: n.id, at: n.createdAt, show: () => <NoticeItem notice={n} onDone={acted(n.id)} /> })),
    ...requests
      .filter((r) => r.status === "pending")
      .map((r) => ({ id: r.id, at: r.askedAt, show: () => <PageRequestItem request={r} onDone={acted(r.id)} /> })),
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
    ...done.map((q) => ({ id: q.id, at: q.answeredAt ?? q.createdAt, show: () => <InboxItem item={q} {...noticesOf(q.id)} /> })),
    ...told.filter((n) => n.status !== "pending").map((n) => ({ id: n.id, at: n.answeredAt ?? n.createdAt, show: () => <NoticeItem notice={n} /> })),
    ...requests.filter((r) => r.status !== "pending").map((r) => ({ id: r.id, at: r.answeredAt ?? r.askedAt, show: () => <PageRequestItem request={r} /> })),
  ].sort(newest);
  // What answers to a plugin update's items couldn't make, by question: kept here, as an answered Approval moves from Waiting to Done.
  const [notices, setNotices] = useState<Record<string, string[]>>({});
  const noticesOf = (id: string) => ({
    notices: notices[id],
    onNotices: (said: string[]) => setNotices((prev) => ({ ...prev, [id]: [...(prev[id] ?? []), ...said] })),
  });
  // What the last answer to a group did, `n` telling one from the next: kept here, as the group leaves once answered.
  const [answered, setAnswered] = useState<(Answered & { n: number }) | null>(null);
  const toldAnswered = (a: Answered) => setAnswered((last) => ({ ...a, n: (last?.n ?? 0) + 1 }));
  // Scrolled to once it shows, whichever list brings it (a notice comes with the notices).
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    const shown = item && scrolled.current !== item ? document.getElementById(`item-${item}`) : null;
    if (!shown) return;
    shown.scrollIntoView({ block: "center" });
    scrolled.current = item ?? null;
  }, [item, items.data, toldList.data, requestList.data, failures.data, updates.data]);
  // After an action on an item: what it did, said as a polite status (shown when another person had
  // answered it `first`, as nothing the reader did says it), and focus on the next waiting
  // item's heading (its own while it `stays`), or on Done's once none is left (there once the lists are read again;
  // a failure isn't listed there, so the last one may leave only the page's title), unless they are in another item by then.
  const [said, setSaid] = useState({ text: "", first: false, count: 0 });
  const focusTo = useRef<{ from: string; to: string } | null>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const acted =
    (id: string, stays = false) =>
    (text: string, first = false) => {
      const ids = [...waitingNow.flatMap((e) => e.cards ?? [e.id]), ...failed.map((f) => f.id)];
      const at = ids.indexOf(id);
      const next = ids[at + 1] ?? ids[at - 1] ?? (failed.some((f) => f.id === id) && doneNow.length === 0 ? "title" : "done");
      focusTo.current = { from: id, to: stays ? id : next };
      setSaid((was) => ({ text, first, count: was.count + 1 }));
    };
  useEffect(() => {
    if (!focusTo.current) return;
    const { from, to } = focusTo.current;
    const target = to === "done" ? doneHeading.current : to === "title" ? document.querySelector("h1") : itemHeading(to);
    if (moveFocus(target, document.getElementById(`item-${from}`))) focusTo.current = null;
  });
  return (
    <>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-4 [&>header]:mb-0">
        <PageHeader title={t("inbox.title")} subtitle={t("inbox.subtitle")} />
        <InboxOf actor={actor} />
      </div>
      {!actor && waitingNow.length > 0 && <FirstWaitPrompt />}
      {items.error && !items.data && <NotLoaded>{t("inbox.failed")}</NotLoaded>}
      {answered && !actor && <GroupSummary key={answered.n} answered={answered} />}
      {items.data &&
        waitingNow.length === 0 &&
        failed.length === 0 &&
        stuckCount === 0 &&
        (actor || (failures.data && toldList.data && requestList.data && setupList.data && stuckList.data)) && (
          <Empty
            illustration={doneNow.length === 0 ? "inbox" : undefined}
            title={t(actor ? "inbox.agentEmptyTitle" : "inbox.emptyTitle")}
            text={t(actor ? "inbox.agentEmptyText" : "inbox.emptyText")}
          />
        )}
      {!actor && toldList.error && !toldList.data && <NotLoaded>{t("notice.loadFailed")}</NotLoaded>}
      {!actor && requestList.error && !requestList.data && <NotLoaded>{t("pageRequest.loadFailed")}</NotLoaded>}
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
        {/* A new element each time: the same words twice are said twice. */}
        <span key={said.count}>{said.text}</span>
      </p>
      {!actor && <StuckGroup list={stuckList} />}
      {!actor && <FailedGroup list={failures} onDone={acted} />}
      {!actor && <UpdatesGroup list={updates} onMarked={(text) => setSaid((was) => ({ text, first: false, count: was.count + 1 }))} />}
      {doneNow.length > 0 && (
        <section aria-label={t("inbox.done")} className="mt-10">
          <h2 ref={doneHeading} tabIndex={-1} className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">
            {t("inbox.done")}
          </h2>
          <ul className="flex flex-col gap-4">
            {doneNow.map((e) => (
              <li key={e.id} id={`item-${e.id}`}>
                {e.show()}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!actor && (
        <p className="mt-8 text-[13px] text-muted">
          <Trans t={t} i18nKey="inbox.settingsLink" components={{ profile: <Link to="/profile" hash="notifications" className="text-accent underline" /> }} />
        </p>
      )}
    </>
  );
}

/** What pages asked of you: no run, so listed apart from the other items (`pages/requests.ts`). */
function usePageRequests(enabled: boolean) {
  const list = useQuery({ ...orpc.questions.pageRequests.queryOptions({ input: { status: "all" } }), enabled });
  return { list, requests: enabled ? (list.data ?? []) : [] };
}

/** Whose inbox the page shows: yours, or an agent's. */
function InboxOf({ actor }: { actor: string | undefined }) {
  const { t } = useTranslation("questions");
  const navigate = Route.useNavigate();
  const agents = useQuery(orpc.agents.list.queryOptions());
  return (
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
function FailedGroup({ list, onDone }: { list: UseQueryResult<FailureEntry[]>; onDone: (id: string) => OnDone }) {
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
          <li key={f.id} id={`item-${f.id}`}>
            <FailureItem failure={f} onDone={onDone(f.id)} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The notes agents left you (`notes.list`), unread first: what they did, nothing to decide. */
function UpdatesGroup({ list, onMarked }: { list: UseQueryResult<NoteEntry[]>; onMarked: (text: string) => void }) {
  const { t } = useTranslation("questions");
  const notes = list.data ?? [];
  if (list.error && !list.data)
    return (
      <p role="alert" className="mt-6 text-[14px] text-danger">
        {t("note.loadFailed")}
      </p>
    );
  if (notes.length === 0) return null;
  return (
    <section aria-labelledby="inbox-updates" className="mt-10">
      <h2 id="inbox-updates" className="mb-3 text-[13px] font-medium uppercase tracking-wide text-muted">
        {t("note.section")}
      </h2>
      <ul className="flex flex-col gap-4">
        {notes.map((n) => (
          <li key={n.id} id={`item-${n.id}`}>
            <NoteItem note={n} onMarked={onMarked} />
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
