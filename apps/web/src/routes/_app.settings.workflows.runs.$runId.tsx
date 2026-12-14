import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { JobAudit } from "../components/audit/AuditList.tsx";
import { RunConsults } from "../components/runs/RunConsults.tsx";
import { JobSpend } from "../components/runs/JobSpend.tsx";
import { RunFailure } from "../components/runs/RunFailure.tsx";
import { RunSteps } from "../components/runs/RunSteps.tsx";
import { StopRun } from "../components/runs/StopRun.tsx";
import { Status } from "../components/workflow/Runs.tsx";
import { nodesOf } from "@dispand/domain/workflows/model";
import { orpc } from "../lib/api.ts";
import { conversationLink } from "../lib/conversation-link.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { useFormat } from "../lib/format.ts";
import { POLL_MS, useRun } from "../lib/run-watch.ts";
import { useStored } from "@/lib/message";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app/settings/workflows/runs/$runId")({ component: RunPage });

type BackTo = { run: NonNullable<ReturnType<typeof useRun>>["run"]; archived: boolean; agentName: string | null | undefined; listed: boolean };

/** Where the run is listed: its workflow's runs (every run once that is `archived`), or its agent's Jobs when the reader may open that agent (`listed`). */
function Back({ run, archived, agentName, listed }: BackTo) {
  const { t } = useTranslation("runs");
  const link = "mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted transition hover:text-fg";
  if (run.workflowId)
    return archived ? (
      <Link to="/settings/workflows/runs" className={link}>
        <ChevronLeft size={15} aria-hidden /> {t("page.runs")}
      </Link>
    ) : (
      <Link to="/settings/workflows/$id/runs" params={{ id: run.workflowId }} className={link}>
        <ChevronLeft size={15} aria-hidden /> {t("page.runs")}
      </Link>
    );
  if (run.source !== "agent") return null;
  // Its agent was deleted, or is another person's Stem: named, with no page to go back to.
  if (!run.agentId || !listed)
    return <p className="mb-3 text-[13px] text-muted">{run.agentId ? (agentName ?? t("page.agent")) : (run.deletedAgentName ?? t("deletedAgent"))}</p>;
  return (
    <Link to="/settings/agents/$id" params={{ id: run.agentId }} search={{ tab: "jobs" }} className={link}>
      <ChevronLeft size={15} aria-hidden /> {agentName ?? t("page.agent")}
    </Link>
  );
}

/** One run as it goes: each step's prompt, outputs, error, transcript and questions, to debug it. Someone else's is read-only, and says whose it is. */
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
  const canManage = check.isSuccess && check.data.canManage;
  const live = useRun(check.isSuccess ? runId : null);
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
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!state?.questions.some((q) => q.escalation) });
  // Its spend and what holds it: read in this workspace, so a run opened from another one shows none.
  const spending = useQuery({
    ...orpc.spending.job.queryOptions({ input: { runId } }),
    enabled: !!run,
    retry: false,
    refetchInterval: (q) => (run?.finishedAt || q.state.error ? false : POLL_MS),
  });
  // Read once more when it finishes while open: the poll stops then, and its last calls are recorded before the run ends.
  const refetchSpending = spending.refetch;
  const watched = useRef(false);
  const finished = run ? !!run.finishedAt : undefined;
  useEffect(() => {
    if (finished === false) watched.current = true;
    else if (finished && watched.current) {
      watched.current = false;
      void refetchSpending();
    }
  }, [finished, refetchSpending]);
  // A chat reached from "View all" continues in the chat as the sidebar's link does; one the viewer may only read says so.
  // It follows the run while it is open (continuation changes with the trigger and the steps), and only this run's own row counts.
  const found = useQuery({
    ...orpc.runs.conversations.queryOptions({ input: { runId } }),
    enabled: check.isSuccess,
    refetchInterval: (q) => (run?.finishedAt || q.state.error ? false : POLL_MS),
  }).data?.[0];
  const conversation = found?.id === runId ? found : undefined;
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";

  if (check.error)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("page.failed")}
      </p>
    );
  if (!state || !run) return null;

  const agentNames = new Map(agents.data?.map((a) => [a.id, qualifiedName(a.plugin?.name ?? null, a.name)]));
  const peopleNames = new Map(people.data?.map((p) => [p.id, p.name]));
  // A Job of a deleted agent, or of another person's Stem, names it on its steps too.
  const jobAgent = check.data?.agentName;
  if (job.data && jobAgent)
    for (const node of nodesOf(job.data)) {
      if (node.agentId && !agentNames.has(node.agentId)) agentNames.set(node.agentId, jobAgent);
    }

  return (
    <>
      <Back
        run={run}
        archived={!!workflow.data?.archived}
        agentName={run.agentId && (agentNames.get(run.agentId) ?? jobAgent)}
        listed={!agents.data || agents.data.some((a) => a.id === run.agentId)}
      />
      <header className="mb-6">
        <h1 className="truncate text-[28px] font-semibold leading-tight tracking-tight">
          {workflow.data?.name ?? job.data?.trigger.field.label ?? t("page.run")}
        </h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[14px] text-muted">
          <Status status={spending.data?.paused && !run.finishedAt ? "paused" : run.status} />
          <span>
            {run.workflowId ? ` · ${t("page.version", { version: run.version })}` : ""} · {t("page.started", { when: format.dateTimeSeconds(run.createdAt) })} ·{" "}
            {run.finishedAt ? t("page.took", { duration: format.duration(run.createdAt, run.finishedAt) }) : t("stillGoing")}
          </span>
        </p>
        {check.isSuccess && !canManage ? (
          <p role="status" className="mt-3 text-[14px] text-muted">
            {t("page.theirs", { name: check.data.startedBy ?? t("formerMember") })}
          </p>
        ) : (
          conversation &&
          (conversation.canContinue ? (
            <Link {...conversationLink(conversation)} className="mt-3 inline-flex min-h-11 items-center text-[14px] font-medium text-accent hover:underline">
              {t("page.continue")}
            </Link>
          ) : (
            <p role="status" className="mt-3 text-[14px] text-muted">
              {t("page.readOnly")}
            </p>
          ))
        )}
        {spending.data && <JobSpend spending={spending.data} manages={manages} holdsOnSteps={run.source !== "agent"} />}
        {canManage && (
          <div className="mt-3">
            <StopRun runId={run.id} status={run.status} />
          </div>
        )}
        {run.error && (
          <p role="alert" className="mt-3 whitespace-pre-wrap rounded-xl bg-surface px-4 py-3 text-[14px] text-danger shadow-card">
            {stored(run.error)}
          </p>
        )}
        {check.data && <RunFailure runId={run.id} access={check.data} />}
        {run.contentRemovedAt && (
          <p role="status" className="mt-3 rounded-xl bg-surface px-4 py-3 text-[14px] text-muted shadow-card">
            {t("page.contentRemoved", { when: format.date(run.contentRemovedAt) })}
          </p>
        )}
      </header>
      {canManage && run.source === "agent" && <RunConsults runId={run.id} live={!run.finishedAt} />}
      <RunSteps
        state={state}
        def={workflow.data?.def ?? job.data}
        agentNames={agentNames}
        peopleNames={peopleNames}
        spend={new Map(spending.data?.steps.map((s) => [s.stepRunId, s]))}
        held={new Map(spending.data?.held.map((s) => [s.stepRunId, s.holds]))}
        unpriced={new Set(spending.data?.held.filter((s) => s.unpriced).map((s) => s.stepRunId))}
        zone={spending.data?.timeZone}
        manages={manages}
      />
      {canManage && run.source === "agent" && <JobAudit jobId={run.id} live={!run.finishedAt} />}
    </>
  );
}
