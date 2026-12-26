import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { useConversationPerson } from "./reader.ts";

/** Told by their own notices: a budget's and a limit per Job's (`ChatSpending`), a plan limit's (`ChatPlanLimit`). */
const OWN_NOTICE: ReadonlySet<string> = new Set(["budget", "jobLimit", "planLimit"]);

/**
 * Under a paused chat's last message: why a personal action waits, so a chat never waits silently. A subscription that
 * needs a new sign-in is named to its subscriber, with its runner and where the steps are; anyone else reads the Job's line.
 */
export function ChatPaused({ paused }: { paused: RunSnapshot["steps"][number]["paused"] }) {
  const { t } = useTranslation(["chat", "runs"]);
  const mine = useConversationPerson() === undefined;
  const text = usePlanLimitText();
  const signin = paused === "signin" && mine;
  // shortcut: the subscriber's first enrollment that needs a sign-in; name the step's own runner if one person ever has two.
  const subscriptions = useQuery({ ...orpc.runners.subscriptions.queryOptions({ refetchInterval: 3000 }), enabled: signin });
  const enrollment = signin ? subscriptions.data?.find((e) => e.mine && e.signInNeeded) : undefined;
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), enabled: !!enrollment });
  const runner = runners.data?.find((r) => r.id === enrollment?.runnerId);
  if (!paused || OWN_NOTICE.has(paused)) return null;
  return (
    <div role="status" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
      {enrollment && runner ? (
        <>
          <p>{t("chat:paused.signin", { subscription: text.subscription(enrollment.harness), runner: runner.name })}</p>
          <p className="mt-1">
            <Link to="/settings/harnesses/runners" search={{ runner: runner.id }} className="font-medium underline underline-offset-2">
              {t("chat:paused.signinHow")}
            </Link>
          </p>
        </>
      ) : (
        <p>{t(`runs:paused.${paused}`)}</p>
      )}
    </div>
  );
}
