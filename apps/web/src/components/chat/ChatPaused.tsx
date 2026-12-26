import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { Button } from "../ui/button.tsx";
import { useConversationPerson } from "./reader.ts";

type Step = RunSnapshot["steps"][number];

/** Told by their own notices: a budget's and a limit per Job's (`ChatSpending`), a plan limit's (`ChatPlanLimit`). */
const OWN_NOTICE: ReadonlySet<string> = new Set(["budget", "jobLimit", "planLimit"]);

/**
 * Under a paused chat's last message: why a personal action waits, so a chat never waits silently. Its subscriber reads
 * what it waits for on their own subscription, and what to do (`SubscriptionNext`); anyone else reads the Job's line.
 */
export function ChatPaused({ runId, step }: { runId: string; step: Step | undefined }) {
  const { t } = useTranslation("runs");
  const mine = useConversationPerson() === undefined;
  const next = useSubscriptionNext(step, mine);
  const paused = step?.paused;
  if (!paused || OWN_NOTICE.has(paused)) return null;
  return (
    <div role="status" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
      {next ? <SubscriptionNext runId={runId} next={next} /> : <p>{t(`paused.${paused}`)}</p>}
    </div>
  );
}

type Next = { kind: "signin" | "enroll" | "continue"; harness: "codex" | "claude-code"; runner: { id: string; name: string } };

/**
 * For its subscriber (`on`), what a personal step paused on its subscription waits for, from their own card for the
 * step's runner and CLI: a new sign-in, a new enrollment, or their word to continue on the enrollment they made again.
 */
export function useSubscriptionNext(step: Step | undefined, on: boolean): Next | undefined {
  const personal = on && (step?.paused === "signin" || step?.paused === "enrollment") ? step.personal : undefined;
  // Polled while it waits, so the notice follows the runner's card by itself.
  const subscriptions = useQuery({ ...orpc.runners.subscriptions.queryOptions({ refetchInterval: 3000 }), enabled: !!personal });
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), enabled: !!personal });
  const runner = runners.data?.find((r) => r.id === personal?.runnerId);
  if (!personal || !subscriptions.data || !runner) return undefined;
  const own = subscriptions.data.find((e) => e.mine && e.runnerId === personal.runnerId && e.harness === personal.harness);
  const kind = !own ? "enroll" : own.signInNeeded ? "signin" : step?.paused === "enrollment" ? "continue" : undefined;
  return kind && { kind, harness: personal.harness, runner: { id: runner.id, name: runner.name } };
}

/** What its subscriber reads and may do: the runner's card to sign in or enroll again, or Continue (`jobs.continueOnSubscription`). */
export function SubscriptionNext({ runId, next }: { runId: string; next: Next }) {
  const { t } = useTranslation("chat");
  const text = usePlanLimitText();
  const go = useMutation({ mutationFn: () => api.jobs.continueOnSubscription({ runId }) });
  const words = { subscription: text.subscription(next.harness), runner: next.runner.name };
  if (next.kind === "continue")
    return (
      <>
        <p>{t("paused.continue", words)}</p>
        <Button type="button" className="mt-3 w-full sm:w-auto" disabled={go.isPending || go.isSuccess} onClick={() => go.mutate()}>
          {t("paused.continueGo")}
        </Button>
        {go.isError && (
          <p role="alert" className="mt-2 text-[13px] text-danger">
            {t("paused.continueFailed")}
          </p>
        )}
      </>
    );
  return (
    <>
      <p>{t(next.kind === "signin" ? "paused.signin" : "paused.enroll", words)}</p>
      <p className="mt-1">
        <Link to="/settings/harnesses/runners" search={{ runner: next.runner.id }} className="font-medium underline underline-offset-2">
          {t(next.kind === "signin" ? "paused.signinHow" : "paused.enrollHow")}
        </Link>
      </p>
    </>
  );
}
