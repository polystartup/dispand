import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { i18n as I18n } from "i18next";
import { api, orpc } from "../../lib/api.ts";
import { useChangedFrom } from "../../lib/changed-from.ts";
import { cn } from "@/lib/utils";
import { takeNew } from "../../lib/new-questions.ts";
import { currentSubscription, showBadge, turnedOff } from "../../lib/push.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

/** Browser notifications: only on a secure context (HTTPS or localhost), and never required. */
export function notificationsSupported(): boolean {
  try {
    return typeof window !== "undefined" && window.isSecureContext && "Notification" in window;
  } catch {
    return false;
  }
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  try {
    return notificationsSupported() ? Notification.permission : "unsupported";
  } catch {
    return "unsupported";
  }
}

type Fresh = { kind: string; trial?: boolean; agent: { name: string } | null; workflow: { name: string } | null };

/**
 * The sentence a push says too (`messages:push.*`, `packages/domain/src/push/sender.ts`): the newest
 * item's agent and kind, and how many came. Only while this browser gets no pushes: they tell it then
 * (`public/sw.js`), and one alert per item is enough. Never once the person turned them off here.
 */
async function notify(i18n: I18n, fresh: Fresh[]) {
  try {
    if (notificationPermission() !== "granted" || turnedOff() || (await currentSubscription().catch(() => null))) return;
    // Your profile's switches hold here too.
    const settings = await api.notifications.get();
    if (!settings.waiting || !settings.push) return;
    const newest = fresh[0]!;
    const agent = (newest.workflow ?? newest.agent)?.name ?? "";
    // A page's request names nobody, as its push doesn't (`push/items.ts`).
    const key =
      newest.kind === "pageRequest"
        ? "messages:push.pageRequest"
        : newest.kind === "approval"
          ? newest.trial
            ? "messages:push.trialApproval"
            : "messages:push.approval"
          : "messages:push.question";
    const body = i18n.t(key, { agent, count: fresh.length });
    new Notification("Dispand", { body, tag: "dispand-inbox" });
  } catch {
    // A browser that refuses (some mobile ones need a service worker): the badge still tells.
  }
}

/** Keeps the pending count current from the server stream (once, in the app shell). */
/** `enabled` false for a Read-only person: they are never asked, and the server refuses the stream. */
export function usePendingQuestionsStream(enabled = true) {
  const queryClient = useQueryClient();
  // The instance, not `t`: a notification is written in the language of the moment it shows.
  const { i18n } = useTranslation();
  const { followPermissions } = useWorkspaces();
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    let seen: Set<string> | null = null;
    let seenAsked: Set<string> | null = null;
    void (async () => {
      // The stream ends when the connection drops: reconnect until the shell unmounts.
      while (!stop.signal.aborted) {
        try {
          for await (const { count, permissions } of await api.questions.stream(undefined, { signal: stop.signal })) {
            // What the person may do, as a team's change left it: the page's controls follow, and an open Teams page reads again.
            followPermissions(permissions);
            void queryClient.invalidateQueries({ queryKey: orpc.workspace.teams.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.workspace.builtinTeams.key() });
            // A notification per new question id (a count can stay the same when one is answered and another asked).
            const taken: { seen: Set<string>; fresh: Fresh[] } = takeNew(seen, await api.questions.list({ status: "pending" }));
            seen = taken.seen;
            // What pages asked has no run to be listed with: read only where this browser may alert, from when it may (so what
            // waited before isn't told as new). A failed read tells none this time and keeps what it knew: the next read tells them.
            let asked: Fresh[] = [];
            if (notificationPermission() !== "granted" || turnedOff()) seenAsked = null;
            else {
              const pending = await api.questions.pageRequests({ status: "pending" }).catch(() => null);
              if (pending) {
                const told: { seen: Set<string>; fresh: unknown[] } = takeNew(seenAsked, pending);
                seenAsked = told.seen;
                asked = told.fresh.map(() => ({ kind: "pageRequest", agent: null, workflow: null }));
              }
            }
            // A page's request leads: its sentence names nobody, so one alert never names the wrong item's agent.
            const fresh: Fresh[] = [...asked, ...taken.fresh];
            if (fresh.length > 0) void notify(i18n, fresh);
            // A count request still in flight read the database earlier: it must not land after this.
            await queryClient.cancelQueries({ queryKey: orpc.questions.count.queryKey() });
            queryClient.setQueryData(orpc.questions.count.queryKey(), { count });
            showBadge(count);
            void queryClient.invalidateQueries({ queryKey: orpc.questions.list.key() });
            // And their notices (`questions.notices`), which no browser notification tells: they send no push.
            void queryClient.invalidateQueries({ queryKey: orpc.questions.notices.key() });
            // And their setups (`questions.setups`), which send none either.
            void queryClient.invalidateQueries({ queryKey: orpc.questions.setups.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.questions.stuck.key() });
            // And what pages asked of them (`questions.pageRequests`), which has no run to be listed with.
            void queryClient.invalidateQueries({ queryKey: orpc.questions.pageRequests.key() });
            // And the setup cards on screen: a manager's step sent reads again once its manager answered (`platform/manager-steps.ts`).
            void queryClient.invalidateQueries({ queryKey: orpc.tools.setupReadiness.key() });
            // What needs the person counts their failures too (`runs.failures`).
            void queryClient.invalidateQueries({ queryKey: orpc.runs.failures.key() });
            // And the notes agents left them (`notes.list`), which the count leaves out: nothing waits on one.
            void queryClient.invalidateQueries({ queryKey: orpc.notes.list.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.runs.conversations.key() });
          }
        } catch {
          // Offline or the server restarted: retry below.
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    })();
    return () => stop.abort();
  }, [queryClient, i18n, enabled, followPermissions]);
}

export function InboxRow({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const { data, error } = useQuery(orpc.questions.count.queryOptions());
  const pending = data?.count ?? 0;
  // Without a count, say so rather than look like nothing waits.
  const unknown = !!error && !data;
  const shown = (count: number) => (count > 99 ? "99+" : String(count));
  // A count that changes in place shifts a step, up as it grows: the badge itself stays put. One just
  // shown, or there when the page loaded, doesn't move.
  const from = useChangedFrom(pending);
  const shift = !!from && pending > 0 && shown(from) !== shown(pending) ? (pending > from ? "up" : "down") : undefined;
  // A link, not a button: a click before the page is hydrated still goes there.
  return (
    <Link
      to="/inbox"
      onClick={onNavigate}
      aria-label={unknown ? t("inbox.unknownLabel") : pending > 0 ? t("inbox.waiting", { count: pending }) : t("inbox.label")}
      title={unknown ? t("inbox.unknown") : undefined}
      className="flex min-h-11 w-full items-center gap-3 rounded-2xl px-3 text-left text-[0.96875rem] font-medium text-fg transition hover:bg-hover aria-[current=page]:bg-paper aria-[current=page]:shadow-card"
    >
      <Inbox size={18} aria-hidden />
      <span className="flex-1">{t("inbox.label")}</span>
      {/* Read with the count as two words, "Inbox 1", as its name says them (WCAG's label in name). */}{" "}
      {unknown && <span aria-hidden className="size-2 rounded-full bg-danger" />}
      {pending > 0 && (
        <span
          // Keyed by what it shows, so each change plays again.
          key={shift ? shown(pending) : undefined}
          data-testid="pending-badge"
          data-shift={shift}
          // The count it leaves, drawn rather than written: the badge's text stays the count alone.
          data-was={shift && shown(from!)}
          className={cn(
            "relative grid min-w-5 place-items-center overflow-hidden rounded-full bg-primary px-1 text-xs font-semibold leading-5 text-primary-foreground",
            shift &&
              "before:absolute before:inset-0 before:grid before:place-items-center before:content-[attr(data-was)] motion-reduce:before:hidden motion-safe:before:animate-out motion-safe:before:fill-mode-forwards motion-safe:before:fade-out motion-safe:before:duration-130 motion-safe:before:ease-[cubic-bezier(.16,1,.3,1)]",
            shift === "up" ? "motion-safe:before:slide-out-to-top-2" : shift && "motion-safe:before:slide-out-to-bottom-2",
          )}
        >
          <span
            className={cn(
              shift &&
                "ease-[cubic-bezier(.16,1,.3,1)] motion-safe:animate-in motion-safe:fade-in motion-safe:duration-165 motion-safe:delay-42 motion-safe:fill-mode-backwards",
              shift === "up" ? "motion-safe:slide-in-from-bottom-2" : shift && "motion-safe:slide-in-from-top-2",
            )}
          >
            {shown(pending)}
          </span>
        </span>
      )}
    </Link>
  );
}
