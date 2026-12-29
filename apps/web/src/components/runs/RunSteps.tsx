import { parseList } from "@dispand/domain/workflows/loop";
import { nodesOf, type LoopStep, type WorkflowDef } from "@dispand/domain/workflows/model";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { type OwnCaps, usePlanLimitText } from "../spending/planLimitText.ts";
import { useFormat } from "../../lib/format.ts";
import { useStored } from "../../lib/message.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { SubscriptionNext, useSubscriptionNext } from "../chat/ChatPaused.tsx";
import { useConversationPerson } from "../chat/reader.ts";
import { ChatTranscript } from "../chat/Thread.tsx";
import { ConsentPrompt } from "../questions/ConsentPrompt.tsx";
import { MoveMenu } from "../questions/MoveItem.tsx";
import { useAmount } from "../spending/ThisMonth.tsx";
import { type Hold, HoldLines, type JobSpending } from "./JobSpend.tsx";
import { Status } from "../workflow/Runs.tsx";
import { JobWait } from "./JobWait.tsx";

type Step = RunSnapshot["steps"][number];
type StepSpend = Awaited<ReturnType<typeof api.spending.job>>["steps"][number];

/**
 * One run's steps as they went: each step's model, transcript, instructions, outputs, error and questions, to
 * debug it. A loop's body steps are grouped under it by iteration, the latest one open. Names are
 * the run's version's (`def`): the workflow may have changed since.
 */
export function RunSteps({
  state,
  def,
  agentNames,
  peopleNames = new Map(),
  spend = new Map(),
  models = [],
  systemPrompts = new Map(),
  held = new Map(),
  unpriced = new Map(),
  zone = "UTC",
  manages = false,
  own,
  movable = false,
  canAct = false,
}: {
  state: RunSnapshot;
  def: WorkflowDef | undefined;
  agentNames: Map<string, string>;
  /** Members by id: whom an escalation went to. */ peopleNames?: Map<string, string>;
  /** Each step's spend by kind (`spending.job`), by step id. */ spend?: Map<string, StepSpend>;
  /** The models that answered each step (`spending.job`). */ models?: JobSpending["models"];
  /** Each step's instructions as it started (`runs.instructions`), by step id. */ systemPrompts?: Map<string, string | null>;
  /** Each paused step's limits holding it now, read at use (`spending.job`), by step id, in the budget time zone `zone`. */ held?: Map<string, Hold[]>;
  /** The held steps whose call's model has no price set, by step id. */ unpriced?: Map<string, JobSpending["unpriced"]>;
  zone?: string;
  /** Whether the reader manages the workspace: who may let a budget spend more. */ manages?: boolean;
  /** The reader's own limits (`spending.mine`), given only when the Job runs on their subscription: a plan-limit hold names them. */ own?: OwnCaps;
  /** Whether the page is on the run's workspace, where the server lets an item be passed or taken over. */ movable?: boolean;
  /** Whether the reader may end a step's wait or move its deadline (`runs.access`'s `canContinueWait`). */ canAct?: boolean;
}) {
  const { t } = useTranslation("runs");
  const nodes = def ? nodesOf(def) : [];
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  // In the order they ran (the definition's order isn't the graph's), steps not started yet last.
  // A button trigger completes without starting a session: its finish stands for its start.
  const at = (s: Step) => (s.startedAt ?? s.finishedAt)?.getTime() ?? Infinity;
  const steps = [...state.steps].sort(
    (a, b) => at(a) - at(b) || a.iteration - b.iteration || (order.get(a.nodeId) ?? Infinity) - (order.get(b.nodeId) ?? Infinity),
  );
  const loopOf = (s: Step) => (s.iteration > 0 ? nodes.find((n) => n.id === s.nodeId)?.loopId : undefined);
  const card = (step: Step) => {
    const node = nodes.find((n) => n.id === step.nodeId);
    const wait = def?.steps.find((s) => s.id === step.nodeId && s.type === "wait");
    // Go on now on a wait step with an Else: a time goes on as if it came, a row or an event as if it didn't happen.
    const goesOn =
      wait?.type === "wait" && def!.edges.some((e) => e.from === wait.id && e.branch === "else") ? (wait.waitFor === "time" ? "then" : "else") : undefined;
    return (
      <StepCard
        step={step}
        name={node?.name ?? step.nodeId}
        agent={node?.agentId ? (agentNames.get(node.agentId) ?? t("deletedAgent")) : null}
        state={state}
        peopleNames={peopleNames}
        spend={spend.get(step.id)}
        models={models.filter((m) => m.stepRunId === step.id).map((m) => m.model)}
        systemPrompt={systemPrompts.get(step.id)}
        held={held.get(step.id)}
        unpriced={unpriced.get(step.id) ?? false}
        zone={zone}
        manages={manages}
        own={own}
        movable={movable}
        canAct={canAct}
        goesOn={goesOn}
      />
    );
  };

  return (
    <ol className="flex flex-col gap-4">
      {steps
        .filter((s) => loopOf(s) === undefined)
        .map((step) => {
          const loop = def?.steps.find((s): s is LoopStep => s.id === step.nodeId && s.type === "loop");
          return (
            <li key={step.id}>
              {card(step)}
              {loop && <Iterations loop={loop} step={step} body={steps.filter((s) => loopOf(s) === loop.id)} state={state} card={card} />}
            </li>
          );
        })}
    </ol>
  );
}

/** How many iterations a loop has: what it counted once done, else its list's length (unknown until the list is). */
function iterationCount(loop: LoopStep, step: Step, state: RunSnapshot): number | null {
  const counted = Number(step.outputs?.count);
  if (step.outputs?.count !== undefined && Number.isInteger(counted)) return counted;
  if (!loop.list) return null;
  const value = state.steps.find((s) => s.nodeId === loop.list!.nodeId && s.iteration === 0)?.outputs?.[loop.list.name];
  const list = value === undefined ? null : parseList(value);
  return list && "items" in list ? list.items.length : null;
}

/** A loop's body steps by iteration; only the latest is open. */
function Iterations({ loop, step, body, state, card }: { loop: LoopStep; step: Step; body: Step[]; state: RunSnapshot; card: (step: Step) => ReactNode }) {
  const { t } = useTranslation("runs");
  const iterations = [...new Set(body.map((s) => s.iteration))].sort((a, b) => a - b);
  const latest = iterations.at(-1);
  const total = iterationCount(loop, step, state);
  return (
    <ol className="ml-2 mt-3 flex flex-col gap-3 rounded-xl bg-stripe p-3" aria-label={t("iterations")}>
      {iterations.map((i) => (
        <li key={i}>
          <details open={i === latest}>
            <summary className="cursor-pointer text-[13px] font-medium">{total === null ? t("iteration", { i }) : t("iterationOf", { i, total })}</summary>
            <ol className="mt-3 flex flex-col gap-4">
              {body
                .filter((s) => s.iteration === i)
                .map((s) => (
                  <li key={s.id}>{card(s)}</li>
                ))}
            </ol>
          </details>
        </li>
      ))}
    </ol>
  );
}

/**
 * What a paused step's mark says. Held at an agent's or a trigger's budget: whose, and when it goes on; else why it
 * waits. A call that needs more than the whole budget goes on only once it is raised: no reset is promised.
 */
function useMarkText(own: OwnCaps | undefined) {
  const { t } = useTranslation("runs");
  const plan = usePlanLimitText();
  return ({ paused, pausedBy: by, plan: held, credential }: Step, agent: string | null) => {
    if (paused === "planLimit" && held) {
      // The percent is the reader's own, never the Job's: only its subscriber has one, and no one else reads a figure.
      const cap = own?.[held.harness]?.[held.window];
      const time = plan.time(held.until);
      // On the workspace's credential, it is a manager's limit on the runner's login, whose windows every member reads.
      if (credential === "workspace")
        return t("planLimitHold.login", { subscription: plan.subscription(held.harness), window: plan.window(held.window), time });
      return cap === undefined
        ? t("planLimitHold.theirs", { time })
        : t("planLimitHold.yours", { subscription: plan.subscription(held.harness), window: plan.window(held.window), percent: plan.percent(cap), time });
    }
    const names = { agent: by?.name ?? agent ?? "", trigger: by?.name ?? "" };
    if (by?.never) return t(`pausedBy.never.${by.scope}_${by.period}`, names);
    if (by && by.scope !== "workspace") return t(`pausedBy.${by.scope}_${by.period}`, names);
    return paused && t(`paused.${paused}`);
  };
}

function StepCard({
  step,
  name,
  agent,
  state,
  peopleNames,
  spend,
  models,
  systemPrompt,
  held,
  unpriced,
  zone,
  manages,
  own,
  movable,
  canAct,
  goesOn,
}: {
  step: Step;
  name: string;
  agent: string | null;
  state: RunSnapshot;
  peopleNames: Map<string, string>;
  spend: StepSpend | undefined;
  models: string[];
  systemPrompt: string | null | undefined;
  held: Hold[] | undefined;
  unpriced: JobSpending["unpriced"];
  zone: string;
  manages: boolean;
  own: OwnCaps | undefined;
  movable: boolean;
  canAct: boolean;
  /** The path a workflow's wait step takes on Go on now, when it has an Else. */
  goesOn?: "then" | "else" | undefined;
}) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const stored = useStored();
  const when = format.dateTimeSeconds;
  const transcript = state.messages.filter((m) => m.stepRunId === step.id);
  // A consult shows once, in the page's Consults section.
  const asked = state.questions.filter((q) => q.stepRunId === step.id && q.payload.kind !== "consult" && !q.refusedByLimit);
  // Read at use, a workflow run's step says each limit holding it and when it goes on, as a Job's
  // header does (a Job's step leaves that to its header); a mark kept at its pause says only one.
  const job = state.run.source === "agent";
  const markText = useMarkText(own);
  const pausedText = held?.length ? null : markText(step, agent);
  return (
    <section aria-label={name} className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[16px] font-medium">
          {name}
          {agent && <span className="ml-2 text-[13px] font-normal text-muted">{agent}</span>}
        </h2>
        <span className="flex items-center gap-2 text-[13px] text-muted">
          <Status status={step.queuedAt ? "queued" : step.status} />
          {step.queuedAt && <span>· {t("since", { when: when(step.queuedAt) })}</span>}
          {step.startedAt && (
            <span>
              · {when(step.startedAt)} · {step.finishedAt ? format.duration(step.startedAt, step.finishedAt) : t("stillGoing")}
            </span>
          )}
        </span>
      </header>
      {held?.length && !job ? (
        <div className="mt-1 text-[13px] text-fg">
          <HoldLines holds={held} zone={zone} manages={manages} what="goesOnStep" unpriced={unpriced} live />
        </div>
      ) : null}
      {step.paused && pausedText && !step.credential && (
        <p role="status" className="mt-1 text-[13px] text-fg">
          {pausedText}
        </p>
      )}
      <JobWait runId={state.run.id} step={step} canAct={canAct} goesOn={goesOn} />
      {step.credential && (
        <p className="mt-1 text-[13px] text-muted">
          {t(`credential.${step.credential}`)}
          {step.paused && pausedText && (
            <span role="status" className="ml-2 text-fg">
              {pausedText}
            </span>
          )}
          {step.credential === "personal" && step.nativePlugins && (
            <span className="block">{t("nativePlugins", { names: step.nativePlugins.join(", ") })}</span>
          )}
        </p>
      )}
      {step.personal && (step.paused === "signin" || step.paused === "enrollment") && <StepSubscription runId={state.run.id} step={step} />}
      <StepNumbers spend={spend} models={models} usage={step.usage} />
      {step.error && <p className="mt-2 whitespace-pre-wrap text-[14px] text-danger">{stored(step.error)}</p>}
      <div className="mt-3 flex flex-col gap-2">
        {transcript.length > 0 &&
          (state.run.contentRemovedAt ? (
            // Its words went with retention: how many messages there were stays.
            <p className="text-[13px] text-muted">{t("transcriptRemoved", { count: transcript.length })}</p>
          ) : (
            <Fold title={t("transcript", { count: transcript.length })} open>
              <ChatTranscript messages={transcript} />
            </Fold>
          ))}
        <SystemPrompt text={systemPrompt} />
        {/* A chat's is empty: its person writes the first message, shown in the transcript. */}
        {step.prompt && (
          <Fold title={t("firstMessage")}>
            <pre className="whitespace-pre-wrap break-words text-[13px]">{step.prompt}</pre>
          </Fold>
        )}
        {step.outputs && (
          <Fold title={t("outputs")}>
            <Json value={step.outputs} />
          </Fold>
        )}
        <StepQuestions asked={asked} peopleNames={peopleNames} manages={manages} movable={movable} />
      </div>
    </section>
  );
}

type Asked = RunSnapshot["questions"][number];

/** A step's questions, each with where it is now and what the reader may do with it: pass it on, or take it over. */
function StepQuestions({ asked, peopleNames, manages, movable }: { asked: Asked[]; peopleNames: Map<string, string>; manages: boolean; movable: boolean }) {
  const { t } = useTranslation(["runs", "questions"]);
  const format = useFormat();
  const who = (id: string | null | undefined) => (id && peopleNames.get(id)) || t("runs:formerMember");
  // Where an item a person moved is now, under "Asked of".
  const movedLine = (q: Asked) =>
    q.escalation?.reason === "passed"
      ? t("runs:passedBy", { from: q.escalation.by ?? t("runs:formerMember"), to: who(q.escalation.addresseeId) })
      : q.escalation?.reason === "taken"
        ? t("runs:takenOverBy", { manager: q.escalation.by ?? t("runs:formerMember") })
        : null;
  // What a move just did, the last one only: a take over by the line the page shows then, anything else by its words.
  const [said, setSaid] = useState<{ text: string } | { taken: string } | null>(null);
  const saidText = said && ("text" in said ? said.text : movedLine(asked.find((q) => q.id === said.taken)!));
  // An item that left takes its menu, and the fold it kept open: focus goes to the line that says so.
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (said && "text" in said) line.current?.focus();
  }, [said]);
  // An item that waits on the reader, which they may pass on (the server refuses what never moves).
  const passable = (q: Asked) =>
    movable &&
    q.status === "pending" &&
    q.waitsFor === undefined &&
    !q.yoursToConsent &&
    !q.rootId &&
    q.placement !== "chat" &&
    // A Stop at the bound of model calls stops the run: its person's alone.
    !(q.payload.kind === "permission" && q.payload.toolName === "turn_limit") &&
    (q.payload.kind === "permission" || !!q.escalation);
  // What a manager is told of an item that waits on someone else: since when, with Take over once the server accepts. Only in the Job's workspace: another's people have no names here.
  const waiting = (q: Asked) => movable && q.status === "pending" && !!q.waitsFor && !!q.waitingSince && manages;
  if (asked.length === 0) return null;
  return (
    <>
      <Fold title={t("runs:questions", { count: asked.length })} open={asked.some((q) => q.yoursToConsent || q.recovery || waiting(q) || passable(q))}>
        <ol className="flex flex-col gap-3">
          {asked.map((q) => (
            <li key={q.id} className="flex flex-col gap-1">
              <Status status={q.status} />
              {/* An escalation: whom it is addressed to now, and on which hop. */}
              {q.escalation && (
                <span className="text-[13px] text-muted">
                  {movedLine(q)
                    ? t("runs:askedOf", { name: who(q.escalation.addresseeId) })
                    : q.escalation.hop === 0
                      ? t("runs:askedStarter", { name: who(q.escalation.addresseeId) })
                      : t("runs:escalatedTo", { name: who(q.escalation.addresseeId), hop: q.escalation.hop })}
                </span>
              )}
              {movedLine(q) && <span className="text-[13px] text-muted">{movedLine(q)}</span>}
              {waiting(q) && (
                <span className="text-[13px] text-muted">{t("runs:waitingOn", { name: who(q.waitsFor), time: format.dateTime(q.waitingSince!) })}</span>
              )}
              <MoveMenu
                questionId={q.id}
                kind={q.payload.kind === "permission" ? "approval" : "question"}
                pass={passable(q)}
                takeOver={movable && q.takeOver ? { name: who(q.waitsFor) } : undefined}
                onPassed={(name) => setSaid({ text: t("questions:move.passed", { name }) })}
                onTakenOver={() => setSaid({ taken: q.id })}
                onGone={() => setSaid({ text: t("questions:answeredElsewhere") })}
              />
              <Json value={q.payload} />
              {q.answer && (
                <>
                  <span className="text-[13px] font-medium text-muted">{t("runs:answer")}</span>
                  <Json value={q.answer} />
                </>
              )}
              <ConsentPrompt question={q} />
            </li>
          ))}
        </ol>
      </Fold>
      <p ref={line} role="status" tabIndex={-1} className="text-[13px] text-muted">
        {saidText}
      </p>
    </>
  );
}

/** A step's instructions as it started: `null` when they are no longer told, which one line says. */
function SystemPrompt({ text }: { text: string | null | undefined }) {
  const { t } = useTranslation("runs");
  if (text === null) return <p className="text-[13px] text-muted">{t("systemPromptGone")}</p>;
  if (!text) return null;
  return (
    <Fold title={t("systemPrompt")}>
      <pre className="whitespace-pre-wrap break-words text-[13px]">{text}</pre>
      <p className="mt-2 text-[12px] text-muted">{t("systemPromptAdded")}</p>
    </Fold>
  );
}

/** A step's cost, the models that answered it and its tokens. */
function StepNumbers({ spend, models, usage }: { spend: StepSpend | undefined; models: string[]; usage: Step["usage"] }) {
  const { t } = useTranslation("runs");
  const amount = useAmount();
  const format = useFormat();
  const cost = spend && amount({ ...spend.spend, limitCents: null });
  return (
    <>
      {/* Its amount by kind before its tokens; subscription use is explained once, in the page's header. */}
      {spend && (
        <p className="mt-1 text-[13px] text-muted">
          {[cost?.line, cost?.split, spend.sizeEstimated ? t("cost.sizeEstimated") : null].filter(Boolean).join(" · ")}
        </p>
      )}
      {models.length > 0 && <p className="mt-1 break-words text-[13px] text-muted">{t("model", { count: models.length, models: models.join(", ") })}</p>}
      {usage && (
        <p className="mt-1 text-[13px] text-muted">
          {t("usage", {
            input: format.number(usage.input),
            output: format.number(usage.output),
            read: format.number(usage.cacheRead),
            written: format.number(usage.cacheWrite),
          })}
        </p>
      )}
    </>
  );
}

function Fold({ title, open, children }: { title: string; open?: boolean; children: ReactNode }) {
  return (
    <details open={open} className="rounded-xl bg-hover px-4 py-2">
      <summary className="cursor-pointer text-[13px] font-medium">{title}</summary>
      <div className="mt-2 pb-1">{children}</div>
    </details>
  );
}

function Json({ value }: { value: unknown }) {
  return <pre className="overflow-x-auto whitespace-pre-wrap break-words text-[13px]">{JSON.stringify(value, null, 2)}</pre>;
}

/** Its subscriber (the page's own person) reads what a step paused on their subscription waits for, and what to do: sign in or enroll again, or continue. */
function StepSubscription({ runId, step }: { runId: string; step: Step }) {
  const next = useSubscriptionNext(step, useConversationPerson() === undefined);
  return next ? (
    <div className="mt-2 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
      <SubscriptionNext runId={runId} next={next} />
    </div>
  ) : null;
}
