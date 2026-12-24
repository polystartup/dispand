import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { untilRefused } from "../../lib/run-watch.ts";
import { rangeOf } from "../spending/days.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { usePlanText } from "../settings/PlanLimits.tsx";
import { Button } from "../ui/button.tsx";
import { useConversationPerson } from "./reader.ts";

const windowKey = (w: { minutes: number; model?: string }) => `${w.minutes}${w.model === undefined ? "" : `:${w.model}`}`;
type Plan = { harness: string; window: string; until: string };

/**
 * In place of the reply of a chat held at its person's own plan limit: why, and what the person may do (`jobs.continuePastPlanLimit`
 * lets it go on until the reset, or they raise the limit on Your usage). The share and its figure are the person's own, read from
 * their usage; anyone else reading the chat gets the Job's line, with no figure and no button. Once continued, the
 * line that says until when stays, as this notice's own state, until that time passes or a later hold comes. `canContinue` is false in a
 * workflow's chat, which the server never lets continue. A consult held anywhere under the chat gives the same notice
 * from `runs.access`'s `consultPlan`, which has no figure of use.
 */
export function ChatPlanLimit({
  runId,
  plan: own,
  canContinue,
  onContinued,
}: {
  runId: string;
  plan: Plan | undefined;
  canContinue: boolean;
  onContinued: () => void;
}) {
  const { t } = useTranslation(["chat", "runs", "spending"]);
  const text = usePlanLimitText();
  const { now } = usePlanText();
  const mine = useConversationPerson() === undefined;
  const id = useId();
  const [continued, setContinued] = useState<string>();
  // A consult held under the chat is told by `runs.access` (no figures), the page's own poll.
  const access = useQuery({ ...orpc.runs.access.queryOptions({ input: { runId } }), retry: false, refetchInterval: untilRefused });
  const consult = !own && access.data?.consultPlan ? access.data.consultPlan : undefined;
  const plan = own ?? consult;
  const usage = useQuery({
    ...orpc.spending.mine.queryOptions({ input: rangeOf("7", Intl.DateTimeFormat().resolvedOptions().timeZone) }),
    enabled: mine && !!plan,
  });
  const go = useMutation({
    mutationFn: () => api.jobs.continuePastPlanLimit({ runId }),
    onSuccess: () => {
      // The server continues until the latest hold in the chain ends, a consult's included.
      const ends = [plan?.until, access.data?.consultPlan?.until].filter((u): u is string => !!u);
      setContinued(ends.sort((x, y) => Date.parse(y) - Date.parse(x))[0]);
      onContinued();
    },
  });
  if (continued && Date.parse(continued) > now && !(plan && Date.parse(plan.until) > Date.parse(continued)))
    return (
      <p role="status" className="mt-3 px-1 text-[14px] text-fg">
        {t("chat:planLimit.continued", { time: text.time(continued) })}
      </p>
    );
  if (!plan) return null;
  if (!mine)
    return (
      <p role="status" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
        {t("runs:planLimitHold.theirs", { time: text.time(plan.until) })}
      </p>
    );
  if (usage.isPending) return null;
  // Claude keeps figures per sign-in: the one that holds this chat is past its limit on the window that resets when the hold ends.
  const enrollment = usage.data?.enrollments.find(
    (e) =>
      e.live &&
      e.harness === plan.harness &&
      e.limits?.windows.some((w) => windowKey(w) === plan.window && w.resetsAt === Date.parse(plan.until) && w.usedPercent >= (e.caps[plan.window] ?? 0)),
  );
  const cap = enrollment?.caps[plan.window];
  const used = enrollment?.limits?.windows.find((w) => windowKey(w) === plan.window)?.usedPercent;
  const figures = cap !== undefined && (consult || used !== undefined);
  return (
    <section aria-labelledby={id} aria-live="polite" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
      <p id={id}>
        {!figures
          ? t(consult ? "chat:planLimit.consultPastNoShare" : "chat:planLimit.pastNoShare", {
              subscription: text.subscription(plan.harness),
              window: text.window(plan.window),
            })
          : consult
            ? t("chat:planLimit.consultPast", { subscription: text.subscription(plan.harness), window: text.window(plan.window), percent: text.percent(cap) })
            : t("chat:planLimit.past", {
                subscription: text.subscription(plan.harness),
                window: text.window(plan.window),
                percent: text.percent(cap),
                used: text.percent(used!),
              })}
      </p>
      <p>{t(consult ? "chat:planLimit.consultWaits" : "chat:planLimit.waits", { time: text.time(plan.until) })}</p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        {canContinue && (
          <Button type="button" className="w-full sm:w-auto" disabled={go.isPending} onClick={() => go.mutate()}>
            {t("chat:planLimit.continue")}
          </Button>
        )}
        <Button asChild variant="outline" className="w-full sm:w-auto">
          <Link to="/usage">{t("chat:planLimit.change")}</Link>
        </Button>
      </div>
      {go.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("chat:planLimit.failed")}
        </p>
      )}
    </section>
  );
}
