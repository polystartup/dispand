import { useAuiState, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SetupRef } from "@dispand/domain/messages/record-result.ts";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, Square } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useText } from "@/lib/message";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { rereadAfter } from "../../lib/waiting-setups.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { DraftPrompt } from "../ArtifactFrame.tsx";
import { AddRunner } from "../settings/AddRunner.tsx";
import { CatalogSettings } from "../settings/CatalogSettings.tsx";
import { CloudConnect } from "../settings/CloudConnect.tsx";
import { OwnMailbox } from "../settings/MailConnect.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { PluginSetupSheet } from "../settings/PluginSetupSheet.tsx";
import { ConnectDialog, neverConnected, startsSharing, type TypedClient } from "../settings/OwnAccount.tsx";
import { ToolSignIn } from "../settings/ToolSignIn.tsx";
import { NotifyPrompt } from "../shell/NotifyPrompt.tsx";
import { errorMessage, type Tool } from "../settings/ToolSheet.tsx";
import { useStored } from "../../lib/message.ts";
import { AgentMarkdown } from "./AgentText.tsx";
import { useConversationPerson } from "./reader.ts";

// A conversation's setup card: what its applied proposals made that can't run yet, read from the
// server (`tools.setupReadiness`), so it says the same whatever the agent wrote. Each step has its
// action in place: a model's key (the first-run page's), a runner (the in-app Add Runner flow, then
// its CLI), a draft's setup, a sign-in that comes back to this conversation, or a tool's settings,
// which go straight to the tool. Those tick themselves (a dashed box). What the agent asked its person to
// do elsewhere (`setup_steps`) is listed too, for that person to tick. What is done stays, ticked, and a
// list done whole is folded once the conversation is opened again. Showing it runs nothing.

export type Setup = Awaited<ReturnType<typeof api.tools.setupReadiness>>;
type Step = Setup["steps"][number];
export type Detected = Exclude<Step, { tool: string }>;

/** The setup of conversation `runId`, read by its card and by the bar above the message box. */
export const setupOf = (runId: string) => orpc.tools.setupReadiness.queryOptions({ input: { runId } });

export const SetupPart: ToolCallMessagePartComponent<Record<string, never>, SetupRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const runId = result?.runId ?? "";
  // A row added or a turn ended: a later proposal may have changed what the setup needs, so it is read again.
  const changed = useAuiState((s) => `${s.thread.messages.length}:${s.thread.isRunning}`);
  // Either may connect outside this card.
  const setup = useQuery({
    ...setupOf(runId),
    enabled: !!result,
    refetchInterval: (q) => rereadAfter(q.state.data ? [q.state.data] : []),
  });
  const { refetch } = setup;
  // What someone else clears here is cleared for everyone, but only its person's steps wake the conversation's agent.
  const mine = useConversationPerson() === undefined;
  const seen = useRef(changed);
  useEffect(() => {
    if (seen.current === changed) return;
    seen.current = changed;
    void refetch();
  }, [changed, refetch]);
  if (!result) return null;
  const data = setup.data;
  // Its agent took back every step it had listed, and made nothing: there is no setup any more.
  if (data && !data.made && data.asked.length === 0 && data.steps.length === 0) return null;
  return (
    <section aria-label={t("setup.label")} className="flex min-w-0 flex-col gap-3 rounded-2xl bg-paper p-4 shadow-card text-[13px]">
      {/* A later read that failed keeps the card as last read: a form in it keeps what was typed. */}
      {setup.isError && !data ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className="text-danger">{t("setup.failed")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void setup.refetch()}>
            {t("setup.retry")}
          </Button>
        </div>
      ) : !data ? (
        <p role="status" className="text-muted">
          {t("setup.loading")}
        </p>
      ) : (
        <Steps data={data} runId={runId} mine={mine} onDone={() => void refetch()} />
      )}
    </section>
  );
};

/** The setup's name, where it stands, and a row per step: what is done first, then what is left. */
function Steps({ data, runId, mine, onDone }: { data: Setup; runId: string; mine: boolean; onDone: () => void }) {
  const { t } = useTranslation("chat");
  const { dateTime } = useFormat();
  const left = data.steps.length + data.asked.filter(holdsBack).length + data.waiting;
  const { done, total } = progress(data);
  const complete = data.ready && total > 0 && done === total;
  // Folded when it was done already as the conversation opened, never under the person who just finished it.
  const [open, setOpen] = useState(!complete);
  if (!complete && !open) setOpen(true);
  const times = [...data.done.map((s) => s.at), ...data.asked.filter((s) => s.state !== "open").map((s) => s.changedAt)].map((at) => at?.getTime());
  const finishedAt = complete && times.every((at) => at !== undefined) ? Math.max(...times) : null;
  const count = t("setup.count", { done, total });
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <div className="flex min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[15px] font-medium">{data.title ?? t("setup.untitled")}</p>
          {/* Made with its first state, so only a change is announced. */}
          <p role="status" className="text-muted">
            {data.ready ? t(data.made ? "setup.ready" : "setup.allDone") : t("setup.steps", { count: left })}
          </p>
          {finishedAt !== null && <p className="text-muted">{t("setup.finishedAt", { at: dateTime(finishedAt) })}</p>}
        </div>
        {complete ? (
          <Collapsible.Trigger className="group -mr-2 flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-2 text-muted hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
            {count}
            <ChevronDown size={16} aria-hidden className="motion-safe:transition-transform group-data-[state=open]:rotate-180" />
          </Collapsible.Trigger>
        ) : (
          total > 0 && <span className="shrink-0 text-muted">{count}</span>
        )}
      </div>
      <Collapsible.Content>
        <div className="-mb-2 mt-3">
          <StepList data={data} runId={runId} mine={mine} onDone={onDone} />
        </div>
      </Collapsible.Content>
      {mine && data.waiting > 0 && <p className="mt-3 text-muted">{t("setup.waiting", { count: data.waiting })}</p>}
      {/* Work that starts by itself needs its person while they are away: asked once whether this device should tell them. */}
      {mine && data.startsAlone && <NotifyPrompt className="mt-3" />}
    </Collapsible.Root>
  );
}

/** A row per step: what is done first, then what is left, each with its action. */
/** Where a step list is: the conversation's card, or the bar above the message box (and its Inbox entry), whose button signs in with its rows. */
export type Where = "card" | "bar";

export function StepList({ data, runId, mine, onDone, where = "card" }: { data: Setup; runId: string; mine: boolean; onDone: () => void; where?: Where }) {
  const { t } = useTranslation("chat");
  return (
    <ul className="flex min-w-0 flex-col">
      {data.done.map((step) => (
        <li key={step.id} className="flex min-w-0 items-center gap-1 py-1">
          <span className="-ml-3 grid size-11 shrink-0 place-items-center">
            <span className="grid size-5 place-items-center rounded bg-accent text-accent-foreground">
              <Check size={14} strokeWidth={3} aria-hidden />
            </span>
          </span>
          <p className="min-w-0 flex-1 break-words px-2 py-1 text-muted">
            <span className="block text-[15px]">{step.name}</span>
            {t(step.kind === "tool" ? "setup.toolDone" : "setup.draftDone")}
          </p>
        </li>
      ))}
      {data.steps.map((step, i) =>
        "tool" in step ? (
          <UnmadeStep key={`item-${i}`} step={step} mine={mine} />
        ) : "toolId" in step ? (
          <DetectedStep key={rowOf(step)} step={step} mine={mine}>
            <ToolStep step={step} runId={mine ? runId : undefined} where={where} />
          </DetectedStep>
        ) : (
          // An agent's row keeps its key as its step changes (runner, then set-up), so an open flow stays open.
          <DetectedStep key={rowOf(step)} step={step} mine={mine} how={step.kind !== "harness" || step === firstModel(data)}>
            {/* One model unblocks every draft waiting for one: its key step shows once. */}
            <AgentStep step={step} runId={mine ? runId : undefined} keyStep={step === firstModel(data)} onDone={onDone} />
          </DetectedStep>
        ),
      )}
      {data.asked.map((step) =>
        step.manager ? (
          <ManagerStep key={step.id} step={step} manager={step.manager} runId={runId} mine={mine} />
        ) : (
          <AskedStep key={step.id} step={step} runId={runId} mine={mine} />
        ),
      )}
    </ul>
  );
}

/** How many of the steps a person does are done. */
export function progress(data: Setup): { done: number; total: number } {
  const done = data.done.length + data.asked.filter((s) => s.state === "done").length;
  // Not an item the agent must propose again, nor a Question, which has its own card, nor a step they can't do, once the
  // agent goes another way.
  const total = done + data.steps.filter((s) => !("tool" in s)).length + data.asked.filter((s) => s.state !== "done" && !settled(s)).length;
  return { done, total };
}

/** A detected step's row, whichever list shows it. */
export const rowOf = (step: Detected) => ("toolId" in step ? `${step.kind}:${step.toolId}` : `agent:${step.name}`);
/** A detected step's words: `setup.about`, `setup.how` and `setup.do`. A made agent's runner that is away is started again, not connected. */
export function wordsOf(step: Detected) {
  if (step.kind === "runner" && !step.draft) return "runnerAway";
  return step.kind === "tool-settings" && step.own ? "ownMailbox" : step.kind;
}

/** A step its person can't do, which the setup does without. */
const settled = (s: Setup["asked"][number]) => s.state === "cant" && (!s.required || s.otherwise !== null);
/** As the server counts what keeps the setup from running (`platform/readiness.ts`). */
const holdsBack = (s: Setup["asked"][number]) => s.required && s.state !== "done" && !settled(s);
const firstModel = (data: Setup) => data.steps.find((s) => s.kind === "harness");

/**
 * A step Dispand checks itself: a dashed box nobody ticks, its action (`children`), and how to do it for who can.
 * `how`: false for a draft waiting for the model another row asks for.
 */
function DetectedStep({ step, mine, how = true, children }: { step: Detected; mine: boolean; how?: boolean; children: ReactNode }) {
  const { t } = useTranslation("chat");
  const manages = useManages();
  const kind = wordsOf(step);
  return (
    <li
      data-row={rowOf(step)}
      tabIndex={-1}
      className="flex min-w-0 gap-1 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <span aria-hidden className="-ml-3 grid h-6 w-11 shrink-0 place-items-center">
        <span className="size-5 rounded border-[1.5px] border-dashed border-muted" />
      </span>
      <div className="min-w-0 flex-1 px-2">
        {children}
        {how && (manages || step.kind === "tool-sign-in" || ("own" in step && step.own)) && (
          <Collapsible.Root className="-mb-2 mt-1">
            <Collapsible.Trigger className="group -mx-2 flex min-h-11 items-center gap-2 rounded-lg px-2 text-left text-muted hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
              <span>
                {t("setup.ticksItself")} <span className="text-foreground underline underline-offset-2">{t("setup.howTo")}</span>
              </span>
              <ChevronDown size={16} aria-hidden className="shrink-0 motion-safe:transition-transform group-data-[state=open]:rotate-180" />
            </Collapsible.Trigger>
            <Collapsible.Content className="pb-2 pt-1">
              <Instructions>
                {Object.values(t(`setup.how.${kind}`, { returnObjects: true, name: step.name })).map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </Instructions>
              {mine && <AskAbout step={t(`setup.about.${kind}`, { name: step.name })} />}
            </Collapsible.Content>
          </Collapsible.Root>
        )}
      </div>
    </li>
  );
}

/** Starts a question about `step` in the message box, for the person to finish and send. Nothing where they can't write. */
function AskAbout({ step }: { step: string }) {
  const { t } = useTranslation("chat");
  const draft = useContext(DraftPrompt);
  return (
    draft && (
      <Button type="button" variant="ghost" onClick={() => draft(t("setup.askDraft", { step }), true)}>
        {t("setup.ask")}
      </Button>
    )
  );
}

const Instructions = ({ children }: { children: ReactNode }) => (
  <ol className="flex max-w-[62ch] list-decimal flex-col gap-1.5 pl-5 text-[14px] leading-relaxed [overflow-wrap:anywhere] marker:text-muted">{children}</ol>
);

/**
 * A step the agent asked of the conversation's person: they tick it, and anyone else reads where it stands. The tick and
 * the instructions are two controls, so opening one never ticks the other.
 */
function AskedStep({ step, runId, mine }: { step: Setup["asked"][number]; runId: string; mine: boolean }) {
  const { t } = useTranslation("chat");
  const tick = useMutation(orpc.tools.tickSetupStep.mutationOptions());
  // Pending until the setup is read again, so the box never flips back in between.
  const state = tick.isPending ? tick.variables.state : step.state;
  const done = state === "done";
  const cant = state === "cant";
  // Not while one is saved. Nothing is disabled meanwhile: that would drop the keyboard's focus.
  const set = (to: typeof state) => !tick.isPending && tick.mutate({ runId, stepId: step.id, state: to });
  const says = [t(mine ? "setup.youCant" : "setup.theyCant"), step.otherwise ?? (step.required && t("setup.anotherWay"))];
  const line = done ? t("setup.stepDone") : cant ? says.filter(Boolean).join(" ") : (step.note ?? (mine ? t("setup.tickWhenDone") : null));
  // What the person may say about it is under its instructions.
  const opens = step.instructions.length > 0 || (mine && !done);
  const words = (
    <span className="min-w-0 flex-1 break-words">
      <span className={`block text-[15px] ${done ? "text-muted" : "font-medium"}`}>{step.title}</span>
      {(line || !step.required) && <span className="block text-muted">{[!step.required && t("setup.optional"), line].filter(Boolean).join(" ")}</span>}
    </span>
  );
  return (
    <li className="min-w-0 py-1">
      <Collapsible.Root>
        <div className="flex min-w-0 items-center gap-1">
          {mine ? (
            <label className="-ml-3 grid size-11 shrink-0 cursor-pointer place-items-center">
              <input
                type="checkbox"
                aria-label={step.title}
                checked={done}
                onChange={(e) => set(e.target.checked ? "done" : "open")}
                className="size-5 accent-[var(--accent)]"
              />
            </label>
          ) : (
            <span className="-ml-3 grid size-11 shrink-0 place-items-center text-muted">
              {done ? <Check size={18} aria-hidden /> : <Square size={18} aria-hidden />}
              {!done && <span className="sr-only">{t("setup.stepOpen")}</span>}
            </span>
          )}
          {opens ? (
            <Collapsible.Trigger className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
              {words}
              <ChevronDown size={16} aria-hidden className="shrink-0 text-muted motion-safe:transition-transform group-data-[state=open]:rotate-180" />
            </Collapsible.Trigger>
          ) : (
            <div className="flex min-h-11 min-w-0 flex-1 items-center px-2 py-1">{words}</div>
          )}
        </div>
        {opens && (
          <Collapsible.Content className="pb-2 pl-3 pr-2 pt-1 sm:pl-10">
            {step.instructions.length > 0 && (
              <Instructions>
                {step.instructions.map((text, i) => (
                  <li key={i}>
                    <AgentMarkdown text={text} />
                  </li>
                ))}
              </Instructions>
            )}
            {mine && !done && (
              <div className="-ml-3 flex flex-wrap sm:-ml-2">
                <AskAbout step={step.title} />
                <Button type="button" variant="ghost" onClick={() => set(cant ? "open" : "cant")}>
                  {t(cant ? "setup.canAfterAll" : "setup.cant")}
                </Button>
              </div>
            )}
          </Collapsible.Content>
        )}
      </Collapsible.Root>
      {tick.isError && (
        <p role="alert" className="pb-2 text-danger">
          {errorMessage(tick.error, t("setup.tickFailed"))}
        </p>
      )}
    </li>
  );
}

/**
 * A manager's step: what the person's setup left out because only a manager may approve it. Nobody ticks it: its person
 * sends it to a manager they pick, whose approval in their Inbox makes its items and marks it done.
 */
function ManagerStep({
  step,
  manager,
  runId,
  mine,
}: {
  step: Setup["asked"][number];
  manager: NonNullable<Setup["asked"][number]["manager"]>;
  runId: string;
  mine: boolean;
}) {
  const { t } = useTranslation("chat");
  const send = useMutation(orpc.tools.sendSetupStep.mutationOptions());
  const [to, setTo] = useState("");
  const done = step.state === "done";
  const sentTo = manager.sentTo && (manager.managers.find((m) => m.userId === manager.sentTo)?.name ?? t("setup.aManager"));
  const line = done ? t("setup.stepDone") : sentTo ? t("setup.sentTo", { name: sentTo }) : step.note;
  return (
    <li
      data-row={`manager:${step.id}`}
      tabIndex={-1}
      className="min-w-0 py-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <div className="flex min-w-0 items-center gap-1">
        <span className="-ml-3 grid size-11 shrink-0 place-items-center text-muted">
          {done ? <Check size={18} aria-hidden /> : <Square size={18} aria-hidden />}
          {!done && <span className="sr-only">{t("setup.stepOpen")}</span>}
        </span>
        <span className="flex min-h-11 min-w-0 flex-1 flex-col justify-center px-2 py-1">
          <span className={`block break-words text-[15px] ${done ? "text-muted" : "font-medium"}`}>{step.title}</span>
          {line && <span className="block text-muted">{line}</span>}
        </span>
      </div>
      {mine && !done && !sentTo && (
        <form
          className="flex flex-wrap items-center gap-2 pb-2 pl-3 sm:pl-10"
          onSubmit={(e) => {
            e.preventDefault();
            if (to && !send.isPending) send.mutate({ runId, stepId: step.id, managerId: to });
          }}
        >
          <Select
            value={to}
            onValueChange={(id) => {
              setTo(id);
              // A new pick is a new send: the last one's failure no longer applies (one still going stays).
              if (send.isError) send.reset();
            }}
          >
            <SelectTrigger aria-label={t("setup.pickManager")} className="min-w-48">
              <SelectValue placeholder={t("setup.pickManager")} />
            </SelectTrigger>
            <SelectContent>
              {manager.managers.map((m) => (
                <SelectItem key={m.userId} value={m.userId}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="submit" disabled={!to}>
            {t("setup.sendToManager")}
          </Button>
        </form>
      )}
      {send.isError && (
        <p role="alert" className="pb-2 text-danger">
          {errorMessage(send.error, t("setup.sendFailed"))}
        </p>
      )}
    </li>
  );
}

/** An item of an applied proposal that wasn't made: the agent proposes it again, so the step says what and why. */
function UnmadeStep({ step, mine }: { step: Extract<Step, { tool: string }>; mine: boolean }) {
  const { t } = useTranslation(["chat", "questions"]);
  const what = t(`questions:proposal.titles.${step.tool}`, { defaultValue: step.tool });
  return (
    <li className="py-3">
      <p className="break-words font-medium">{step.name ? t("setup.itemNamed", { what, name: step.name }) : what}</p>
      {mine && (
        <p className="text-muted">{t(step.interrupted ? "setup.itemInterrupted" : step.kind === "item-refused" ? "setup.itemRefused" : "setup.itemNotMade")}</p>
      )}
    </li>
  );
}

/** Whether the person manages the workspace: only a manager connects a model or a runner, or sets a tool or a draft up. */
export function useManages() {
  const { current } = useWorkspaces();
  return current?.role === "owner" || current?.role === "manager";
}

/**
 * An agent's step: a model to connect, a runner to connect (then its CLI), or a draft to set up, each
 * a manager's; anyone else reads that a manager finishes it. A draft may wait for later: its row then
 * says so (this card only: the draft stays a step).
 */
function AgentStep({
  step,
  runId,
  keyStep,
  onDone,
}: {
  runId: string | undefined;
  step: Extract<Step, { kind: "harness" | "runner" | "set-up" }>;
  keyStep: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation("chat");
  const manages = useManages();
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [later, setLater] = useState(false);
  const text =
    step.kind === "harness"
      ? t("setup.harness", { agent: step.name })
      : step.kind === "set-up"
        ? t("setup.setUp", { agent: step.name })
        : later
          ? t("setup.runnerLater", { agent: step.name })
          : t(step.draft ? "setup.runner" : "setup.runnerAway", { agent: step.name });
  if (!manages)
    return (
      <p>
        {text} {t("setup.managerFinishes")}
      </p>
    );
  // Open until the manager closes it, whatever the step reads meanwhile (its harness's plugin review included).
  if (connecting)
    return (
      <div className="space-y-3">
        <p>{text}</p>
        <RunnerConnect
          runId={runId}
          onClose={() => {
            setConnecting(false);
            onDone();
          }}
        />
      </div>
    );
  if (step.kind === "harness")
    return keyStep ? (
      <div className="space-y-3">
        <p>{text}</p>
        <CloudConnect runId={runId} onConnected={async () => onDone()} />
        <p className="text-muted">{t("setup.secret")}</p>
      </div>
    ) : (
      <p>{text}</p>
    );
  if (step.kind === "set-up")
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 basis-56">{text}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          {t("setup.setUpAction")}
        </Button>
        {open && (
          <DraftSetup
            pluginId={step.pluginId}
            runId={runId}
            onClose={() => {
              setOpen(false);
              onDone();
            }}
          />
        )}
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 basis-56">{text}</p>
      {/* A made agent's own runner reconnects on its machine: a new one wouldn't move it. */}
      {step.draft && (
        <Button type="button" size="sm" variant="outline" onClick={() => setConnecting(true)}>
          {t("setup.connectRunner")}
        </Button>
      )}
      {step.draft && !later && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setLater(true)}>
          {t("setup.later")}
        </Button>
      )}
    </div>
  );
}

/**
 * The in-app Add Runner flow in place, then the CLI harness on that runner (the harness sheet, on the
 * runner just connected). A runner already connected skips to its CLI.
 */
function RunnerConnect({ runId, onClose }: { runId: string | undefined; onClose: () => void }) {
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), refetchInterval: 5000 });
  const [connected, setConnected] = useState<string | null>(null);
  if (!runners.data) return null;
  const runnerId = connected ?? runners.data.find((r) => r.status === "online")?.id;
  if (!runnerId) return <AddRunner onCancel={onClose} onConnected={setConnected} />;
  return <HarnessSheet type="cli" runners={runners.data} runnerId={runnerId} runId={runId} onClose={onClose} onSaved={onClose} />;
}

/** The draft's plugin's Set up, as its row in Settings › Plugins opens it. */
function DraftSetup({ pluginId, runId, onClose }: { pluginId: string; runId: string | undefined; onClose: () => void }) {
  const plugins = useQuery(orpc.plugins.list.queryOptions());
  const plugin = plugins.data?.find((p) => p.id === pluginId);
  return plugin ? <PluginSetupSheet plugin={plugin} runId={runId} onClose={onClose} /> : null;
}

/** Starts the sign-in of tool `id`: the page leaves for the server's, which comes back to conversation `runId`. */
export function useSignIn(id: string | undefined, runId: string | undefined, where: Where) {
  const { t } = useTranslation("tools");
  // The bar's button and the row in its list sign in to the same tool: both read its last attempt, so a refusal the
  // button met opens the row's client fields, and is said once.
  // oRPC's own key first: what a sign-in refreshes when it fails reads it (`query-client.ts`).
  const mutationKey = [...orpc.tools.authorize.mutationKey(), where, runId, id];
  const authorize = useMutation({ ...orpc.tools.authorize.mutationOptions(), mutationKey });
  const last = useMutationState({ filters: { mutationKey, exact: true }, select: (m) => m.state }).at(-1);
  /** The key of what stopped it, or undefined as the page leaves. */
  async function signIn(client?: { client: { clientId: string; clientSecret?: string } | null; reviewed?: string | undefined }): Promise<string | undefined> {
    if (!id) return;
    try {
      const { url } = await authorize.mutateAsync({ id, ...(runId ? { runId } : {}), ...client });
      window.location.assign(url);
    } catch (e) {
      return keyOf(e);
    }
  }
  const failed = last?.status === "error" ? last.error : undefined;
  return {
    signIn,
    error: failed && errorMessage(failed, t("sheet.connectFailed")),
    key: failed && keyOf(failed),
    busy: last?.status === "pending",
  };
}

const wantsClient = (key: string | null | undefined) => ["tools.fail.needsClient", "tools.fail.otherAuthServer"].includes(key ?? "");
const keyOf = (e: unknown) => (e as { data?: { key?: string } }).data?.key ?? "";

/**
 * A settings step's action: the person's own mailbox, the catalog's form (`inForm`), or else where a manager enters them, the line saying
 * so for anyone else.
 */
function ToolSettings({
  name,
  tool,
  runId,
  refused,
  ownMailbox,
  inForm,
}: Readonly<{ name: string; tool: Tool; runId: string | undefined; refused: string | undefined; ownMailbox: boolean; inForm: boolean }>) {
  const { t } = useTranslation("chat");
  const manages = useManages();
  const queryClient = useQueryClient();
  if (ownMailbox) return <OwnMailbox tool={tool} runId={runId} onSaved={() => void queryClient.invalidateQueries({ queryKey: orpc.tools.key() })} />;
  if (inForm)
    return (
      <>
        <CatalogSettings tool={tool} title={t("setup.settings", { tool: name })} refused={refused} runId={runId} onSaved={() => {}} />
        <p className="mt-2 text-muted">{t("setup.secret")}</p>
      </>
    );
  if (!manages) return <p>{t("setup.manager", { tool: name })}</p>;
  // A server with no declared fields (a plugin's): its headers are entered on its page.
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 basis-56">{t("setup.settings", { tool: name })}</p>
      <Button asChild size="sm" variant="outline">
        <Link to="/settings/tools" search={{ tool: tool.id }}>
          {t("setup.openTool")}
        </Link>
      </Button>
    </div>
  );
}

/** A tool's step and its action: a sign-in for any member, settings for a manager (the line saying so for anyone else). */
function ToolStep({ step, runId, where }: { step: Extract<Step, { toolId: string }>; runId: string | undefined; where: Where }) {
  const { t } = useTranslation(["chat", "tools"]);
  const read = useQuery(orpc.tools.get.queryOptions({ input: { id: step.toolId } }));
  const manages = useManages();
  const { signIn, error, key, busy } = useSignIn(step.toolId, runId, where);
  const [askClient, setAskClient] = useState(false);
  const catalog = useQuery(orpc.tools.catalog.queryOptions({ input: {} }));
  const queryClient = useQueryClient();
  const stored = useStored();
  // Listed again (a key added on its page, a server that answers now): the setup reads what it still needs.
  const retry = useMutation(orpc.tools.refresh.mutationOptions({ onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.tools.key() }) }));
  // A server that wants a client id its owner was given: its fields open, for a manager only, and stay open.
  if (!askClient && manages && wantsClient(key)) setAskClient(true);

  const text = useText();
  // The question asked before a first sign-in, with the client typed for it, if any.
  const button = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<{ client: TypedClient } | null>(null);
  function connect(client?: TypedClient) {
    if (read.data && neverConnected(read.data)) return setAsking({ client });
    void signIn(client === undefined ? undefined : { client, reviewed: read.data?.reviewed });
  }

  const tool = read.data;
  // Until the catalog is read, which form a tool gets isn't known.
  if (!tool || catalog.isPending) return null;
  // Signed in or set, and turned down since: a sign-in left half done, a key copied wrong or ended.
  const refused = step.refused && t(step.kind === "tool-sign-in" ? "setup.signInRefused" : "setup.keyRefused", { tool: step.name });
  // A catalog tool's form says it in place of the state it shows.
  const entry = catalog.data?.find((e) => e.id === tool.catalogId);
  // A tool of private mailboxes: each member connects their own here, as on its page.
  const ownMailbox = step.kind === "tool-settings" && step.own === true;
  const inForm = !ownMailbox && step.kind !== "tool-sign-in" && manages && entry?.kind === "http" && entry.settings.length > 0;
  // Nothing to enter here (a keyless server that refused its listing, such as Exa from an IPv6 address): why, and a way to try again.
  const listing = step.kind !== "tool-sign-in" && !inForm && !ownMailbox && tool.actionsError;
  return (
    <>
      {refused && !inForm && (
        <p role="status" className="mb-2 text-danger">
          {refused}
        </p>
      )}
      {listing && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p role="status" className="min-w-0 flex-1 basis-56 text-danger">
            {stored(listing)}
          </p>
          <Button type="button" size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate({ id: tool.id })}>
            {t("setup.retry")}
          </Button>
        </div>
      )}
      {step.kind === "tool-sign-in" ? (
        <>
          {/* One disconnected is shared again as it is signed in to: said before. */}
          {startsSharing(tool) && !neverConnected(tool) && !tool.askToSignIn && <p className="mb-2 text-muted">{t("tools:own.shareDialog.body")}</p>}
          <ToolSignIn
            key={tool.reviewed}
            name={step.name}
            status={tool.oauthStatus ?? "authorize"}
            clientId={tool.enteredClientId}
            busy={busy}
            askClient={askClient}
            ask={tool.askToSignIn && text(tool.askToSignIn)}
            onConnect={connect}
            opener={button}
          />
          {asking && (
            <ConnectDialog
              tool={tool}
              client={asking.client}
              runId={runId}
              opener={button}
              onNotStarted={(e) => manages && wantsClient(keyOf(e)) && setAskClient(true)}
              onClose={() => setAsking(null)}
            />
          )}
        </>
      ) : (
        <ToolSettings name={step.name} tool={tool} runId={runId} refused={refused} ownMailbox={ownMailbox} inForm={inForm} />
      )}
      {error && (
        <p role="alert" className="mt-2 text-danger">
          {error}
        </p>
      )}
    </>
  );
}
