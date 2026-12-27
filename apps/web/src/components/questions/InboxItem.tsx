import { visibleDeep } from "@dispand/domain/visible-text";
import type { Answer, QuestionPayload } from "@dispand/runner-protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { ConsentPrompt } from "./ConsentPrompt.tsx";
import { MoveMenu } from "./MoveItem.tsx";
import { cardRead } from "./ProposalItems.tsx";
import { PluginUpdateItem } from "./PluginUpdateItem.tsx";
import { RecordedProposalScope } from "./RecordedProposalScope.tsx";
import { type About, approvalWords, checkpointInput, checkpointKind, QuestionForm, turnLimitInput } from "./QuestionForm.tsx";

export type InboxEntry = Awaited<ReturnType<typeof api.questions.list>>[number];

/** Above an Approval: what started its Job, then, while it waits, what the Job did so far (its tool calls by name, most used first). */
function Started({ item }: { item: InboxEntry }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const { tools: shown, others } = item.status === "pending" ? item.soFar : { tools: [], others: 0 };
  const tools = [...shown.map((s) => t("soFar.tool", { name: s.name, count: s.count })), ...(others > 0 ? [t("soFar.more", { count: others })] : [])];
  if (!item.cause && tools.length === 0) return null;
  return (
    <div className="mb-3 space-y-1">
      {item.cause && <CauseLine cause={item.cause} />}
      {tools.length > 0 && <p className="text-[13px] text-muted wrap-anywhere">{t("soFar.line", { tools: format.list(tools) })}</p>}
    </div>
  );
}

/** What came of an allowed Approval (`outcomeOf`): done or failed for a call Dispand made, else whether the answer reached the agent. */
function OutcomeLine({ outcome }: { outcome: NonNullable<InboxEntry["outcome"]> }) {
  const { t } = useTranslation("questions");
  return <p className={`text-[13px] ${outcome === "failed" ? "text-danger" : "text-muted"}`}>{t(`outcome.${outcome}`)}</p>;
}

/** What started an unattended Job (`causeView`): when, and for a row change which table and how; null for any other start. */
function CauseLine({ cause }: { cause: NonNullable<InboxEntry["cause"]> }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const at = format.dateTime(cause.at);
  if (cause.kind === "job") {
    const op = cause.operation === "created" || cause.operation === "failed" ? cause.operation : "finished";
    return <p className="text-[13px] text-muted">{t(`cause.job.${op}`, { at })}</p>;
  }
  if (cause.kind !== "event") return <p className="text-[13px] text-muted">{t(`cause.${cause.kind}`, { at })}</p>;
  const op = cause.operation === "created" || cause.operation === "updated" || cause.operation === "deleted" ? cause.operation : "event";
  return <p className="text-[13px] text-muted wrap-anywhere">{t(`cause.${op}`, { at, table: cause.table ?? t("cause.deletedTable") })}</p>;
}

/** Hears what an answer did, for the Inbox to say, and whether the item still waits (`stays`: a plugin update's next value). */
export type OnActed = (said: string, stays?: boolean) => void;

/** An approval an agent asked for with `request_approval`, also once retention removed its words (`approvalWords` gives null then). */
const askedInWords = (payload: QuestionPayload) => payload.kind === "permission" && payload.toolName === "request_approval";

/** The inbox's lines in the page's language: what was asked, and the answer in the owner's words. */
export function useInboxText() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const list = (given: string | string[]) => (Array.isArray(given) ? format.list(given) : given);
  /** What was asked, in a line or two, for an item that is done. */
  const askedText = (payload: QuestionPayload, about?: About | null, rootId?: string | null): string => {
    if (rootId) {
      const c = checkpointInput(payload);
      return t(`asked.checkpoint.${checkpointKind(c)}` as "asked.checkpoint.other", { count: c.jobs });
    }
    const limit = turnLimitInput(payload);
    // No count once retention emptied the run (its input is `{}`): no number rather than a false one.
    if (limit) return limit.calls ? t("asked.turnLimit", { count: limit.calls }) : t("asked.turnLimitEmptied");
    if (payload.kind === "choice") return payload.questions.map((q) => q.question).join(" · ");
    if (payload.kind === "consult") return payload.question;
    const words = approvalWords(payload);
    if (words !== null) return t("asked.words", { words });
    if (askedInWords(payload)) return t("asked.approval");
    if (payload.kind === "permission") {
      const input = typeof payload.input === "string" ? payload.input : JSON.stringify(payload.input);
      const what = about ? `${about.tool}: ${about.action}` : payload.toolName;
      return input && input !== "{}" ? t("asked.useWith", { what, input }) : t("asked.use", { what });
    }
    return t("asked.confirm");
  };
  /** The answer in the owner's words. */
  const answerLine = (answer: Answer, payload?: QuestionPayload, rootId?: string | null, replied?: boolean): string => {
    if (replied) return t("answer.replied");
    if (rootId && answer.kind === "permission") return t(`answer.checkpoint.${answer.decision}`);
    if (payload && turnLimitInput(payload) && answer.kind === "permission")
      return t(answer.decision === "deny" ? "answer.turnLimit.deny" : "answer.turnLimit.allow");
    // An approval asked in words is approved or denied; a tool call is allowed or denied.
    if (payload && askedInWords(payload) && answer.kind === "permission" && answer.decision !== "deny") return t("answer.approved");
    if (answer.kind === "choice") {
      return Object.entries(answer.answers)
        .map(([question, given]) => t("answer.choice", { question, answer: list(given) }))
        .join(" · ");
    }
    if (answer.kind === "permission") {
      const scope = answer.remember ?? "none";
      if (answer.decision === "deny") return answer.message ? t(`answer.denyMessage.${scope}`, { message: answer.message }) : t(`answer.deny.${scope}`);
      return answer.decision === "allow-always" ? t("answer.allowAlways") : t(`answer.allow.${scope}`);
    }
    if (answer.kind === "consult") return answer.outcome === "answered" ? t("answer.consultAnswered") : t("answer.consultNone");
    return answer.confirmed ? t("answer.confirmed") : answer.feedback ? t("answer.notConfirmedWith", { feedback: answer.feedback }) : t("answer.notConfirmed");
  };
  return { askedText, answerLine };
}

/** Why an item reached you when it wasn't the agent's pick: passed to you, or the one before could no longer be asked. */
function EscalationLine({ escalation, from }: { escalation: NonNullable<InboxEntry["escalation"]>; from: string }) {
  const { t } = useTranslation("questions");
  return (
    <div className="mb-3 space-y-1 text-[13px]">
      <p className="font-medium">{t("escalation.asksYou", { agent: from })}</p>
      {escalation.reason === "passed" ? (
        <p className="text-faint">{t("escalation.passedToYou", { name: escalation.by ?? t("escalation.formerMember") })}</p>
      ) : escalation.previous || escalation.left ? (
        <p className="text-faint">
          {t(escalation.left === "timeout" ? "escalation.timedOut" : "escalation.previous", { name: escalation.previous ?? t("escalation.formerMember") })}
        </p>
      ) : escalation.reason === "noFit" ? (
        <p className="text-faint">{t("escalation.noFit")}</p>
      ) : escalation.reason === "creator" ? (
        <p className="text-faint">{t("escalation.creator")}</p>
      ) : null}
    </div>
  );
}

/** An item answered, or moved, elsewhere (the chat, another tab, a colleague): `line` says so, with focus, before the card leaves or moves to Done. */
function useGone(onMoved?: (said: string) => void) {
  const queryClient = useQueryClient();
  const [conflict, setConflict] = useState(false);
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (conflict) line.current?.focus();
  }, [conflict]);
  const gone = () => {
    setConflict(true);
    setTimeout(() => {
      // Focus goes on with the card, unless the reader moved it meanwhile.
      if (line.current && document.activeElement === line.current) onMoved?.("");
      void queryClient.invalidateQueries({ queryKey: orpc.questions.key() });
    }, 2500);
  };
  return { conflict, line, gone };
}

/** Who answered a done item, and when: an agent (with its Job), you, or someone else. */
function AnsweredBy({ item }: { item: InboxEntry }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (
    <p className="text-[13px] text-faint">
      {item.answeredBy?.type === "agent" ? (
        <>
          {t("answeredByAgent", { name: item.answeredBy.name })}
          {item.answeredBy.runId && (
            <>
              {" · "}
              <Link to="/settings/workflows/runs/$runId" params={{ runId: item.answeredBy.runId }} className="text-accent hover:underline">
                {t("openJob")}
              </Link>
            </>
          )}
        </>
      ) : (
        <>{item.answeredBy?.type === "user" ? t(item.yoursToConsent ? "consent.answeredByOther" : "answeredByYou") : t("answered")}</>
      )}
      {item.answeredAt ? ` · ${format.dateTimeSeconds(item.answeredAt)}` : ""}
    </p>
  );
}

/** Answers a Question, and whether it was already answered or moved elsewhere. */
function useAnswer(onAnswered: (answer: Answer) => void, onMoved?: (said: string) => void) {
  const { conflict, line, gone } = useGone(onMoved);
  const answer = useMutation(
    orpc.questions.answer.mutationOptions({
      onSuccess: (_, input) => onAnswered(input.answer as Answer),
      onError: (error) => {
        const code = (error as { code?: string }).code;
        if (code === "NOT_FOUND" || code === "CONFLICT") gone();
      },
    }),
  );
  return { answer, conflict, line, gone };
}

/** One Question or Approval of the Inbox: answerable while it waits, then shown with its answer, who gave it and when. */
export function InboxItem({
  item: askedItem,
  notices = [],
  onNotices,
  onActed,
  onStarted,
  onMoved,
}: {
  item: InboxEntry;
  /** What an answer to a plugin update's item couldn't make: kept by the Inbox, since this item moves to Done once answered. */ notices?: string[];
  onNotices?: (notices: string[]) => void;
  onActed?: OnActed;
  /** Told whether an answer was started on it (`QuestionForm`). */ onStarted?: (started: boolean) => void;
  /** The item leaves by no answer of the reader's: what the Inbox says of it, nothing when its card said it. */ onMoved?: (said: string) => void;
}) {
  const item = visibleDeep(askedItem); // shown; the forms below get it as asked, and show it their own way
  const { t } = useTranslation("questions");
  const { t: tm } = useTranslation("messages");
  const { askedText, answerLine } = useInboxText();
  const { answer, conflict, line, gone } = useAnswer((given) => onActed?.(answerLine(given, item.payload, item.rootId)), onMoved);
  // A workflow run's item names its workflow, a Job's its agent and its trigger.
  const from = (item.workflow ?? item.agent)?.name ?? t("run");
  const open = item.status === "pending";
  // An agent's inbox: a consult, answered by a Job of that agent, never here.
  const consult = item.kind === "consult";
  // A plugin update's Approval, once done: which update it was for.
  const assistant = tm("agent.assistant.name");
  const updateAsked = item.update?.plugin ? t("update.asked", { assistant, plugin: item.update.plugin.name }) : t("update.askedUnnamed", { assistant });
  return (
    <article
      aria-label={item.kind === "approval" ? t("approvalFrom", { from }) : t("questionFrom", { from })}
      className="rounded-3xl bg-paper p-4 sm:p-6 shadow-card"
    >
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted wrap-anywhere">
        <span className={`rounded-lg px-2 py-1 text-xs font-semibold ${item.kind === "approval" ? "bg-warning/10 text-warning" : "bg-soft text-accent"}`}>
          {item.kind === "approval" ? t("approval") : t("question")}
        </span>
        {item.trial && <span className="rounded-lg bg-hover px-2 py-1 text-xs font-semibold text-fg">{t("trial.tag")}</span>}
        <span>{from}</span>
        {item.trigger && (
          <>
            <span aria-hidden>·</span> <span>{item.trigger.name}</span>
          </>
        )}
        {/* A Job's one step is named after its agent: said once. */}
        {item.step.name !== from && (
          <>
            <span aria-hidden>·</span> <span>{item.step.name}</span>
          </>
        )}
        {item.placement === "chat" && (
          <>
            <span aria-hidden>·</span> <span>{t("askedInChat")}</span>
          </>
        )}
        {item.run.id && (
          <Link
            to="/settings/workflows/runs/$runId"
            params={{ runId: item.run.id }}
            className="ml-auto inline-flex min-h-11 items-center font-medium text-accent hover:underline"
          >
            {t("openRun")}
          </Link>
        )}
      </p>
      <Started item={item} />
      {item.escalation && open && <EscalationLine escalation={item.escalation} from={from} />}
      {open && conflict ? (
        <p ref={line} role="status" tabIndex={-1} className="text-[14px] text-muted">
          {t("answeredElsewhere")}
        </p>
      ) : open && item.update ? (
        <PluginUpdateItem update={askedItem.update!} onNotices={onNotices} onActed={onActed} />
      ) : open && consult ? (
        <div className="space-y-2 text-[14px]">
          <p className="whitespace-pre-wrap break-words text-muted">{askedText(item.payload)}</p>
          {item.consultRunId && (
            <p className="text-[13px] text-faint">
              <Link to="/settings/workflows/runs/$runId" params={{ runId: item.consultRunId }} className="text-accent hover:underline">
                {t("openAnsweringJob")}
              </Link>
            </p>
          )}
        </div>
      ) : open ? (
        <QuestionForm
          question={askedItem}
          busy={answer.isPending}
          error={answer.error?.message ?? null}
          onAnswer={(a) => answer.mutate({ questionId: item.id, answer: a, ...cardRead(item.proposal) })}
          onStarted={onStarted}
        />
      ) : (
        <div className="space-y-2 text-[14px]">
          <p className="whitespace-pre-wrap break-words text-muted">{item.update ? updateAsked : askedText(item.payload, item.about, item.rootId)}</p>
          {item.status === "answered" && item.answer ? (
            <>
              <p className="font-medium">{item.update ? t("update.answered") : answerLine(item.answer, item.payload, item.rootId, item.replied)}</p>
              {item.outcome && <OutcomeLine outcome={item.outcome} />}
              <AnsweredBy item={item} />
            </>
          ) : (
            <p className="text-[13px] text-faint">{item.update ? t("update.expired") : item.orphaned ? t("expiredRestarted") : t("expiredEnded")}</p>
          )}
          {askedItem.proposal && <RecordedProposalScope proposal={askedItem.proposal} />}
          <ConsentPrompt question={item} onContinued={() => onActed?.(t("answered"))} />
        </div>
      )}
      {open &&
        !conflict &&
        !consult &&
        !item.rootId &&
        item.placement !== "chat" &&
        !turnLimitInput(item.payload) &&
        (item.kind === "approval" || item.escalation) && (
          <div className="mt-3">
            <MoveMenu
              questionId={item.id}
              kind={item.kind === "approval" ? "approval" : "question"}
              pass
              onPassed={(name) => onMoved?.(t("move.passed", { name }))}
              onGone={gone}
            />
          </div>
        )}
      {notices.map((n) => (
        <p key={n} role="status" className="text-[13px] text-danger">
          {n}
        </p>
      ))}
    </article>
  );
}
