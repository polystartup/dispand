import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { Runner } from "./HarnessSheet.tsx";
import { cliLabels, CopyField, RunnerCommand } from "./parts.tsx";

export type Enrollment = Awaited<ReturnType<typeof api.runners.subscriptions>>[number];

/** Every live enrollment of the workspace: which runner and CLI, and whether it is the caller's. Never whose it is otherwise, never its identity. */
export function useSubscriptions() {
  return useQuery(orpc.runners.subscriptions.queryOptions({ refetchInterval: 3000 }));
}

const ENROLLABLE = ["claude-code", "codex"] as const;
type Harness = (typeof ENROLLABLE)[number];

/** The person's own subscription on this runner, per CLI: enroll, see when it needs signing in, revoke. */
export function Subscriptions({ runner }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  const subscriptions = useSubscriptions();
  const harnesses = ENROLLABLE.filter((h) => (h === "codex" ? runner.clis.codex : runner.clis.claude));
  if (!harnesses.length) return null;
  return (
    <section aria-label={t("subscription.title")} className="space-y-4 pt-4">
      <h3 className="text-[14px] font-medium">{t("subscription.title")}</h3>
      {subscriptions.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("subscription.loadFailed")}
        </p>
      )}
      {subscriptions.data &&
        harnesses.map((h) => (
          <CliSubscription key={h} runner={runner} harness={h} enrollment={subscriptions.data.find((e) => e.runnerId === runner.id && e.harness === h)} />
        ))}
    </section>
  );
}

type Challenge = { challenge: string; expiresAt: Date };

function CliSubscription({ runner, harness, enrollment }: { runner: Runner; harness: Harness; enrollment: Enrollment | undefined }) {
  const { t } = useTranslation("harnesses");
  const cli = cliLabels[harness];
  // The one-time challenge lives in this component's state only, never in a query or mutation cache.
  const [pending, setPending] = useState<Challenge | null>(null);
  const [starting, setStarting] = useState(false);
  const [expired, setExpired] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState<"start" | "revoke" | null>(null);
  // One a loaded copy brought is enrolled again before it is used.
  const enrolled = enrollment?.mine === true && !enrollment.connectAgain;
  const revoke = useMutation(orpc.runners.endSubscription.mutationOptions());

  // Enrolled (confirmed on the runner): the challenge has done its job and goes.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (enrolled) setPending(null);
  }, [enrolled]);
  // It goes at its expiry too.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(
      () => {
        setPending(null);
        setExpired(true);
      },
      Math.max(0, pending.expiresAt.getTime() - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pending]);

  async function start() {
    setError(null);
    setExpired(false);
    setRevoked(false);
    setStarting(true);
    try {
      setPending(await api.runners.startEnrollment({ runnerId: runner.id }));
    } catch {
      setError("start");
    } finally {
      setStarting(false);
    }
  }

  async function end() {
    setError(null);
    try {
      await revoke.mutateAsync({ enrollmentId: enrollment!.id });
      setRevoked(true);
    } catch {
      setError("revoke");
    }
  }

  return (
    <div className="space-y-3 text-[14px]" aria-label={cli}>
      <p className="font-medium">{cli}</p>
      {enrolled ? (
        <>
          <p role="status">{t("subscription.enrolled")}</p>
          {/* Codex shows a code to enter in a browser elsewhere: its default sign-in waits on the headless machine's localhost. */}
          {enrollment.signInNeeded && (
            <SignIn
              text={t(harness === "claude-code" ? "subscription.signInNeededClaude" : "subscription.signInNeeded")}
              command={harness === "codex" ? "sign-in codex -- --device-auth" : `sign-in ${harness}`}
            />
          )}
          <Button type="button" variant="outline" disabled={revoke.isPending} onClick={() => void end()}>
            {t("subscription.revoke")}
          </Button>
        </>
      ) : pending ? (
        <Waiting harness={harness} cli={cli} pending={pending} onHide={() => setPending(null)} />
      ) : (
        <>
          <p className="text-muted">{t("subscription.hint", { cli })}</p>
          {/* A runner tool's command runs in the supervisor, next to the logins it keeps. */}
          {runner.tools.length > 0 && <p className="text-muted">{t("subscription.runnerTools", { tools: runner.tools.join(", ") })}</p>}
          {enrollment?.mine ? (
            <p role="status">{t("subscription.connectAgain")}</p>
          ) : enrollment ? (
            <p role="status">{t("subscription.other")}</p>
          ) : (
            <p role="status">{t(revoked ? "subscription.revoked" : expired ? "subscription.expired" : "subscription.notEnrolled")}</p>
          )}
          {enrollment?.signInNeeded && !enrollment.connectAgain && <p className="text-muted">{t("subscription.signInNeededOther")}</p>}
          <Button type="button" disabled={starting} onClick={() => void start()}>
            {t(starting ? "subscription.starting" : "subscription.start")}
          </Button>
        </>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {t(error === "start" ? "subscription.startFailed" : "subscription.revokeFailed")}
        </p>
      )}
    </div>
  );
}

function Waiting({ harness, cli, pending, onHide }: { harness: Harness; cli: string; pending: Challenge; onHide: () => void }) {
  const { t } = useTranslation("harnesses");
  const format = useFormat();
  return (
    <div className="space-y-3">
      <p role="status">{t("subscription.waiting")}</p>
      <p className="text-muted">{t("subscription.steps", { cli })}</p>
      {/* The command carries no secret: the challenge is typed or pasted when it asks. */}
      <RunnerCommand kind="container" label={t("subscription.command")} command={`enroll ${harness}`} />
      <CopyField label={t("subscription.challenge")} value={pending.challenge} />
      <p className="text-[13px] text-muted">{t("subscription.expires", { when: format.dateTimeSeconds(pending.expiresAt) })}</p>
      <Button type="button" variant="ghost" onClick={onHide}>
        {t("subscription.hide")}
      </Button>
    </div>
  );
}

/** What to run on the machine to sign in again: Dispand never shows a provider link, code or token. */
function SignIn({ text, command }: { text: string; command: string }) {
  const { t } = useTranslation("harnesses");
  return (
    <div role="status" className="space-y-2">
      <p>{text}</p>
      <RunnerCommand kind="container" label={t("subscription.command")} command={command} />
    </div>
  );
}
