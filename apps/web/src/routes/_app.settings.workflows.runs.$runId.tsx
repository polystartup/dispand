import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { WhoReads } from "../components/assistant/Sharing.tsx";
import { JobAudit } from "../components/audit/AuditList.tsx";
import { ConversationPerson } from "../components/chat/reader.ts";
import { RunConsults } from "../components/runs/RunConsults.tsx";
import { KeepCase } from "../components/cases/KeepCase.tsx";
import { RunDid } from "../components/runs/RunDid.tsx";
import { RunHelpers } from "../components/runs/RunHelpers.tsx";
import { JobSpend, type JobSpending } from "../components/runs/JobSpend.tsx";
import { RunAgain } from "../components/runs/RunAgain.tsx";
import { RunFailure } from "../components/runs/RunFailure.tsx";
import { RunUncertain } from "../components/runs/RunUncertain.tsx";
import { RunFiles } from "../components/runs/RunFiles.tsx";
import { RunProof } from "../components/runs/RunProof.tsx";
import { RunSteps } from "../components/runs/RunSteps.tsx";
import { RunContext } from "../components/runs/RunContext.tsx";
import { RunBrowser } from "../components/chat/BrowserLive.tsx";
import { StopRun } from "../components/runs/StopRun.tsx";
import { isCaseRun, isTrial, TrialBanner } from "../components/runs/RunTrial.tsx";
import { Status } from "../components/workflow/Runs.tsx";
import { nodesOf } from "@dispand/domain/workflows/model";
import { orpc } from "../lib/api.ts";
import { conversationTarget } from "../lib/conversation-link.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { rangeOf } from "../components/spending/days.ts";
import { useFormat } from "../lib/format.ts";
import { usePageTitle } from "../lib/page-title.ts";
import { POLL_MS, refused, useRun } from "../lib/run-watch.ts";
import { useStored } from "@/lib/message";
import { useWorkspaces } from "../lib/workspace.tsx";
import { managesWorkspace } from "../lib/roles.ts";
import { useCan } from "../lib/can.ts";

export const Route = createFileRoute("/_app/settings/workflows/runs/$runId")({ component: RunPage });

type Run = NonNullable<ReturnType<typeof useRun>>["run"];

/**
 * Where the run is listed, in its own workspace `w`, which the tab may not be in: its workflow's runs (every run once that is
 * `archived`: it has no page then), or its agent's Jobs.
 */
function Back({ run, w, archived, agentName }: Readonly<{ run: Run; w: string; archived: boolean; agentName: string | undefined }>) {
  const { t } = useTranslation("runs");
  const link = "mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted transition hover:text-fg";
  if (run.workflowId)
    return archived ? (
      <Link to="/settings/workflows/runs" search={{ w }} className={link}>
        <ChevronLeft size={15} aria-hidden /> {t("page.runs")}
      </Link>
    ) : (
      <Link to="/settings/workflows/$id/runs" params={{ id: run.workflowId }} search={{ w }} className={link}>
        <ChevronLeft size={15} aria-hidden /> {t("page.runs")}
      </Link>
    );
  if (run.source !== "agent") return null;
  // Its agent was deleted: no page to go back to.
  if (!run.agentId) return <p className="mb-3 text-[13px] text-muted">{run.deletedAgentName ?? t("deletedAgent")}</p>;
  return (
    <Link to="/settings/agents/$id" params={{ id: run.agentId }} search={{ tab: "jobs", w }} className={link}>
      <ChevronLeft size={15} aria-hidden /> {agentName ?? t("page.agent")}
    </Link>
  );
}

/** Reads once more when the run finishes while open: the poll stops then, and its last calls are recorded before the run ends. */
function useReadOnceFinished(finished: boolean | undefined, refetch: () => unknown) {
  const watched = useRef(false);
  useEffect(() => {
    if (finished === false) watched.current = true;
    else if (finished && watched.current) {
      watched.current = false;
      void refetch();
    }
  }, [finished, refetch]);
}

/** What a run waits for, in the Inbox's words when it is an offline runner, and what it spent. */
function Standing(p: Readonly<{ run: Run; waitsForRunner?: string | undefined; spending: JobSpending | undefined }>) {
  const { t } = useTranslation("questions");
  const manages = useCan("budgets");
  return (
    <>
      {p.waitsForRunner && !p.run.finishedAt && (
        <p role="status" className="mt-3 text-[14px]">
          {t("stuck.runner.private", { runner: p.waitsForRunner })}
        </p>
      )}
      {p.spending && <JobSpend spending={p.spending} manages={manages} holdsOnSteps={p.run.source !== "agent"} />}
    </>
  );
}

/** One run as it goes: each step's model, transcript, instructions, outputs, error and questions, to debug it. Someone else's is read-only, and says whose it is. */
/** The agent to continue a Job with in a new conversation once it has ended, while the reader can open it here (`agents.list`). */
function continueWith(run: Run, access: { conversation: unknown }, agents: readonly { id: string }[] | undefined) {
  return run.finishedAt &&
    !run.contentRemovedAt &&
    run.source === "agent" &&
    !access.conversation &&
    run.agentId &&
    agents?.some((a) => a.id === run.agentId) &&
    !run.deletedAgentName
    ? run.agentId
    : null;
}

/**
 * A conversation reached from a list of Jobs goes on, or is read, in the chat as the sidebar's link does.
 * It follows the run while it is open (continuation changes with the trigger and the steps), and only this run's own row counts.
 */
function useConversation(runId: string, enabled: boolean, finished: boolean) {
  const found = useQuery({
    ...orpc.runs.conversations.queryOptions({ input: { runId } }),
    enabled,
    refetchInterval: (q) => (finished || q.state.error ? false : POLL_MS),
  }).data?.[0];
  return found?.id === runId ? found : undefined;
}

function RunPage() {
  const { t } = useTranslation("runs");
  const stored = useStored();
  const format = useFormat();
  const { runId } = Route.useParams();
  const check = useQuery({
    ...orpc.runs.access.queryOptions({ input: { runId } }),
    retry: false,
    // Recheck permission even when the run is quiet or complete.
    refetchInterval: POLL_MS,
  });
  // A check that fails on the way keeps what the last one said: only a refusal takes the run off the page.
  const access = refused(check.error) ? undefined : check.data;
  const canManage = !!access?.canManage;
  const live = useRun(access ? runId : null);
  const state = live?.run.id === runId ? live : null;
  const run = state?.run;
  const workflow = useQuery({
    ...orpc.workflows.get.queryOptions({ input: { id: run?.workflowId ?? "", version: run?.version ?? 0 } }),
    enabled: !!run?.workflowId,
    staleTime: Infinity,
  });
  // A Job has no workflow: its definition is its own, and it goes back to its agent.
  const job = useQuery({ ...orpc.jobs.def.queryOptions({ input: { runId } }), enabled: run?.source === "agent", staleTime: Infinity });
  const agents = useQuery(orpc.agents.list.queryOptions());
  // Whom the run's escalations went to, by name: asked before any early return, as every hook is.
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!state?.questions.some((q) => q.escalation || q.waitsFor) });
  // A step's instructions are kept from its start: asked again as each one starts.
  const started = state?.steps.filter((s) => s.prompt !== null).length;
  const instructions = useQuery({
    ...orpc.runs.instructions.queryOptions({ input: { runId } }),
    queryKey: [...orpc.runs.instructions.queryKey({ input: { runId } }), started],
    enabled: !!run,
    placeholderData: keepPreviousData,
  });
  // Its spend and what holds it: read in this workspace, so a run opened from another one shows none.
  const spending = useQuery({
    ...orpc.spending.job.queryOptions({ input: { runId } }),
    enabled: !!run,
    retry: false,
    refetchInterval: (q) => (run?.finishedAt || q.state.error ? false : POLL_MS),
  });
  // The reader's own limits, to say the share a plan-limit hold waits at: only when the Job runs on their subscription.
  const onMine = !!spending.data?.subscription?.yours && !!state?.steps.some((s) => s.paused === "planLimit");
  const mine = useQuery({ ...orpc.spending.mine.queryOptions({ input: rangeOf("7", spending.data?.timeZone ?? "UTC") }), enabled: onMine });
  const own = onMine ? Object.fromEntries((mine.data?.enrollments ?? []).filter((e) => e.live).map((e) => [e.harness, e.caps])) : undefined;
  useReadOnceFinished(run ? !!run.finishedAt : undefined, spending.refetch);
  const conversation = useConversation(runId, !!access, !!run?.finishedAt);
  const { current } = useWorkspaces();
  // A manager stops a colleague's Job, and its helpers, from a tab on its own workspace, as `runs.stop` checks: their own, from any.
  const mayStop = !!access?.canStop && (canManage || current?.workspaceId === access.workspaceId);
  const audit = useCan("audit");

  const name = workflow.data?.name ?? job.data?.trigger.field.label;
  // Nothing of a run its reader may no longer read stays in the tab's title.
  usePageTitle(!access || !run ? undefined : name ? `${name} · ${t("page.run")}` : t("page.run"));

  if (check.error && !access)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("page.failed")}
      </p>
    );
  if (!access || !state || !run) return null;

  const agentNames = new Map(agents.data?.map((a) => [a.id, qualifiedName(a.plugin?.name ?? null, a.name)]));
  const peopleNames = new Map(people.data?.map((p) => [p.id, p.name]));
  const def = workflow.data?.def ?? job.data;
  // A Job of a deleted agent names it as it kept it, on its steps too. A step of someone else's run of another workspace than
  // the tab's may be on an agent this list lacks, not a deleted one.
  if (def && (job.data || !canManage))
    for (const node of nodesOf(def)) {
      if (node.agentId && !agentNames.has(node.agentId)) agentNames.set(node.agentId, job.data ? (run.deletedAgentName ?? node.name) : t("page.agent"));
    }

  return (
    <>
      <Back
        run={run}
        w={access.workspaceId}
        // One this tab's workspace can't read, such as another workspace's, may be archived too: every run lists it either way.
        archived={!!workflow.data?.archived || workflow.isError}
        agentName={run.agentId ? agentNames.get(run.agentId) : undefined}
      />
      {isTrial(run.trigger) && <TrialBanner canManage={canManage} triggerId={run.triggerId} trigger={run.trigger} startedAt={run.createdAt} />}
      <header className="mb-6">
        <h1 className="truncate text-[28px] font-semibold leading-tight tracking-tight">{name ?? t("page.run")}</h1>
        {check.data?.managersOnly && <p className="mt-1 text-[14px] font-medium text-muted">{t("managersOnlyJob")}</p>}
        {check.data?.narrowed && <p className="mt-1 text-[14px] text-muted">{t("narrowedJob")}</p>}
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[14px] text-muted">
          <Status status={spending.data?.paused && !run.finishedAt ? "paused" : run.status} />
          <span>
            {run.workflowId ? ` · ${t("page.version", { version: run.version })}` : ""} · {t("page.started", { when: format.dateTimeSeconds(run.createdAt) })} ·{" "}
            {run.finishedAt ? t("page.took", { duration: format.duration(run.createdAt, run.finishedAt) }) : t("stillGoing")}
          </span>
        </p>
        {access.conversation && <WhoReads runId={runId} agent={agentNames.get(run.agentId ?? "") ?? run.deletedAgentName ?? t("page.agent")} />}
        {conversation && (
          <Link {...conversationTarget(conversation)} className="mt-3 inline-flex min-h-11 items-center text-[14px] font-medium text-accent hover:underline">
            {t(conversation.canContinue ? "page.continue" : "page.open")}
          </Link>
        )}
        {!canManage && !access.conversation && !access.takesContext && (
          <p role="status" className="mt-3 text-[14px] text-muted">
            {t("page.theirs", { name: access.startedBy ?? t("formerMember") })}
          </p>
        )}
        <RunContext runId={run.id} continueIn={continueWith(run, access, agents.data)} access={access} />
        <Standing run={run} waitsForRunner={access.waitsForRunner} spending={spending.data} />
        {mayStop && (
          <div className="mt-3">
            <StopRun runId={run.id} status={run.status} />
          </div>
        )}
        {run.source === "agent" && run.agentId && run.finishedAt && !isCaseRun(run.trigger) && <KeepCase runId={run.id} agentId={run.agentId} />}
        {run.error && (
          <p role="alert" className="mt-3 whitespace-pre-wrap rounded-xl bg-surface px-4 py-3 text-[14px] text-danger shadow-card">
            {stored(run.error)}
          </p>
        )}
        <RunFailure runId={run.id} access={access} />
        <RunUncertain calls={state.uncertain} />
        {access && run.source === "agent" && <RunAgain runId={run.id} rerun={access.rerun} />}
        {run.contentRemovedAt && (
          <p role="status" className="mt-3 rounded-xl bg-surface px-4 py-3 text-[14px] text-muted shadow-card">
            {t("page.contentRemoved", { when: format.date(run.contentRemovedAt) })}
          </p>
        )}
      </header>
      {/* While it runs, whoever reads the Job may watch the browser its agent works with. */}
      {!run.finishedAt && !run.contentRemovedAt && <RunBrowser runId={run.id} messages={state.messages} steps={state.steps} />}
      {run.source === "agent" && <RunProof proof={run.proof} correcting={run.correcting} />}
      {run.source === "agent" && <RunDid runId={run.id} live={!run.finishedAt} succeeded={run.status === "succeeded"} />}
      {run.source === "agent" && <RunConsults runId={run.id} live={!run.finishedAt} />}
      {run.source === "agent" && <RunHelpers runId={run.id} live={!run.finishedAt} stoppable={mayStop} />}
      {run.source === "agent" && !run.contentRemovedAt && <RunFiles messages={state.messages} />}
      {/* To a colleague its cards and lines speak of its person, as the chat's do: a Job in no conversation is its starter's. */}
      <ConversationPerson.Provider
        value={access.conversation ? (access.conversation.mine ? undefined : access.conversation.person) : canManage ? undefined : access.startedBy}
      >
        <RunSteps
          state={state}
          def={def}
          agentNames={agentNames}
          peopleNames={peopleNames}
          spend={new Map(spending.data?.steps.map((s) => [s.stepRunId, s]))}
          models={spending.data?.models}
          systemPrompts={new Map(instructions.data?.map((i) => [i.stepRunId, i.text]))}
          held={new Map(spending.data?.held.map((s) => [s.stepRunId, s.holds]))}
          unpriced={new Map(spending.data?.held.map((s) => [s.stepRunId, s.unpriced]))}
          zone={spending.data?.timeZone}
          manages={managesWorkspace(current?.role)}
          own={own}
          movable={current?.workspaceId === check.data?.workspaceId}
          canAct={access.canContinueWait && (canManage || current?.workspaceId === access.workspaceId)}
        />
      </ConversationPerson.Provider>
      {/* `canManage` is the run's starter, whatever their role: the Audit is the workspace's managers' (`audit.list`). */}
      {audit && canManage && run.source === "agent" && <JobAudit jobId={run.id} live={!run.finishedAt} />}
    </>
  );
}
