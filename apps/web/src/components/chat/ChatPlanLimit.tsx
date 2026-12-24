import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { untilRefused } from "../../lib/run-watch.ts";
import { rangeOf } from "../spending/days.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { Button } from "../ui/button.tsx";
import { useConversationPerson } from "./reader.ts";

type Plan = { harness: string; window: string; until: string };

/**
 * In place of the reply of a chat held at its person's own plan limit: why, and what the person may do (`jobs.continuePastPlanLimit`
 * lets it go on until the reset, or they raise the limit on Your usage). The share and its figure are the person's own, read from
 * their usage; anyone else reading the chat gets the Job's line, with no figure and no button. Once continued, the
 * line that says until when stays, as this notice's own state. A consult held anywhere under the chat gives the same notice
 * from `runs.access`'s `consultPlan`, which has no figure of use.
 */
export function ChatPlanLimit({ runId, plan: own, onContinued }: { runId: string; plan: Plan | undefined; onContinued: () => void }) {
  const { t } = useTranslation(["chat", "runs", "spending"]);
  const text = usePlanLimitText();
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
      setContinued(plan?.until);
      onContinued();
    },
  });
  if (continued)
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
  const enrollment = usage.data?.enrollments.find((e) => e.live && e.harness === plan.harness);
  const cap = enrollment?.caps[plan.window];
  const used = enrollment?.limits?.windows.find((w) => `${w.minutes}${w.model === undefined ? "" : `:${w.model}`}` === plan.window)?.usedPercent;
  if (cap === undefined || (!consult && used === undefined)) return null;
  return (
    <section aria-labelledby={id} aria-live="polite" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
      <p id={id}>
        {consult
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
        <Button type="button" className="w-full sm:w-auto" disabled={go.isPending} onClick={() => go.mutate()}>
          {t("chat:planLimit.continue")}
        </Button>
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
