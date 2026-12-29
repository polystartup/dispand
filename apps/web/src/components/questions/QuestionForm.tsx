import type { Message } from "@dispand/domain/messages/index.ts";
import type { Answer, QuestionPayload } from "@dispand/runner-protocol";
import type { LimitAsked } from "@dispand/domain/agents/limits";
import { visibleDeep } from "@dispand/domain/visible-text";
import { useEffect, useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useFormat } from "../../lib/format.ts";
import { useLimitWords } from "../../lib/limits.ts";
import { useText } from "../../lib/message.ts";
import { pageOf } from "./PageProposal.tsx";
import type { ProposalView } from "./ProposalItems.tsx";
import { ProposalSummary } from "./ProposalSummary.tsx";
import { callShown } from "./call-covered.ts";
import { MergeCard, type MergeView } from "./MergeCard.tsx";
import { PublishCard, type PublishView } from "./PublishCard.tsx";
import { NO_GATE, ProposalScanGate, type ScanGate, scannedInstalls } from "./ProposalScan.tsx";

/** For a call of one of an agent's tools: the tool and the action it is for, in full (the name it is asked under is cut short). `note`: what else allowing it means. */
export type About = { tool: string; action: string; description: string; /** Which of the action's limits made it ask. */ limit?: LimitAsked; note?: Message };

export type QuestionFormProps = {
  /**
   * `proposalId`: the Approval is for a proposal; `proposal`: that proposal as its owner reads it (the Inbox loads it).
   * `rootId`: a checkpoint's Approval.
   */
  question: {
    payload: QuestionPayload;
    orphaned?: boolean;
    remember?: { scopes: ("run" | "always")[]; label: string; decisions?: ("allow" | "deny")[] };
    about?: About | null;
    proposalId?: string | null;
    proposal?: ProposalView | null;
    /** A publish_branch Approval's: the staged push it lands, as the server read it. */
    publish?: PublishView | null;
    /** A queue_merge Approval's: the pull request as GitHub showed it, checked as the call would be. */
    merge?: MergeView | null;
    rootId?: string | null;
    /** Its Job is a trial of a trigger (`jobs.try`): what is approved happens for real all the same. */
    trial?: boolean;
  };
  /** Absent: the question is someone else's to answer, so it shows what is asked and no control. */
  onAnswer: ((answer: Answer) => void) | undefined;
  /** An answer is being sent: the form can't be submitted again. */
  busy?: boolean;
  error?: string | null;
  /** In a conversation: what to do instead of an approval is written there, not on the card. */
  inChat?: boolean;
  /** Told whether the person started an answer on an Approval: a message typed, or Remember changed. */
  onStarted?: (started: boolean) => void;
};

/** Renders what an agent asks and hands back the owner's answer. Presentational: sending is the caller's. */
export function QuestionForm({ question, onAnswer, busy, error, inChat, onStarted }: QuestionFormProps) {
  const { t } = useTranslation("questions");
  // Shown with every hidden character written out; answered with what was asked, as it is.
  const shown = visibleDeep(question);
  const { payload } = shown;
  const hidden = JSON.stringify(shown) !== JSON.stringify(question);
  return (
    <div className="flex flex-col gap-4">
      {question.orphaned && <p className="rounded-lg bg-hover px-3 py-2 text-[13px] text-muted">{t("orphaned")}</p>}
      {hidden && (
        <p role="note" className="rounded-lg bg-hover px-3 py-2 text-[13px] text-danger">
          {t("hiddenText")}
        </p>
      )}
      {question.payload.kind === "choice" && <Choice payload={question.payload} onAnswer={onAnswer} busy={busy} />}
      {payload.kind === "permission" && question.rootId && <Checkpoint payload={payload} onAnswer={onAnswer} busy={busy} />}
      {payload.kind === "permission" && turnLimitInput(payload) && <TurnLimit limit={turnLimitInput(payload)!} onAnswer={onAnswer} busy={busy} />}
      {payload.kind === "permission" && !question.rootId && !turnLimitInput(payload) && (
        <Permission
          payload={payload}
          offer={shown.remember}
          about={shown.about ?? null}
          proposalId={question.proposalId ?? null}
          proposal={question.proposal ?? null}
          publish={shown.publish ?? null}
          merge={shown.merge ?? null}
          onAnswer={onAnswer}
          busy={busy}
          inChat={inChat}
          trial={!!question.trial}
          onStarted={onStarted}
        />
      )}
      {payload.kind === "confirm-outputs" && <Confirm payload={payload} onAnswer={onAnswer} busy={busy} />}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** What a checkpoint's Approval says (`engine/roots.ts`): the root cause, its Jobs, the agents involved and since when. */
export type CheckpointInput = { rootKind: string | null; jobs: number; agents: string[]; since: string };

export function checkpointInput(payload: QuestionPayload): CheckpointInput {
  const input = (payload.kind === "permission" ? payload.input : null) as Partial<CheckpointInput> | null;
  return {
    rootKind: typeof input?.rootKind === "string" ? input.rootKind : null,
    jobs: typeof input?.jobs === "number" ? input.jobs : 0,
    agents: Array.isArray(input?.agents) ? input.agents.filter((a): a is string => typeof a === "string") : [],
    since: typeof input?.since === "string" ? input.since : "",
  };
}

/** The root kinds the server names (`RootKind`): each has its own sentence; any other kind reads as the generic one. */
const ROOT_KINDS = ["user", "chat", "schedule", "event", "poll"];
export const checkpointKind = (c: CheckpointInput) => (c.rootKind && ROOT_KINDS.includes(c.rootKind) ? c.rootKind : "other");

/** A checkpoint: the work from one root cause made this many Jobs; go on, go on for good, or stop it. */
function Checkpoint({ payload, onAnswer, busy }: Part<Extract<QuestionPayload, { kind: "permission" }>>) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const c = checkpointInput(payload);
  const kind = checkpointKind(c);
  const send = (decision: "allow" | "allow-always" | "deny") => onAnswer?.({ kind: "permission", decision });
  const date = c.since ? new Date(c.since) : null;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[15px]">
        <Trans
          t={t}
          i18nKey={`checkpoint.${date && !Number.isNaN(date.getTime()) ? "textSince" : "text"}.${kind}` as "checkpoint.text.other"}
          count={c.jobs}
          values={{ since: date ? format.dateTime(date) : "" }}
          components={[<span className="font-medium" />]}
        />
      </p>
      {c.agents.length > 0 && <p className="text-[13px] text-muted">{t("checkpoint.agents", { agents: format.list(c.agents) })}</p>}
      {onAnswer && (
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => send("allow")}>
            {t("checkpoint.goOn")}
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => send("allow-always")}>
            {t("checkpoint.dontAsk")}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => send("deny")}>
            {t("checkpoint.stop")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** What the Approval a cloud Job asks at its bound of model calls in one turn says (`cloud/runner.ts`); null for any other question. */
export type TurnLimitInput = { calls: number; spentMicros: number; chat: boolean };

export function turnLimitInput(payload: QuestionPayload): TurnLimitInput | null {
  if (payload.kind !== "permission" || payload.toolName !== "turn_limit") return null;
  const input = payload.input as Partial<TurnLimitInput> | null;
  return {
    calls: typeof input?.calls === "number" ? input.calls : 0,
    spentMicros: typeof input?.spentMicros === "number" ? input.spentMicros : 0,
    chat: input?.chat === true,
  };
}

/** The agent made this many model calls since the last message: go on (the count starts again), or stop. */
function TurnLimit({ limit, onAnswer, busy }: { limit: TurnLimitInput; onAnswer: ((answer: Answer) => void) | undefined; busy?: boolean }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const send = (decision: "allow" | "deny") => onAnswer?.({ kind: "permission", decision });
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[15px]">
        <Trans
          t={t}
          i18nKey={limit.spentMicros > 0 ? "turnLimit.textSpent" : "turnLimit.text"}
          count={limit.calls}
          values={{ amount: format.money.spend(limit.spentMicros) }}
          components={[<span className="font-medium" />]}
        />
      </p>
      {onAnswer && (
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => send("allow")}>
            {t("turnLimit.goOn")}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => send("deny")}>
            {t(limit.chat ? "turnLimit.stopTurn" : "turnLimit.stopJob")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** The words of an approval an agent asked for with `request_approval`; null for any other question. */
export function approvalWords(payload: QuestionPayload): string | null {
  if (payload.kind !== "permission" || payload.toolName !== "request_approval") return null;
  const message = (payload.input as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : null;
}

type Part<P extends QuestionPayload> = { payload: P; onAnswer: ((answer: Answer) => void) | undefined; busy?: boolean };

const inputType = (multi: boolean) => (multi ? "checkbox" : "radio");

type Pick = { labels: string[]; other: boolean; text: string };

function Choice({ payload, onAnswer, busy }: Part<Extract<QuestionPayload, { kind: "choice" }>>) {
  const { t } = useTranslation("questions");
  const id = useId();
  const [picks, setPicks] = useState<Pick[]>(() => payload.questions.map(() => ({ labels: [], other: false, text: "" })));
  const update = (i: number, patch: Partial<Pick>) => setPicks((all) => all.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const given = (i: number) => {
    const p = picks[i]!;
    return [...p.labels, ...(p.other && p.text.trim() ? [p.text.trim()] : [])];
  };
  const ready = payload.questions.every((_, i) => given(i).length > 0);
  // What is shown of each question and option; what is answered stays the asked text.
  const seen = visibleDeep(payload).questions;

  if (!onAnswer)
    return seen.map((q, i) => (
      <div key={i} className="flex flex-col gap-2">
        <p className="text-[15px] font-medium">{q.question}</p>
        <ul className="list-disc space-y-1 pl-5 text-[14px]">
          {q.options.map((o, j) => (
            <li key={j}>
              {o.label}
              {o.description && <span className="block text-[13px] text-muted">{o.description}</span>}
            </li>
          ))}
        </ul>
      </div>
    ));
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        onAnswer({
          kind: "choice",
          answers: Object.fromEntries(payload.questions.map((q, i) => [q.question, q.multiSelect ? given(i) : given(i)[0]!])),
        });
      }}
    >
      {payload.questions.map((q, i) => {
        const p = picks[i]!;
        const name = `${id}-${i}`;
        const type = inputType(q.multiSelect);
        const toggle = (label: string) =>
          update(
            i,
            q.multiSelect
              ? { labels: p.labels.includes(label) ? p.labels.filter((l) => l !== label) : [...p.labels, label] }
              : { labels: [label], other: false },
          );
        return (
          <fieldset key={i} className="flex flex-col gap-2">
            <legend className="mb-1 text-[15px] font-medium">{seen[i]!.question}</legend>
            {q.options.map((o, j) => (
              <label key={j} className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-3 transition hover:bg-hover">
                <input
                  type={type}
                  name={name}
                  checked={p.labels.includes(o.label)}
                  onChange={() => toggle(o.label)}
                  className="mt-0.5 size-4 accent-[var(--color-accent)]"
                />
                <span>
                  <span className="block text-[14px]">{seen[i]!.options[j]!.label}</span>
                  {o.description && <span className="block text-[13px] text-muted">{seen[i]!.options[j]!.description}</span>}
                </span>
              </label>
            ))}
            <div className="flex items-center gap-1 rounded-lg pr-2">
              {/* The choice is a 44px label of its own: a touch in the text field is a touch in the field. */}
              <label className="grid size-11 shrink-0 cursor-pointer place-items-center">
                <input
                  type={type}
                  name={name}
                  aria-label={t("other")}
                  checked={p.other}
                  onChange={() => update(i, q.multiSelect ? { other: !p.other } : { other: true, labels: [] })}
                  className="size-4 accent-[var(--color-accent)]"
                />
              </label>
              <Input
                aria-label={t("otherFor", { question: seen[i]!.question })}
                placeholder={t("otherPlaceholder")}
                value={p.text}
                onChange={(e) => update(i, { text: e.target.value, other: true, ...(q.multiSelect ? {} : { labels: [] }) })}
              />
            </div>
          </fieldset>
        );
      })}
      <div>
        <Button type="submit" disabled={!ready || busy}>
          {t("sendAnswer")}
        </Button>
      </div>
    </form>
  );
}

/** The tool's input in a readable form: a string as is, anything else as indented JSON. */
function readable(input: unknown): string {
  if (typeof input === "string") return input;
  return JSON.stringify(input, null, 2) ?? "";
}

/**
 * The tool's action an approval is about, and whose account it uses when it is the person's own.
 * `summarized`: the card has the server's own summary, so the action's description, written for the agent, is left out.
 */
function AboutAction({ about, summarized }: { about: About; summarized: boolean }) {
  const { t } = useTranslation("questions");
  const text = useText();
  const limitWords = useLimitWords();
  return (
    <div className="text-[15px]">
      {/* A call with the person's private account says so on the card, before anything else. */}
      {about.note && <p className="mb-1 text-[13px] font-medium text-muted">{t("withYourAccount", { tool: about.tool, action: about.action })}</p>}
      <p>
        <Trans
          t={t}
          i18nKey="wantsToUseAction"
          values={{ tool: about.tool, action: about.action }}
          components={[<span className="font-medium" />, <code className="rounded bg-hover px-1.5 py-0.5 font-mono text-[13px]" />]}
        />
      </p>
      {about.description && !summarized && <p className="mt-1 text-[13px] text-muted">{about.description}</p>}
      {about.limit && <p className="mt-1 text-[13px]">{limitWords.asked(about.limit)}</p>}
      {about.note && <p className="mt-2 text-[13px]">{text(about.note)}</p>}
    </div>
  );
}

function Permission({
  payload,
  offer,
  about,
  proposalId,
  proposal,
  publish,
  merge,
  onAnswer,
  busy,
  inChat,
  trial,
  onStarted,
}: Part<Extract<QuestionPayload, { kind: "permission" }>> & {
  about: About | null;
  proposalId: string | null;
  proposal: ProposalView | null;
  publish: PublishView | null;
  merge: MergeView | null;
  inChat?: boolean;
  trial?: boolean;
  onStarted?: (started: boolean) => void;
  offer?: { scopes: ("run" | "always")[]; label: string; decisions?: ("allow" | "deny")[] };
}) {
  const { t } = useTranslation("questions");
  const [scope, setScope] = useState<"run" | "always" | "">("");
  const radio = useId();
  const trialNote = useId();
  const [message, setMessage] = useState("");
  const started = message.trim() !== "" || (scope !== "" && offer?.scopes.includes(scope) === true);
  useEffect(() => onStarted?.(started), [onStarted, started]);
  const send = (decision: "allow" | "allow-always" | "deny") =>
    onAnswer?.({
      kind: "permission",
      decision,
      ...(message.trim() ? { message: message.trim() } : {}),
      ...(scope && offer?.scopes.includes(scope) && (!offer.decisions || offer.decisions.includes(decision as "allow" | "deny")) ? { remember: scope } : {}),
    });
  const input = readable(payload.input);
  // A card with the server's own summary: the call folds away once the summary shows each of its values.
  const summarized = publish !== null || merge !== null;
  const folded = summarized && callShown(payload.input, publish, merge);
  // An approval the agent asked for in its own words (`request_approval`): the words, not a tool call.
  const asked = approvalWords(payload);
  // An approval with no words of its own (a manager's step) is told by its proposal's card: never as a tool's name.
  const approval = payload.toolName === "request_approval";
  // For a proposal, a yes approves its listed writes: never answered where they aren't shown, to anyone but whom it was sent to.
  if (proposalId && !proposal) {
    return (
      <div className="flex flex-col gap-2 text-[15px]">
        {asked !== null && <p className="whitespace-pre-wrap break-words">{asked}</p>}
        <p className="rounded-lg bg-hover px-3 py-2 text-[13px] text-muted">{t("proposal.notForYou")}</p>
      </div>
    );
  }
  // A page's card says it all in the app's words.
  const page = proposal && pageOf(proposal);
  // The agent named a proposal, but none is attached to this request (not its own, already asked, or no such one).
  const unattached = asked !== null && !proposalId && (payload.input as { proposal?: unknown } | null)?.proposal !== undefined;
  // A plugin it installs: Approve waits for its scan, and malware leaves only Decline (`ProposalScanGate`).
  // A push no longer staged: publishing it is refused, so only Deny is offered.
  const gone = publish !== null && "gone" in publish;
  const actions = (gate: ScanGate = NO_GATE) => (
    <div className="flex flex-wrap gap-2">
      {!gate.blocked && !gone && (
        <Button disabled={busy || gate.waiting} aria-describedby={trial ? trialNote : undefined} onClick={() => send("allow")}>
          {trial ? t("trial.doIt") : approval ? t("approve") : t("allow")}
        </Button>
      )}
      {payload.canAlwaysAllow && !offer && !gate.blocked && !gone && (
        <Button variant="outline" disabled={busy || gate.waiting} onClick={() => send("allow-always")}>
          {t("alwaysAllow")}
        </Button>
      )}
      <Button variant="secondary" disabled={busy} aria-describedby={trial ? trialNote : undefined} onClick={() => send("deny")}>
        {trial ? t("trial.skip") : t("deny")}
      </Button>
    </div>
  );
  return (
    <div className="@container flex flex-col gap-3 [overflow-wrap:anywhere]">
      {proposal && <ProposalSummary proposal={proposal} />}
      {unattached && (
        <p role="alert" className="rounded-lg bg-hover px-3 py-2 text-[13px] text-danger">
          {t("proposal.unattached")}
        </p>
      )}
      {page ? null : asked !== null ? (
        <p className="whitespace-pre-wrap break-words text-base">
          {proposal && <span className="text-sm text-muted">{t("proposal.says")} </span>}
          {asked}
        </p>
      ) : approval ? null : payload.toolName === "plugin_update" ? (
        <p className="text-[15px]">{t("pluginUpdateAsks")}</p>
      ) : (
        <>
          {about ? (
            <AboutAction about={about} summarized={summarized} />
          ) : (
            <p className="text-[15px]">
              <Trans
                t={t}
                i18nKey="wantsToUse"
                values={{ tool: payload.toolName }}
                components={[<code className="rounded bg-hover px-1.5 py-0.5 font-mono text-[13px]" />]}
              />
            </p>
          )}
          {publish && <PublishCard card={publish} />}
          {merge && <MergeCard card={merge} />}
          {input && (folded ? <ExactCall label={t("showCall")}>{input}</ExactCall> : <ToolInput label={t("toolInput")}>{input}</ToolInput>)}
        </>
      )}
      {onAnswer && offer && asked === null && !proposalId && (
        <fieldset className="space-y-2 text-[13px]" disabled={busy}>
          <legend className="mb-2 font-medium">
            {offer.decisions?.length === 1 && offer.decisions[0] === "allow" ? t("rememberAllow") : t("rememberDecision")}
          </legend>
          {offer.decisions?.length === 1 && offer.decisions[0] === "allow" && <p className="text-muted">{t("denyOnlyCall")}</p>}
          <p className="break-words text-muted">{offer.label}</p>
          {publish && !gone && <p className="text-danger">{t("publish.remembered")}</p>}
          {[["", t("justThisCall")], ...offer.scopes.map((s) => [s, s === "run" ? t("rememberRun") : t("rememberAlways")])].map(([value, label]) => (
            <label key={value} className="flex items-start gap-2">
              <input
                type="radio"
                name={radio}
                value={value}
                checked={scope === value}
                onChange={() => setScope(value as "" | "run" | "always")}
                aria-describedby={value === "always" ? `${radio}-who` : undefined}
                className="mt-0.5 accent-[var(--color-accent)]"
              />
              <span>{label}</span>
            </label>
          ))}
          {/* What it remembers can quote the conversation, which may be private. */}
          {offer.scopes.includes("always") && (
            <p id={`${radio}-who`} className="pl-6 text-muted">
              {t("rememberAlwaysWho")}
            </p>
          )}
        </fieldset>
      )}
      {onAnswer && (
        <>
          {!inChat && (
            <Textarea aria-label={t("messageLabel")} placeholder={t("messagePlaceholder")} value={message} onChange={(e) => setMessage(e.target.value)} />
          )}
          {trial && <TrialNote id={trialNote} />}
          {proposal && scannedInstalls(proposal) ? <ProposalScanGate proposal={proposal}>{actions}</ProposalScanGate> : actions()}
        </>
      )}
    </div>
  );
}

function Confirm({ payload, onAnswer, busy }: Part<Extract<QuestionPayload, { kind: "confirm-outputs" }>>) {
  const { t } = useTranslation("questions");
  const [feedback, setFeedback] = useState("");
  const entries = Object.entries(payload.values);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[15px]">{t("confirm.text")}</p>
      {entries.length > 0 && (
        <dl className="space-y-0.5 overflow-hidden rounded-xl bg-stripe p-1 text-[14px]">
          {entries.map(([k, v]) => (
            <div key={k} className="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_1fr]">
              <dt className="font-medium text-muted">{k}</dt>
              <dd className="whitespace-pre-wrap break-words">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {onAnswer && (
        <>
          <Textarea aria-label={t("confirm.feedback")} placeholder={t("confirm.placeholder")} value={feedback} onChange={(e) => setFeedback(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => onAnswer({ kind: "confirm-outputs", confirmed: true })}>
              {t("confirm.goAhead")}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onAnswer({ kind: "confirm-outputs", confirmed: false, ...(feedback.trim() ? { feedback: feedback.trim() } : {}) })}
            >
              {t("confirm.notYet")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** A trial is no rehearsal for what it asks: a yes makes the change. */
function TrialNote({ id }: { id: string }) {
  const { t } = useTranslation("questions");
  return (
    <p id={id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-lg bg-hover px-3 py-2 text-[14px]">
      <span className="rounded-full bg-surface px-2 py-0.5 text-[12px] font-medium">{t("trial.tag")}</span>
      <span>{t("trial.note")}</span>
    </p>
  );
}

/**
 * A call's input under a closed disclosure, measured once opened: what is approved stays one click away. The card's summary
 * shows every value of it, so a group of Approvals doesn't wait for it to be read (no edge).
 */
function ExactCall({ label, children }: { label: string; children: string }) {
  const { t } = useTranslation("questions");
  const [open, setOpen] = useState(false);
  return (
    <details className="text-[13px]" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-muted">{label}</summary>
      {open && (
        <div className="mt-2">
          <ToolInput label={t("toolInput")} edge={false}>
            {children}
          </ToolInput>
        </div>
      )}
    </details>
  );
}

/** A call's input. When it is longer than its box, the box takes keyboard focus so it can be scrolled and read without a mouse. */
function ToolInput({ label, children, edge = true }: { label: string; children: string; edge?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const measure = () => setOverflows(box.scrollHeight > box.clientHeight);
    measure();
    // A waiting call's input never changes: only the page's width can make it overflow.
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [children]);
  return (
    <pre
      ref={ref}
      aria-label={label}
      // A scrolling box must be reachable by keyboard to be read (axe: scrollable-region-focusable).
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={overflows ? 0 : undefined}
      className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-hover p-3 font-mono text-[12.5px] focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
      {/* Its end, for a group of Approvals to know it was scrolled to (`ApprovalGroup`): over the last line, so it takes no room. */}
      {edge && <span aria-hidden data-edge className="-mt-px block h-px" />}
    </pre>
  );
}
