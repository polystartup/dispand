import {
  ActionBarPrimitive,
  AuiConfig,
  AuiIf,
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  SelectionToolbarPrimitive,
  SuggestionPrimitive,
  Tools,
  groupPartByType,
  useAui,
  useAuiEvent,
  useAuiState,
  useThreadViewportStore,
  type AppendMessage,
  type AssistantRuntime,
  type TextMessagePartComponent,
  type ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import type { Answer } from "@dispand/runner-protocol";
import type { RecordResult } from "@dispand/domain/messages/record-result.ts";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDown, Check, ChevronDown, Copy, MessageSquare, Quote, Users, X } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useTranslation } from "react-i18next";
import { createContext, type ComponentProps, type ReactNode, type Ref, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import {
  ARTIFACT_TOOL,
  CONSULT_TOOL,
  JOB_TOOL,
  FILE_TOOL,
  SETUP_TOOL,
  EVENT_TOOL,
  SWITCH_TOOL,
  heldAttachments,
  proposalStacks,
  QUESTION_TOOL,
  RECORD_TOOL,
  threadMessages,
  WORK_TOOL,
  useRunThread,
  useTranscript,
} from "../../lib/assistant-runtime.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { RecordedProposalScope } from "../questions/RecordedProposalScope.tsx";
import { cardRead } from "../questions/ProposalItems.tsx";
import { ProposalSummary } from "../questions/ProposalSummary.tsx";
import { pageOf, PageReady } from "../questions/PageProposal.tsx";
import { ConsentPrompt } from "../questions/ConsentPrompt.tsx";
import { approvalWords, QuestionForm } from "../questions/QuestionForm.tsx";
import type { ProposalView } from "../questions/ProposalItems.tsx";
import { NO_GATE, ProposalScanGate, type ScanGate, scannedInstalls } from "../questions/ProposalScan.tsx";
import { isTrial } from "../runs/RunTrial.tsx";
import { Button } from "../ui/button.tsx";
import { AgentText } from "./AgentText.tsx";
import { ChatLine, ChatMoved, pickedIn } from "./ChatMoved.tsx";
import { ChatPaused } from "./ChatPaused.tsx";
import { ChatWait } from "./ChatWait.tsx";
import { ChatPlanLimit } from "./ChatPlanLimit.tsx";
import { ChatSpending } from "./ChatSpending.tsx";
import { DraftPrompt } from "../ArtifactFrame.tsx";
import { ArtifactPart } from "./ArtifactPart.tsx";
import { JobPart } from "./JobPart.tsx";
import { FilePart } from "./FilePart.tsx";
import { SetupPart } from "./SetupPart.tsx";
import { EventPart } from "./EventPart.tsx";
import { SwitchPart } from "./SwitchPart.tsx";
import { HoldFollow, StemTurn, WorkPart } from "./WorkPart.tsx";
import { BrowserRun } from "./BrowserLive.tsx";
import { MessageAttachment } from "./Attachment.tsx";
import { ConversationPerson, useConversationPerson } from "./reader.ts";
import { StemGreeting } from "../assistant/StemGreeting.tsx";
import { StemMark } from "../assistant/StemMark.tsx";
import { ReadAloud } from "./ReadAloud.tsx";
import { readyMade } from "../../lib/ready-made.ts";

type Question = RunSnapshot["questions"][number] & { trial?: boolean };

/** Stop can withdraw a proposal in the same conversation. */
export const turnActionKey = (runId: string | null | undefined, action: "stop" | "proposal") => ["chat-turn", runId, action];

/** The chat's questions by id: a question's part of the thread only carries its id. */
const Questions = createContext<Map<string, Question>>(new Map());
/** The proposals asked since the same request, by the first of them (`proposalStacks`). */
const Proposals = createContext({ stacks: new Map<string, string[]>(), stem: false });
const bubble = "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md px-4 py-3 text-base leading-relaxed";

const OwnerText: TextMessagePartComponent = ({ text }) => (
  <div className="flex justify-end">
    <p data-aui-quote-selectable className={`${bubble} bg-paper text-fg shadow-card`}>
      {text}
    </p>
  </div>
);

/** Display the saved result only: opening history never re-reads or changes a record. */
const RecordPart: ToolCallMessagePartComponent<{ id: string }, RecordResult> = ({ result }) => {
  const { t } = useTranslation("chat");
  if (!result) return null;
  const valueText = (value: RecordResult["fields"][number]["value"]) =>
    value === null
      ? t("recordEmpty")
      : typeof value === "boolean"
        ? t(value ? "recordYes" : "recordNo")
        : Array.isArray(value)
          ? value.join("\n") || t("recordEmpty")
          : String(value);
  return (
    <Collapsible.Root defaultOpen className="rounded-2xl bg-paper shadow-card text-[13px]">
      <Collapsible.Trigger className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
        <span>{t("recordResult")}</span>
        <ChevronDown size={16} aria-hidden />
      </Collapsible.Trigger>
      <Collapsible.Content className="rounded-b-xl bg-soft">
        {result.fields.length ? (
          <dl className="space-y-3 p-3">
            {result.fields.map((field) => (
              <div key={field.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
                <dt className="whitespace-pre-wrap break-words text-muted">{field.name}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-words">{valueText(field.value)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="p-3 text-muted">{t("recordNoFields")}</p>
        )}
      </Collapsible.Content>
    </Collapsible.Root>
  );
};

/** The question to the reader that the work of one of these consults waits on. Read again whenever their questions change (`NotificationsBell`). */
export function useConsultsQuestion(consultIds: string[]) {
  const waiting = useQuery({ ...orpc.questions.list.queryOptions({ input: { status: "pending" } }), enabled: consultIds.length > 0 });
  return waiting.data?.find((item) => item.consults.some((id) => consultIds.includes(id)));
}

/** A consult of the chat's agent, as one quiet line naming the agent it asks, and the question to its reader that its work waits on. */
const ConsultPart: ToolCallMessagePartComponent<{ questionId: string }> = ({ args }) => {
  const { t } = useTranslation("chat");
  const q = useContext(Questions).get(args.questionId);
  const agents = useQuery(orpc.agents.list.queryOptions());
  const consultedId = q?.payload.kind === "consult" ? q.payload.agentId : undefined;
  const now = agents.data?.find((a) => a.id === consultedId)?.name;
  // A deleted agent is named as its consulted Job kept it: "Order drafter (Deleted)".
  const consults = useQuery({ ...orpc.jobs.consults.queryOptions({ input: { runId: q?.runId ?? "" } }), enabled: !!q && !!agents.data && !now });
  const waits = useConsultsQuestion(q && consultedId && q.status === "pending" ? [q.id] : []);
  if (!q || q.payload.kind !== "consult") return null;
  const agent = now ?? (agents.data ? (consults.data?.asked.find((c) => c.questionId === q.id)?.agent ?? t("deletedAgent")) : t("otherAgent"));
  const failed = q.status === "answered" && q.answer?.kind === "consult" && q.answer.outcome === "failed";
  const text = waits
    ? t("consultWaits", { agent })
    : q.status === "pending"
      ? t("consulting", { agent })
      : failed
        ? t("noAnswerFrom", { agent })
        : t("consulted", { agent });
  return (
    <p className="flex items-start gap-2 rounded-2xl bg-paper shadow-card px-3 py-2 text-[13px] text-muted">
      <Users size={14} className="mt-0.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {text}
        {waits && (
          <>
            {" "}
            <Link to="/inbox" search={{ item: waits.id }} className="text-accent hover:underline">
              {t("openQuestion")}
            </Link>
          </>
        )}
        {q.status !== "pending" && q.consultRunId && (
          <>
            {" · "}
            <Link to="/settings/workflows/runs/$runId" params={{ runId: q.consultRunId }} className="text-accent hover:underline">
              {t("seeConsult", { agent })}
            </Link>
          </>
        )}
      </span>
    </p>
  );
};

/** Who answered a question, by name: null for its reader. Their own names come from the workspace's people, so someone who left has none. */
function useAnswerer(q: Question | undefined): string | null {
  const { t } = useTranslation("runs");
  const person = useConversationPerson();
  const by = q?.answeredBy;
  const userId = typeof by === "object" ? by.userId : undefined;
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!userId });
  if (by === "you") return null;
  if (typeof by === "object" && by.name) return by.name;
  if (userId) return people.data ? (people.data.find((p) => p.id === userId)?.name ?? t("formerMember")) : t("someone");
  // Not recorded: in a chat, its person answers.
  return person === undefined ? null : (person ?? t("formerMember"));
}

/** A question's answer, as a sentence that may start with a name: `first-letter:uppercase` where it stands alone. */
function useAnsweredText(q: Question | undefined): string {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const name = useAnswerer(q);
  const a = q?.answer;
  if (!a) return t("answered");
  if (a.kind === "consult") return a.outcome === "answered" ? t("consultAnswered") : t("consultNone");
  // Their message follows in the thread.
  if (q.replied) return name === null ? t("replied") : t("their.replied", { name });
  if (name !== null) {
    if (a.kind === "choice") return t("their.answered", { name, answers: format.list(Object.values(a.answers).flat()) });
    if (a.kind === "confirm-outputs") return t(a.confirmed ? "their.goAhead" : "their.notYet", { name });
    if (a.decision !== "deny") return t(q.proposalId ? "their.approved" : "their.allowed", { name });
    if (!q.proposalId) return t("their.denied", { name });
    return a.message ? t("their.declinedWith", { name, message: a.message }) : t("their.declined", { name });
  }
  if (a.kind === "choice") return t("youAnswered", { answers: format.list(Object.values(a.answers).flat()) });
  if (a.kind === "permission" && q.proposalId)
    return a.decision === "deny" ? (a.message ? t("declinedWith", { message: a.message }) : t("declined")) : t("approved");
  if (a.kind === "permission") return a.decision === "deny" ? t("denied") : t("allowed");
  return a.confirmed ? t("goAhead") : t("notYet");
}

/** A question of the chat, answered here or in the Inbox (whichever comes first). The answer goes through `questions.answer`, as everywhere. */
const QuestionPart: ToolCallMessagePartComponent<{ questionId: string }> = ({ args }) => {
  const { t } = useTranslation("chat");
  const q = useContext(Questions).get(args.questionId);
  const answeredText = useAnsweredText(q);
  const queryClient = useQueryClient();
  const stop = { mutationKey: turnActionKey(q?.runId, "stop") };
  const stopping = useIsMutating(stop) > 0;
  const card = useRef<HTMLElement>(null);
  const [conflict, setConflict] = useState(false);
  // Answered while shown: the form folds into its line. One answered before it was shown is only its line.
  const [sawPending] = useState(q?.status === "pending");
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.questions.key() });
  const answer = useMutation({
    ...orpc.questions.answer.mutationOptions({
      onError: (err) => {
        setConflict((err as { code?: string }).code === "CONFLICT");
        refresh();
      },
    }),
    // A success reads the questions in `lib/query-client.ts`, which a proposal's own mutation key (`turnActionKey`, for
    // the stop guard) hides it from.
    ...(q?.proposal && { mutationKey: turnActionKey(q.runId, "proposal"), onSuccess: refresh }),
  });
  if (!q) return null;
  // Someone else's to answer (`waitsFor`): the reader sees what is asked, with no control.
  const theirs = q.waitsFor !== undefined;
  const onAnswer = (value: Answer) => {
    if (q.proposal && queryClient.isMutating(stop)) return;
    // The submitted control disappears when the run publishes its decision.
    card.current?.focus({ preventScroll: true });
    answer.mutate({ questionId: q.id, answer: value, ...cardRead(q.proposal) });
  };
  if (q.proposalId && q.proposal)
    return (
      <ProposalCard question={q} ref={card}>
        {q.status === "pending" &&
          !theirs &&
          (conflict ? (
            <p role="status">{t("conflict")}</p>
          ) : (
            <>
              <ProposalDecisions proposal={q.proposal} busy={stopping || answer.isPending || answer.isSuccess} onAnswer={onAnswer} />
              {answer.error && (
                <p role="alert" className="text-[13px] text-danger">
                  {answer.error.message}
                </p>
              )}
            </>
          ))}
      </ProposalCard>
    );
  const answered = q.status === "answered";
  return (
    <>
      {/* Closed from the start (answered before it was shown), the form never mounts. */}
      <Collapsible.Root open={!answered} className="contents">
        <Collapsible.Content
          inert={answered}
          className="transition-opacity duration-210 ease-in-out data-[state=closed]:animate-collapsible-up data-[state=closed]:overflow-clip data-[state=closed]:opacity-0"
        >
          <div className="rounded-3xl bg-paper p-4 shadow-card sm:p-6">
            {conflict ? (
              <p role="status" className="text-[14px] text-muted">
                {t("conflict")}
              </p>
            ) : (
              <QuestionForm
                question={q}
                busy={answer.isPending}
                error={answer.error && !conflict ? answer.error.message : null}
                onAnswer={theirs ? undefined : onAnswer}
                inChat
              />
            )}
          </div>
        </Collapsible.Content>
      </Collapsible.Root>
      {answered && (
        <>
          <p
            className={`px-1 text-right text-[12px] text-faint first-letter:uppercase ${sawPending ? "animate-in fade-in-0 slide-in-from-bottom-1 duration-150 ease-out" : ""}`}
          >
            {answeredText}
          </p>
          <div className="mr-6">
            <ConsentPrompt question={q} />
          </div>
        </>
      )}
    </>
  );
};

/** A proposal's Approval in the chat: every item whole, and the agent's words. Never cut: the thread scrolls. */
function ProposalCard({ question, children, ref }: { question: Question; children: ReactNode; ref: Ref<HTMLElement> }) {
  const { t } = useTranslation(["chat", "questions", "messages"]);
  const page = pageOf(question.proposal!);
  // A page's card says it all in the app's words.
  const asked = page ? null : approvalWords(question.payload);
  const answeredText = useAnsweredText(question);
  const answered = question.status === "answered";
  // Keep the scope the reader was already inspecting when a live decision arrives.
  const [wasPending] = useState(!answered);
  const questions = useContext(Questions);
  const { stacks, stem } = useContext(Proposals);
  const stack = stacks.get(question.id);
  const awaiting = stack?.filter((id) => questions.get(id)?.status === "pending").length ?? 0;
  const decided = (
    <>
      {question.proposal!.outcome && <p className="text-[15px] font-semibold">{question.proposal!.outcome}</p>}
      <p className="text-[15px] first-letter:uppercase">{answeredText}</p>
      <RecordedProposalScope proposal={question.proposal!} defaultOpen={wasPending} />
    </>
  );
  return (
    <>
      {stack && stack.length > 1 && (
        <p className="mr-6 px-1 text-[13px] text-muted">
          {t("proposalStack", { count: stack.length })} · {t("awaiting", { count: awaiting })}
          {awaiting > 1 && question.waitsFor === undefined && <> · {t("replyAnswersAll")}</>}
        </p>
      )}
      <section ref={ref} tabIndex={-1} aria-label={t("proposal")} className="@container flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere] sm:px-2">
        {stem && !answered && (
          <p className="flex items-center gap-2 font-semibold">
            <StemMark />
            {t("messages:agent.assistant.name")}
          </p>
        )}
        {page?.createdId ? <PageReady id={page.createdId}>{decided}</PageReady> : answered ? decided : <ProposalSummary proposal={question.proposal!} />}
        {asked !== null && (
          <p className="whitespace-pre-wrap break-words text-base">
            <span className="text-sm text-muted">{t("questions:proposal.says")}</span> {asked}
          </p>
        )}
        {children}
      </section>
    </>
  );
}

/** A change is asked for by writing in the conversation, which approves nothing (`ChatComposer`). */
function ProposalDecisions({ proposal, busy, onAnswer }: { proposal: ProposalView; busy: boolean; onAnswer: (value: Answer) => void }) {
  const { t } = useTranslation("questions");
  // A plugin it installs: Approve waits for its scan, and malware leaves only Decline (`ProposalScanGate`).
  const decisions = (gate: ScanGate = NO_GATE) => (
    <div className="flex flex-wrap gap-2">
      {!gate.blocked && (
        <Button disabled={busy || gate.waiting} onClick={() => onAnswer({ kind: "permission", decision: "allow" })}>
          {t("approve")}
        </Button>
      )}
      <Button variant="secondary" disabled={busy} onClick={() => onAnswer({ kind: "permission", decision: "deny" })}>
        {t("proposal.decline")}
      </Button>
    </div>
  );
  return scannedInstalls(proposal) ? <ProposalScanGate proposal={proposal}>{decisions}</ProposalScanGate> : decisions();
}

/** Copy and read aloud only text messages: tool traces and questions have their own controls. */
function MessageActions() {
  const { t } = useTranslation("chat");
  return (
    <AuiIf condition={(s) => s.message.content.some((part) => part.type === "text" && part.text.length > 0)}>
      <ActionBarPrimitive.Root className="mt-1 flex flex-wrap">
        <ActionBarPrimitive.Copy
          aria-label={t("copyMessage")}
          title={t("copyMessage")}
          className="group grid size-11 place-items-center rounded-lg text-faint hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Copy size={14} aria-hidden className="group-data-[copied=true]:hidden" />
          <Check size={14} aria-hidden className="hidden group-data-[copied=true]:block" />
          <AuiIf condition={(s) => s.message.isCopied}>
            <span className="sr-only" role="status">
              {t("copied")}
            </span>
          </AuiIf>
        </ActionBarPrimitive.Copy>
        <ReadAloud />
      </ActionBarPrimitive.Root>
    </AuiIf>
  );
}

/** The library's own way to make Return a newline on a touch-only device, as `touchOnly` tests it (marked experimental there). */
const TOUCH_RETURN = { unstable_insertNewlineOnTouchEnter: true };

/** Standard composer input; the runtime owns text, quotes, files and submission. On a touch-only device Return adds a line. */
export function ChatInput(props: Omit<ComponentProps<typeof ComposerPrimitive.Input>, "submitOnEnter" | "submitMode">) {
  return <ComposerPrimitive.Input maxRows={6} submitMode="enter" {...TOUCH_RETURN} cancelOnEscape={false} addAttachmentOnPaste {...props} />;
}

export function ComposerQuote() {
  const { t } = useTranslation("chat");
  const quoted = useAuiState((s) => !!s.composer.quote);
  // Radix skips the opening on its first render: a quote already there (a draft given back) shows as it is.
  return (
    // Closed, the content stays as a hidden element: the root is no box of its own, so nothing takes a place in the composer.
    <Collapsible.Root open={quoted} className="contents">
      <Collapsible.Content className="order-first w-full overflow-clip data-[state=open]:animate-collapsible-down data-[state=open]:duration-205">
        <ComposerPrimitive.Quote aria-label={t("quotedText")} className="flex w-full items-start gap-2 rounded-lg bg-hover p-3 text-sm text-muted">
          <Quote size={16} className="mt-0.5 shrink-0" aria-hidden />
          <ComposerPrimitive.QuoteText className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words" />
          <ComposerPrimitive.QuoteDismiss
            aria-label={t("removeQuote")}
            title={t("removeQuote")}
            className="grid size-11 shrink-0 place-items-center rounded-lg hover:bg-surface focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X size={16} aria-hidden />
          </ComposerPrimitive.QuoteDismiss>
        </ComposerPrimitive.Quote>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

// Render functions at module level, so the lists' memo keeps them from one render to the next.
const messageAttachment = () => <MessageAttachment />;
/** The owner's and the agent's messages; a system message shows nothing. */
const threadMessage = ({ message }: { message: { role: string } }) =>
  message.role === "user" ? <OwnerMessage /> : message.role === "assistant" ? <AgentMessage /> : null;

/** Above each group of the person's messages, to anyone else: whose they are. */
function PersonName() {
  const { t } = useTranslation("audit");
  const person = useConversationPerson();
  const first = useAuiState((s) => s.thread.messages[s.message.index - 1]?.role !== "user");
  if (person === undefined || !first) return null;
  return <p className="mb-1 truncate pl-10 text-right text-[12px] text-muted">{person ?? t("actor.formerMember")}</p>;
}

const OwnerMessage = () => (
  <MessagePrimitive.Root role="listitem">
    <PersonName />
    <div className="mb-1 flex flex-wrap justify-end gap-1.5 empty:hidden">
      <MessagePrimitive.Attachments>{messageAttachment}</MessagePrimitive.Attachments>
    </div>
    <MessagePrimitive.Parts components={{ Text: OwnerText }} />
    <div className="flex justify-end">
      <MessageActions />
    </div>
  </MessagePrimitive.Root>
);

const noGroups = groupPartByType({});
const toolConfig = AuiConfig({
  tools: Tools({
    toolkit: {
      [WORK_TOOL]: { type: "backend", display: "standalone", render: WorkPart },
      [RECORD_TOOL]: { type: "backend", display: "standalone", render: RecordPart },
      [ARTIFACT_TOOL]: { type: "backend", display: "standalone", render: ArtifactPart },
      [JOB_TOOL]: { type: "backend", display: "standalone", render: JobPart },
      [FILE_TOOL]: { type: "backend", display: "standalone", render: FilePart },
      [SETUP_TOOL]: { type: "backend", display: "standalone", render: SetupPart },
      [EVENT_TOOL]: { type: "backend", display: "standalone", render: EventPart },
      [SWITCH_TOOL]: { type: "backend", display: "standalone", render: SwitchPart },
      [QUESTION_TOOL]: { type: "backend", display: "standalone", render: QuestionPart },
      [CONSULT_TOOL]: { type: "backend", display: "standalone", render: ConsultPart },
    },
  }),
});

const AgentMessage = () => (
  <MessagePrimitive.Root role="listitem" className="flex flex-col gap-1">
    <MessagePrimitive.GroupedParts groupBy={noGroups}>
      {({ part }) => {
        switch (part.type) {
          case "text":
            return <AgentText />;
          case "tool-call":
            return part.toolUI;
          default:
            return null;
        }
      }}
    </MessagePrimitive.GroupedParts>
    <div className="flex flex-wrap items-center gap-1">
      <MessageActions />
      <TurnEnded />
    </div>
  </MessagePrimitive.Root>
);

/** Beside Copy, under the message a turn ended on: when it ended (its time today, its date before), the full date and time on hover. */
function TurnEnded() {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const stem = useContext(StemTurn);
  const ended = useAuiState((s) => s.message.metadata.custom?.endedAt as number | undefined);
  // The day the page read it on: a turn that ended yesterday says its date.
  const [day] = useState(() => new Date().toDateString());
  if (ended === undefined) return null;
  const today = new Date(ended).toDateString() === day;
  return (
    <>
      {stem === "done" && (
        <AuiIf condition={(s) => s.message.isLast && s.message.content.some((part) => part.type === "text" && part.text.length > 0)}>
          <StemMark state="done" />
        </AuiIf>
      )}
      <time dateTime={new Date(ended).toISOString()} title={format.dateTimeSeconds(ended)} className="mt-1 text-[12px] text-faint">
        {today
          ? t("workEnded", { time: format.time(ended) })
          : t("workEndedOn", { date: format.dateTime(ended, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) })}
      </time>
    </>
  );
}

type Props = {
  runtime?: AssistantRuntime;
  run: RunSnapshot | null;
  chatStepId: string | undefined;
  canSend: boolean;
  canDraft?: boolean;
  /** Whose conversation it is, when not the reader's (`ConversationPerson`). */
  person?: string | null;
  onSend: (message: AppendMessage) => Promise<void>;
  /** Holds a file attached in the composer (`files.hold`): absent, the composer takes no file. */
  onAttach?: (file: File) => Promise<{ id: string; image: boolean }>;
  /** What follows the messages inside the scrolling area: the failure, the steps after the chat. */
  children?: ReactNode;
  composer?: ReactNode;
  stem?: boolean;
  stoppedTurn?: string;
  /** Last in an empty conversation: who will read it. */
  whoWillRead?: ReactNode;
  /** The invitation an empty conversation shows in place of the plain hello. */
  welcome?: string;
  /** The agent was updated since the reader's last message here. */
  agentUpdated?: boolean;
  centeredWelcome?: boolean;
  /** The person's first sight of Stem, just started: its mark arrives. */
  firstMeeting?: boolean;
};

/** Calls `onSend` as the thread's composer sends: inside the runtime's provider, where its events are. */
function OnSend({ onSend }: { onSend: () => void }) {
  useAuiEvent("composer.send", onSend);
  return null;
}

function Greeting({ welcome, firstMeeting }: { welcome: string; firstMeeting?: boolean }) {
  const drafting = useAuiState((s) => !!s.composer.text || !!s.composer.quote || s.composer.attachments.length > 0);
  return (
    <StemGreeting state={drafting ? "listening" : "idle"} unfurl={firstMeeting}>
      {welcome}
    </StemGreeting>
  );
}

/** Keep the starters' exact space as they wrap, so editing the first draft never recenters Stem. */
function Starters({ disabled }: { disabled: boolean }) {
  const drafting = useAuiState((s) => !!s.composer.text || !!s.composer.quote);
  const hidden = disabled || drafting;
  return (
    <div inert={hidden} aria-hidden={hidden} className="flex flex-wrap justify-center gap-2 px-4 inert:invisible short-chat:px-0">
      <ThreadPrimitive.Suggestions>
        {() => (
          <SuggestionPrimitive.Trigger send={false} className={STARTER}>
            <SuggestionPrimitive.Title />
          </SuggestionPrimitive.Trigger>
        )}
      </ThreadPrimitive.Suggestions>
      <ReadyMadeStarters />
    </div>
  );
}

const STARTER =
  "min-h-11 rounded-2xl bg-paper px-4 py-2 text-sm font-medium text-fg shadow-card hover:bg-soft focus-visible:outline-2 focus-visible:outline-accent short-chat:px-2";

/** The ready-made setups, where there is room (`ready-room`): each fills the message box, never sends. Elsewhere the composer's button lists them. */
function ReadyMadeStarters() {
  const { t } = useTranslation("chat");
  const aui = useAui();
  return (
    <div className="hidden basis-full flex-wrap justify-center gap-2 ready-room:flex">
      <p className="basis-full pt-2 text-[13px] text-muted">{t("readyMadeHeading")}</p>
      {readyMade(t).map((setup) => (
        <button key={setup.id} type="button" className={STARTER} onClick={() => aui.composer.setText(setup.prompt)}>
          {setup.title}
        </button>
      ))}
    </div>
  );
}

/** What a press can be the click of. */
const CONTROL =
  "button, a[href], summary, label, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option]";

/** Only settle a reply whose turn we saw running. An old end time in a loaded chat stays still. */
/**
 * Inside the viewport: while a message asks (`HoldFollow`) or a press lasts, the thread doesn't follow the bottom (`onHeld`),
 * and after, it takes it up again if it followed it before and the person didn't scroll meanwhile: turning it off stops the
 * library's. A press also keeps what it pressed under the pointer: whatever moves it meanwhile (steps folding, a line landing
 * above or below, a card growing), the thread scrolls it back, so the release lands on it and the click is its own. A release
 * that still lands elsewhere goes to an element around both, never to another control. One that lands on the control pressed
 * is its click even when the browser drops it: it does when the control, or what holds it, is taken out and put back meanwhile.
 */
function FollowHolder({ onHeld, children }: { onHeld: (held: boolean) => void; children: ReactNode }) {
  const viewport = useThreadViewportStore();
  const from = useRef<number | null>(null);
  const holds = useRef(0);
  const hold = useCallback(
    (held: boolean) => {
      const state = viewport.getState();
      const element = state.element.viewport;
      if (held) {
        if (holds.current++ === 0) from.current = state.isAtBottom && element ? element.scrollTop : null;
      } else if (--holds.current === 0 && from.current !== null && element?.scrollTop === from.current) state.scrollToBottom({ behavior: "instant" });
      onHeld(holds.current > 0);
    },
    [viewport, onHeld],
  );
  useEffect(() => {
    const element = viewport.getState().element.viewport;
    if (!element) return;
    let press: { target: Element; control: HTMLElement | null; clicked: boolean; top: number; x: number; y: number } | null = null;
    let cap = 0;
    // Measured where it is now, so what the browser's own scroll anchoring already made up for isn't made up twice.
    const keep = () => {
      if (!press) return;
      if (!press.target.isConnected) return release();
      const moved = press.target.getBoundingClientRect().top - press.top;
      if (Math.abs(moved) < 0.5) return;
      element.scrollTop += moved;
      if (from.current !== null) from.current = element.scrollTop;
    };
    // Read in a microtask after the change, before the release's hit test; sizes that animate, before each frame paints.
    const changes = new MutationObserver(keep);
    const sizes = new ResizeObserver(keep);
    function release() {
      if (!press) return;
      press = null;
      window.clearTimeout(cap);
      changes.disconnect();
      sizes.disconnect();
      hold(false);
    }
    const down = (event: PointerEvent) => {
      if (press || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      const control = event.target.closest<HTMLElement>(CONTROL);
      press = { target: event.target, control, clicked: false, top: event.target.getBoundingClientRect().top, x: event.clientX, y: event.clientY };
      hold(true);
      changes.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
      for (const child of element.children) sizes.observe(child);
      // A press held long, or a pointer that never says it left, can't keep the conversation still for good.
      cap = window.setTimeout(release, 1000);
    };
    // After the click the release makes: the bottom followed again then moves nothing under it. A mouse's click comes right
    // after its release, so one that didn't come was dropped; a touch's comes from its tap, later, and isn't waited for.
    const up = (event: PointerEvent) => {
      const owed = press?.control && event.pointerType === "mouse" && event.target instanceof Node && press.control.contains(event.target) ? press : null;
      window.setTimeout(() => {
        if (owed && press === owed && !owed.clicked && owed.control!.isConnected) owed.control!.click();
        release();
      }, 0);
    };
    const clicked = (event: MouseEvent) => {
      if (press?.control && event.target instanceof Node && press.control.contains(event.target)) press.clicked = true;
    };
    // A drag or a text selection: the person moves on, and so does the thread.
    const move = (event: PointerEvent) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) release();
    };
    const hidden = () => document.visibilityState === "hidden" && release();
    element.addEventListener("pointerdown", down, true);
    element.addEventListener("scroll", keep);
    // The person scrolls on purpose: the thread is theirs to move.
    element.addEventListener("wheel", release, { passive: true });
    window.addEventListener("pointerup", up, true);
    window.addEventListener("click", clicked, true);
    // A touch that starts a scroll cancels its pointer: the scroll is the person's.
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      element.removeEventListener("pointerdown", down, true);
      element.removeEventListener("scroll", keep);
      element.removeEventListener("wheel", release);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("click", clicked, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", hidden);
      release();
    };
  }, [viewport, hold]);
  return <HoldFollow.Provider value={hold}>{children}</HoldFollow.Provider>;
}

function useStemTurn(step: RunSnapshot["steps"][number] | undefined, stoppedTurn?: string) {
  const [seen, setSeen] = useState<string | null>(null);
  if (!step || step.paused || step.status !== "running" || (stoppedTurn && step.turnId === stoppedTurn)) {
    if (seen) setSeen(null);
    return null;
  }
  if (step.turnStatus === "running") {
    if (seen !== step.turnId) setSeen(step.turnId);
    return "running";
  }
  return step.turnStatus === "idle" && seen && seen === step.turnId ? "done" : null;
}

/** The conversation of a run's chat step, on assistant-ui's thread: the owner's and the agent's words, the tools it used, its questions. */
export function ChatThread(props: Props) {
  return props.runtime ? <ChatThreadView {...props} runtime={props.runtime} /> : <LocalChatThread {...props} />;
}

function LocalChatThread(props: Props) {
  const { run, chatStepId, canSend, onSend, onAttach, stem } = props;
  const { t } = useTranslation("chat");
  const attachments = useMemo(() => (onAttach ? heldAttachments(onAttach) : undefined), [onAttach]);
  const runtime = useRunThread({
    run,
    chatStepId,
    canSend,
    onSend,
    suggestions: stem
      ? [
          { title: t("starterAgent"), prompt: t("starterAgentPrompt") },
          { title: t("starterReview"), prompt: t("starterReviewPrompt") },
        ]
      : [],
    ...(attachments ? { attachments } : {}),
  });
  return <ChatThreadView {...props} runtime={runtime} />;
}

function ChatThreadView({
  runtime,
  run,
  chatStepId,
  canSend,
  canDraft = canSend,
  person,
  children,
  composer,
  welcome,
  agentUpdated = false,
  centeredWelcome,
  firstMeeting,
  stem,
  stoppedTurn,
  whoWillRead,
}: Props & { runtime: AssistantRuntime }) {
  const { t } = useTranslation("chat");
  const format = useFormat();
  // Emptied by retention: what it said is gone, and the thread says so where it was.
  const removed = run?.run.contentRemovedAt;
  // Nothing said yet, and nothing went wrong: the invitation to start.
  const runId = run?.run.id;
  // The running turn: its own id, which a message steering it keeps; else the owner's last message.
  const step = run?.steps.find((s) => s.id === chatStepId);
  const turn = step?.turnId ?? run?.messages.findLast((m) => m.stepRunId === chatStepId && m.role === "user")?.id;
  const browserTarget = useMemo(
    () => (runId ? { runId, ...(chatStepId ? { stepRunId: chatStepId } : {}), ...(turn ? { turn } : {}) } : null),
    [runId, chatStepId, turn],
  );
  const messages = threadMessages(run, chatStepId);
  const empty = !!removed || (messages.length === 0 && step?.status !== "failed");
  const stemTurn = useStemTurn(stem && run?.run.status === "running" ? step : undefined, stoppedTurn);
  // A trial's Approvals say that what is approved happens for real.
  const trial = !!run && isTrial(run.run.trigger);
  const questions = new Map((run?.questions ?? []).map((q) => [q.id, { ...q, trial }]));
  const stacks = proposalStacks(messages, (id) => !!questions.get(id)?.proposalId);
  const root = useRef<HTMLDivElement>(null);
  // While a turn's steps wait for the pointer to leave its message (`WorkPart`) or a press lasts, the thread doesn't follow the bottom.
  const [followHeld, setFollowHeld] = useState(false);
  // Stem's first send: once the message shows, its greeting fades where it was as the message fades in (the
  // composer already waits at the bottom), and leaves when the message's fade, the longer, ends. Only after a send here, so a conversation that loads shows at once. The app's reduced motion ends the fade at once (tokens.css).
  const [greetingLeaves, setGreetingLeaves] = useState(false);
  const leaving = greetingLeaves && !empty;
  // An artifact's prompt goes after the draft, as the owner's words given back do (`ChatSessionHost`).
  const draft = useCallback(
    (text: string, focus = false) => {
      const composer = runtime.thread.composer;
      const current = composer.getState().text;
      composer.setText(current.trim() ? `${current}\n\n${text}` : text);
      if (focus) root.current?.querySelector<HTMLTextAreaElement>('textarea[name="input"]')?.focus();
    },
    [runtime],
  );
  return (
    <AssistantRuntimeProvider runtime={runtime} config={toolConfig}>
      <ConversationPerson.Provider value={person}>
        <DraftPrompt.Provider value={canDraft && composer ? draft : undefined}>
          <Questions.Provider value={questions}>
            <Proposals.Provider value={{ stacks, stem: !!stem }}>
              {/* A long draft can exceed the remaining height in landscape. Let the whole thread scroll to Send. */}
              <ThreadPrimitive.Root ref={root} className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
                <ThreadPrimitive.Viewport
                  autoScroll={(!empty || !welcome) && !followHeld}
                  className={
                    centeredWelcome
                      ? `relative flex min-h-24 flex-1 flex-col overflow-y-auto pt-3 pb-4 focus-visible:-outline-offset-2 ${empty ? "justify-center-safe" : ""} ${welcome && (empty || leaving) ? "[container:chat/size]" : ""}`
                      : "min-h-0 flex-1 overflow-y-auto px-4 py-6"
                  }
                  // Nothing in an empty conversation takes the focus, and it can be taller than a small widget.
                  tabIndex={empty ? 0 : undefined}
                  aria-live="polite"
                >
                  {(empty || leaving) && (
                    <div
                      aria-hidden={leaving || undefined}
                      inert={leaving}
                      className={`flex min-h-36 shrink-0 flex-col items-center justify-center gap-5 px-4 text-center text-muted short-chat:gap-3 ${leaving ? "pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 animate-out fade-out-0 fill-mode-forwards duration-110 ease-out" : ""}`}
                    >
                      {!centeredWelcome && <MessageSquare size={28} className="text-accent" aria-hidden />}
                      {removed ? (
                        <p role="status" className="max-w-md text-sm">
                          {t("contentRemoved", { when: format.date(removed) })}
                        </p>
                      ) : welcome ? (
                        <Greeting firstMeeting={firstMeeting} welcome={welcome} />
                      ) : (
                        <>
                          <p className="text-[16px] font-medium text-fg">{t("sayHello")}</p>
                          <p className="max-w-64 text-[13px]">{t("sayHelloText")}</p>
                        </>
                      )}
                      {stem && !removed && <Starters disabled={!canSend || leaving} />}
                      {!removed && whoWillRead}
                    </div>
                  )}
                  <div
                    role="list"
                    className={`mx-auto flex w-full max-w-[50rem] shrink-0 flex-col gap-4 ${centeredWelcome ? "px-5 sm:px-6" : ""} ${leaving ? "*:first:animate-in *:first:fade-in-0 *:first:duration-120 *:first:ease-out" : ""}`}
                    onAnimationEnd={(event) => event.target === event.currentTarget.firstElementChild && setGreetingLeaves(false)}
                  >
                    <StemTurn.Provider value={stemTurn}>
                      <BrowserRun.Provider value={browserTarget}>
                        <FollowHolder onHeld={setFollowHeld}>
                          <ThreadPrimitive.Messages>{threadMessage}</ThreadPrimitive.Messages>
                        </FollowHolder>
                      </BrowserRun.Provider>
                    </StemTurn.Provider>
                  </div>
                  <div className={`mx-auto w-full max-w-[50rem] ${centeredWelcome ? "px-5 sm:px-6" : ""}`}>
                    {run && !removed && !empty && person === undefined && (
                      <ChatMoved runId={run.run.id} messages={run.messages.length} status={step?.status} picked={pickedIn(step)} />
                    )}
                    {!empty && agentUpdated && <ChatLine>{t("agentUpdated")}</ChatLine>}
                    {run && !removed && (
                      <ChatPlanLimit
                        runId={run.run.id}
                        plan={step?.paused === "planLimit" ? step.plan : undefined}
                        canContinue={run.run.source === "agent"}
                        onContinued={() => root.current?.querySelector<HTMLTextAreaElement>('textarea[name="input"]')?.focus()}
                      />
                    )}
                    {run && !removed && <ChatPaused runId={run.run.id} step={step} />}
                    {run && !removed && <ChatWait runId={run.run.id} step={step} />}
                    {run && !removed && (
                      <ChatSpending runId={run.run.id} chatStepId={chatStepId} paused={!!step?.paused} messages={run.messages.length} turn={step?.turnStatus} />
                    )}
                    {children}
                  </div>
                </ThreadPrimitive.Viewport>
                {!empty && (
                  // Over the thread's bottom, so showing or hiding it doesn't shrink the thread under a pointer, and not shown
                  // while the thread holds still, so it doesn't land under one either. Shown only away from the bottom, it
                  // hides nothing once the person scrolls there.
                  <ThreadPrimitive.ScrollToBottom
                    aria-label={t("jump")}
                    title={t("jump")}
                    className={`relative z-10 mx-auto -mt-11 grid size-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card disabled:hidden ${followHeld ? "invisible" : ""}`}
                  >
                    <ArrowDown size={18} aria-hidden />
                  </ThreadPrimitive.ScrollToBottom>
                )}
                {composer}
                {stem && welcome && <OnSend onSend={() => setGreetingLeaves(empty)} />}
                {canDraft && composer && (
                  <SelectionToolbarPrimitive.Root className="z-50 rounded-xl bg-surface p-1 shadow-pop">
                    <SelectionToolbarPrimitive.Quote className="flex min-h-11 items-center gap-2 rounded px-3 py-2 text-sm text-fg hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
                      <Quote size={16} aria-hidden />
                      {t("quoteReply")}
                    </SelectionToolbarPrimitive.Quote>
                  </SelectionToolbarPrimitive.Root>
                )}
              </ThreadPrimitive.Root>
            </Proposals.Provider>
          </Questions.Provider>
        </DraftPrompt.Provider>
      </ConversationPerson.Provider>
    </AssistantRuntimeProvider>
  );
}

/** A step's conversation on the run page, read-only: the chat's messages without its composer. Its questions show in their own section. */
export function ChatTranscript({ messages }: { messages: RunSnapshot["messages"] }) {
  const runtime = useTranscript(messages);
  return (
    <AssistantRuntimeProvider runtime={runtime} config={toolConfig}>
      <ThreadPrimitive.Root>
        <div role="list" className="flex flex-col gap-4">
          <ThreadPrimitive.Messages>{threadMessage}</ThreadPrimitive.Messages>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
