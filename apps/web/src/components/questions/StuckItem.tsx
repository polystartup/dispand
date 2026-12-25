import { visibleDeep } from "@dispand/domain/visible-text";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useSignIn } from "../chat/SetupPart.tsx";

export type LostSignIn = Awaited<ReturnType<typeof api.questions.stuck>>["signIns"][number];
export type HeldRunner = Awaited<ReturnType<typeof api.questions.stuck>>["runners"][number];
export type FailingPoll = Awaited<ReturnType<typeof api.questions.stuck>>["polls"][number];

/**
 * A tool whose sign-in stopped working, in the Inbox's Stuck group: what uses it, who signed it in and when, and Sign in
 * again (the sign-in its page starts, back on that page). It leaves by itself once the tool is signed in again.
 */
export function StuckSignIn({ tool: lost }: { tool: LostSignIn }) {
  // Shown with its hidden characters written out (`visibleText`).
  const tool = visibleDeep(lost);
  const { t } = useTranslation("questions");
  const format = useFormat();
  const { signIn, error, busy } = useSignIn(tool.id, undefined, "card");
  const uses = [
    ...(tool.agents ? [t("stuck.signIn.agents", { count: tool.agents })] : []),
    ...(tool.triggers ? [t("stuck.signIn.triggers", { count: tool.triggers })] : []),
  ];
  const line = t("stuck.signIn.line", { tool: tool.name });
  return (
    <article aria-label={line} className="rounded-3xl bg-paper p-4 sm:p-6 text-[14px] shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-danger">{t("stuck.tag")}</span>
        <span>{tool.name}</span>
      </p>
      <h3 tabIndex={-1} className="break-words text-[15px] font-medium">
        {line}
      </h3>
      {uses.length > 0 && <p className="mt-1">{t("stuck.signIn.uses", { what: format.list(uses), count: tool.agents + tool.triggers })}</p>}
      {tool.signedInAt && (
        <p className="mt-1 text-[13px] text-muted">
          {t(tool.signedInBy ? "stuck.signIn.by" : "stuck.signIn.at", { name: tool.signedInBy, when: format.dateTime(tool.signedInAt) })}
        </p>
      )}
      <div className="mt-4">
        <Button disabled={busy} onClick={() => void signIn()}>
          {t("stuck.signIn.action")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {error}
        </p>
      )}
    </article>
  );
}

/**
 * A runner that holds Jobs back, in the Inbox's Stuck group, for managers: how many Jobs wait for it, since when it is
 * offline or refused for its version, and Open the runner. It leaves by itself once the runner is back or the Jobs end.
 */
export function StuckRunner({ runner: held }: { runner: HeldRunner }) {
  const runner = visibleDeep(held);
  const { t } = useTranslation("questions");
  const format = useFormat();
  // Only private conversations of others wait: how many isn't said.
  const line = runner.jobs ? t("stuck.runner.line", { count: runner.jobs, runner: runner.name }) : t("stuck.runner.private", { runner: runner.name });
  return (
    <article aria-label={line} className="rounded-3xl bg-paper p-4 sm:p-6 text-[14px] shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-danger">{t("stuck.tag")}</span>
        <span>{runner.name}</span>
      </p>
      <h3 tabIndex={-1} className="break-words text-[15px] font-medium">
        {line}
      </h3>
      <p className="mt-1">{t(runner.refused ? "stuck.runner.refused" : "stuck.runner.offline", { when: format.dateTime(runner.since) })}</p>
      <div className="mt-4">
        <Button asChild>
          <Link to="/settings/harnesses/runners" search={{ runner: runner.id }}>
            {t("stuck.runner.action")}
          </Link>
        </Button>
      </div>
    </article>
  );
}

/**
 * A poll whose last polls failed or were skipped, in the Inbox's Stuck group, for its person and managers: when it last
 * tried, and Open the trigger (its agent's triggers). It leaves once a poll goes through or the trigger is turned off.
 */
export function StuckPoll({ poll: failing }: { poll: FailingPoll }) {
  const poll = visibleDeep(failing);
  const { t } = useTranslation("questions");
  const format = useFormat();
  const line = t(poll.failed ? "stuck.poll.failed" : "stuck.poll.missed", { trigger: poll.name, count: 3 });
  return (
    <article aria-label={line} className="rounded-3xl bg-paper p-4 sm:p-6 text-[14px] shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-danger">{t("stuck.tag")}</span>
        <span>{poll.name}</span>
      </p>
      <h3 tabIndex={-1} className="break-words text-[15px] font-medium">
        {line}
      </h3>
      <p className="mt-1">{t("stuck.poll.at", { when: format.dateTime(poll.at) })}</p>
      <div className="mt-4">
        <Button asChild>
          <Link to="/settings/agents/$id" params={{ id: poll.agentId }} search={{ tab: "triggers" }}>
            {t("stuck.poll.action")}
          </Link>
        </Button>
      </div>
    </article>
  );
}
