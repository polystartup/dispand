import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { localTimezone } from "../agents/TriggerSheet.tsx";
import { AssistantChoice, AssistantSettings } from "../assistant/AssistantSettings.tsx";
import { WhoWillRead } from "../assistant/Sharing.tsx";
<<<<<<< HEAD
import { keyOf, pickedIn, useAgentChange } from "../chat/ChatMoved.tsx";
||||||| merged common ancestors
>>>>>>>>> Temporary merge branch 2
import { keyOf, useAgentChange } from "../chat/ChatMoved.tsx";
=======
import { keyOf, useAgentChange } from "../chat/ChatMoved.tsx";
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
import { ChatComposer } from "../chat/Composer.tsx";
import { QueuedMessages } from "../chat/QueuedMessages.tsx";
import { MessageNotSentError, type AppendMessage, type QuoteInfo } from "@assistant-ui/react";
import { heldAttachments, heldIdOf, type QueueActions, textOf, useRunThread } from "../../lib/assistant-runtime.ts";
import { nodesOf, type WorkflowDef } from "@dispand/domain/workflows/model";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Loader2 } from "lucide-react";
import type { TFunction } from "i18next";
import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { canReopen, type RunSnapshot } from "../../lib/run-state.ts";
import { refreshRun, useRunWatch } from "../../lib/run-watch.ts";
import { useSeenFailure } from "../../lib/seen-failure.ts";
import { useSharing } from "../../lib/sharing.ts";
import { StoppedWork } from "../chat/StoppedWork.tsx";
import { ChatThread, turnActionKey, useConsultsQuestion } from "../chat/Thread.tsx";
import { useStored } from "@/lib/message";
import type { ChatSession } from "../../lib/chat-sessions.tsx";
import { useChatSessions } from "../../lib/chat-sessions-context.ts";

type Step = RunSnapshot["steps"][number];

/** What the server answers a message for a chat that is over: an ended chat, or one retention emptied. */
const CLOSED = new Set(["engine.chatOver", "engine.chatRemoved"]);

/**
 * Whether the server refused a send because the chat is over. Its page reads it again: it may have
 * been emptied while it was open, and then says so where its messages were.
 */
function closedBy(err: unknown, runId: string | null | undefined): boolean {
  const closed = CLOSED.has(keyOf(err) ?? "");
  // A failed read leaves the page as it was: the refusal is already shown.
  if (closed && runId) refreshRun(runId).catch(() => {});
  return closed;
}

const conflict = (err: unknown) => (err as { code?: string }).code === "CONFLICT";

/**
 * Whether the chat takes a message: a new one, or one going or that may continue. Never once
 * retention removed its content, whatever its steps were left as.
 */
function takesMessages(run: RunSnapshot | null, runId: string | null | undefined, chatStep: Step | undefined) {
  if (run?.run.contentRemovedAt) return false;
  return !runId || !run || canReopen(run) || (!!chatStep && ["running", "waiting", "pending"].includes(chatStep.status));
}

/** The passage the message quotes. */
const quoteOf = (message: AppendMessage) => message.metadata?.custom.quote as QuoteInfo | undefined;

/** The message's words, then the passage it quotes. */
function wordsOf(message: AppendMessage, text: string) {
  const quote = quoteOf(message);
  if (!quote) return text;
  const lines = quote.text.split("\n").map((line) => `> ${line}`);
  return `${text}\n\n${lines.join("\n")}`;
}

/** The skill picked for the message, while its words still start with it. */
function skillOf(message: AppendMessage, text: string) {
  const chosen = message.runConfig?.custom?.skill as { name: string; skillId?: string } | undefined;
  return chosen && text.split(/\s/, 1)[0] === `/${chosen.name}` ? chosen.skillId : undefined;
}

/** What Stem offers to start with, in an empty conversation. */
const starters = (t: TFunction<"chat">) => [
  { title: t("starterAgent"), prompt: t("starterAgentPrompt") },
  { title: t("starterReview"), prompt: t("starterReviewPrompt") },
];

/** Keeps unsent choices with the draft; established conversations read their saved step settings. */
function useConversationPicker(
  runId: string | null,
  chatStep: Step | undefined,
  pickerAgentId: string | undefined,
  onPickAgent: ((id?: string) => void) | undefined,
  disabled: boolean,
) {
  const [draftSelection, setDraftSelection] = useState<ChatSelection>();
  const queryClient = useQueryClient();
  const changeSelection = useMutation(
    orpc.runs.setChatSelection.mutationOptions({
      onSuccess: (_result, { runId }) => {
        void queryClient.invalidateQueries({ queryKey: orpc.assistantCommands.key({ input: { runId } }) });
        return refreshRun(runId);
      },
    }),
  );
  const selection = runId ? (chatStep?.chatSelection ?? draftSelection) : draftSelection;
  const picker = pickerAgentId && onPickAgent && (
    <AssistantSettings
      agentId={pickerAgentId}
      onPickAgent={onPickAgent}
      selection={selection}
      disabled={
        disabled ||
        !!(
          runId &&
          (!chatStep || (chatStep.status === "running" && chatStep.turnStatus !== "idle") || chatStep.status === "pending" || chatStep.status === "waiting")
        )
      }
      saving={changeSelection.isPending}
      error={changeSelection.error?.message}
      onChange={(next) => {
        if (runId) changeSelection.mutate({ runId, chatSelection: next });
        else setDraftSelection(next);
      }}
    />
  );
  return { draftSelection, selection, picker, saving: changeSelection.isPending };
}

function useChatDefinition(workflowId: string | undefined, runId: string | null, run: RunSnapshot["run"] | undefined, readOnly: boolean) {
  const version = run?.version;
  // Opened by its run alone, the conversation may be a workflow's: its run says so.
  const flowId = workflowId ?? run?.workflowId ?? undefined;
  const versionDef = useQuery({
    ...orpc.workflows.get.queryOptions({ input: { id: flowId ?? "", version: version ?? 0 } }),
    enabled: !!flowId && version !== undefined,
    staleTime: Infinity,
  }).data?.def;
  const jobDef = useQuery({
    ...orpc.jobs.def.queryOptions({ input: { runId: runId ?? "" } }),
    enabled: !flowId && !!runId && (!readOnly || !!run),
    staleTime: Infinity,
  }).data;
  return flowId ? versionDef : jobDef;
}

/** The chat's agent: its harness, and whether its chats take skill commands (`configure`): null when they don't, undefined when not asked. */
function useChatAgent(agentId: string | undefined, commands: boolean) {
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: !!agentId });
  const agent = agents.data?.find((a) => a.id === agentId);
  return { harnessId: agent?.harnessId, commandsAgentId: commands ? (agent?.bundles.includes("configure") ? agent.id : null) : undefined };
}

/** Why the reader can't write in the conversation, for another reason than its being over. Null when nothing else keeps them from it. */
function useLock(readOnly: boolean, person: string | null | undefined, run: RunSnapshot["run"] | undefined, over: boolean) {
  const { t } = useTranslation(["chat", "runs"]);
  if (person === null) return t("personLeft");
  // The run's own form of it, "Quill (Deleted)" (`deletedAgent`): here the sentence says it.
  if (run?.deletedAgentName) return t("agentDeleted", { agent: run.deletedAgentName.replace(/ \(Deleted\)$/, "") });
  if (over) return null;
  if (person !== undefined) return t("onlyPerson", { name: person });
  return readOnly ? t("runs:page.readOnly") : null;
}

/** Whom these questions wait for when none is the reader's to answer: their name if it is one member, else null. */
function useWaitsFor(pending: { waitsFor?: string | null }[]): string | null | undefined {
  const theirs = pending.length > 0 && pending.every((q) => q.waitsFor !== undefined);
  const [id, ...others] = theirs ? new Set(pending.map((q) => q.waitsFor)) : [];
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!id && others.length === 0 });
  if (!theirs) return undefined;
  return (others.length === 0 && people.data?.find((p) => p.id === id)?.name) || null;
}

/** Starts the conversation of a first message: a Job from the agent's chat trigger, or a workflow's run. */
function startConversation(
  { triggerId, workflowId }: { triggerId?: string; workflowId?: string },
  { skillId, chatSelection, changeSeen }: { skillId?: string; chatSelection?: ChatSelection; changeSeen: string | null },
) {
  const selection = chatSelection ? { chatSelection } : {};
  return triggerId
    ? api.jobs.start({ triggerId, timezone: localTimezone(), changeSeen, ...(skillId ? { skillId } : {}), ...selection })
    : api.runs.start({ workflowId: workflowId ?? "", ...selection });
}

<<<<<<< HEAD
type ThreadComposer = ReturnType<typeof useRunThread>["thread"]["composer"];

/** Keeps the owner's words: back in the composer, after what it holds. */
function giveBack(composer: ThreadComposer, words: string) {
  composer.setText([composer.getState().text, words].filter((text) => text.trim()).join("\n\n"));
}

/** A message the queue didn't take: its words, its files and the passage it quotes, in its words once a newer one is quoted. */
function giveBackMessage(composer: ThreadComposer, message: AppendMessage) {
  const newer = !!composer.getState().quote;
  giveBack(composer, newer ? wordsOf(message, textOf(message)) : textOf(message));
  if (!newer) composer.setQuote(quoteOf(message));
  for (const file of message.attachments ?? []) {
    const { type, name, contentType, content } = file;
    void composer.addAttachment({ id: heldIdOf(file), type, name, contentType, content });
  }
}

||||||| merged common ancestors
/** Mounted until sign-out: background operations remain attached to their original composer. */
export function ChatSessionHost({ session }: { session: ChatSession }) {
  const sessions = useChatSessions();
  const { workflowId, triggerId, runId, onRunStarted, onNewConversation, welcome, firstMeeting, composerTools, assistantAgentId, pickerAgentId, onPickAgent } =
    useSyncExternalStore(session.subscribe, session.getOptions, session.getOptions);
  const active = useSyncExternalStore(session.subscribe, session.getActive, session.getActive);
  const { state: run, interrupted, unavailable } = useRunWatch(active ? runId : null);
  const runDef = useChatDefinition(workflowId, active ? runId : null, run?.run.version);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | { closed: true } | null>(null);
  const [sending, setSending] = useState(false);
  const stopFilter = { mutationKey: turnActionKey(runId, "stop") };
  const proposalFilter = { mutationKey: turnActionKey(runId, "proposal") };
  const stopping = useIsMutating(stopFilter) > 0;
  const deciding = useIsMutating(proposalFilter) > 0;
  const interrupt = useMutation({
||||||||| 1b7be07d1
/** Mounted until sign-out: background operations remain attached to their original composer. */
export function ChatSessionHost({ session }: { session: ChatSession }) {
  const sessions = useChatSessions();
  const { workflowId, start, runId, onRunStarted, onNewConversation, welcome, firstMeeting, composerTools, assistantAgentId, pickerAgentId, onPickAgent } =
    useSyncExternalStore(session.subscribe, session.getOptions, session.getOptions);
  const active = useSyncExternalStore(session.subscribe, session.getActive, session.getActive);
  const { state: run, interrupted, unavailable } = useRunWatch(active ? runId : null);
  const runDef = useChatDefinition(workflowId, active ? runId : null, run?.run.version);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | { closed: true } | null>(null);
  const [sending, setSending] = useState(false);
  const stopFilter = { mutationKey: turnActionKey(runId, "stop") };
  const proposalFilter = { mutationKey: turnActionKey(runId, "proposal") };
  const stopping = useIsMutating(stopFilter) > 0;
  const deciding = useIsMutating(proposalFilter) > 0;
  const interrupt = useMutation({
=========
=======
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
/** What the conversation waits for before its next message, and whom when that isn't the reader. */
function useWaiting(run: RunSnapshot | null, chatStep: Step | undefined) {
  const pending = run?.questions.filter((q) => q.stepRunId === chatStep?.id && q.status === "pending") ?? [];
  const waiting: "question" | "proposal" | undefined = pending.some((q) => !q.proposalId || !q.proposal) ? "question" : pending.length ? "proposal" : undefined;
  const others = useWaitsFor(pending);
  // A consult waits for its agent, but for the reader once that agent asks them: its line above opens the question.
  const asksReader = useConsultsQuestion(pending.filter((q) => q.payload.kind === "consult").map((q) => q.id));
  return { pending, waiting, waitsFor: asksReader ? undefined : others };
}

function useInterrupt(stopFilter: { mutationKey: ReturnType<typeof turnActionKey> }) {
  return useMutation({
    mutationFn: (input: Parameters<typeof api.runs.interruptChat>[0]) => api.runs.interruptChat(input),
    ...stopFilter,
    networkMode: "always",
    onSuccess: async (result, input) => {
      if (result.outcome === "stale") await refreshRun(input.runId);
    },
  });
}

/** The files held for the message being written: `holding` while one is on its way. */
function useHeldFiles(session: ChatSession, setError: (error: string) => void) {
  const { t } = useTranslation("chat");
  const sessions = useChatSessions();
  const [holding, setHolding] = useState(0);
  const hold = useCallback(
    async (file: File) => {
      sessions.begin(session);
      setHolding((n) => n + 1);
      try {
        return await api.files.hold({ file });
      } catch (err) {
        setError(err instanceof Error ? err.message : t("attachFailed"));
        throw err;
      } finally {
        setHolding((n) => n - 1);
        sessions.settle(session);
      }
    },
    [t, sessions, session, setError],
  );
  return { holding, hold, attachments: useMemo(() => heldAttachments(hold), [hold]) };
}

/** Mounted until sign-out: background operations remain attached to their original composer. */
export function ChatSessionHost({ session }: { session: ChatSession }) {
  const sessions = useChatSessions();
  const {
    workflowId,
    triggerId,
    runId,
    onRunStarted,
    onNewConversation,
    welcome,
    firstMeeting,
    composerTools,
    assistantAgentId,
    pickerAgentId,
    onPickAgent,
    readOnly,
  } = useSyncExternalStore(session.subscribe, session.getOptions, session.getOptions);
  const active = useSyncExternalStore(session.subscribe, session.getActive, session.getActive);
  const { state: run, interrupted, unavailable } = useRunWatch(active ? runId : null);
  const runDef = useChatDefinition(workflowId, active ? runId : null, run?.run, readOnly !== undefined);
<<<<<<< HEAD
  // Without a trigger, it is a workflow's: it takes no skill command.
||||||| merged common ancestors
  // `start` makes an agent's Job: a workflow's chat takes no skill command.
  const { harnessId, commandsAgentId } = useChatAgent(pickerAgentId, !!start);
=======
  // A workflow's chat, which has no trigger, takes no skill command.
>>>>>>> 246d7da0ad1c163466cb02f74e7cc9387f0c7edc
  const { harnessId, commandsAgentId } = useChatAgent(pickerAgentId, !!triggerId);
  const { conversation, lost, isPrivate } = useSharing(active ? runId : null);
  // Whose conversation it is, when not the reader's: their name, null once they left.
  const person = conversation && !conversation.mine ? conversation.person : undefined;
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | { closed: true } | null>(null);
  const [sending, setSending] = useState(false);
  const stopFilter = { mutationKey: turnActionKey(runId, "stop") };
  const proposalFilter = { mutationKey: turnActionKey(runId, "proposal") };
  const stopping = useIsMutating(stopFilter) > 0;
  const deciding = useIsMutating(proposalFilter) > 0;
  const interrupt = useInterrupt(stopFilter);
  const { t } = useTranslation("chat");
  const { holding, hold, attachments } = useHeldFiles(session, setError);
  const chatField = runDef?.trigger.field.type === "chat" ? runDef.trigger.field.id : undefined;
  const chatStep = run?.steps.find((s) => s.interactive) ?? run?.steps.find((s) => s.nodeId === (run.run.continuationNodeId ?? chatField));
  const over = unavailable || !takesMessages(run, runId, chatStep);
  const locked = useLock(readOnly !== undefined, person, run?.run, over);
  const open = !over && !locked;
  const { pending, waiting, waitsFor } = useWaiting(run, chatStep);
  const steering = chatStep?.turnStatus === "running" && chatStep.turnId ? chatStep.steering : null;
  const canSteer = !pending.some((q) => q.proposalId) && !(waiting && steering?.interruptsTools);
  const { draftSelection, selection, picker, saving } = useConversationPicker(
    runId,
    chatStep,
    pickerAgentId,
    onPickAgent,
    !open || sending || stopping || deciding || !!waiting,
  );
  const { change, held, seen, holds } = useAgentChange(
    // Without a trigger, it is a workflow's: it reads no conversation the person had with the agent.
    { runId, agentId: triggerId && pickerAgentId, triggerId, harnessId: draftSelection?.harnessId },
    { enabled: active && open, messages: run?.messages.length ?? 0, status: chatStep?.status, picked: pickedIn(chatStep) },
  );
  const canSend = !saving && active && (!runId || !!run) && open && !waiting && !deciding;
  const canStop =
    active && open && chatStep?.turnStatus === "running" && ["running", "waiting"].includes(chatStep.status) && chatStep.interruptible && !!chatStep.turnId;

  async function stop() {
    if (!canStop || !runId || !chatStep?.turnId || sending || queryClient.isMutating(stopFilter) || queryClient.isMutating(proposalFilter)) return;
    sessions.begin(session);
    setError(null);
    try {
      const result = await interrupt.mutateAsync({ runId, turnId: chatStep.turnId });
      if (result.outcome === "failed") setError(t("stopFailed"));
    } catch {
      setError(t("stopFailed"));
    } finally {
      sessions.settle(session);
    }
  }

  async function send(message: AppendMessage) {
    const text = textOf(message).trim();
    if (!text || sending || queryClient.isMutating(stopFilter) || queryClient.isMutating(proposalFilter) || !canSend)
      throw new MessageNotSentError(t("sendFailed"));
    sessions.begin(session);
    const skillId = skillOf(message, text);
    setSending(true);
    setError(null);
    const changeSeen = seen();
    let id = runId;
    try {
      if (!id) {
        id = (await startConversation({ triggerId, workflowId }, { skillId, chatSelection: draftSelection, changeSeen })).runId;
        if (!sessions.alive) throw new MessageNotSentError(t("sendFailed"));
        sessions.started(session, id);
        if (session.active) onRunStarted(id);
        void queryClient.invalidateQueries({ queryKey: orpc.runs.list.key() });
      }
      const attachmentIds = message.attachments?.map(heldIdOf) ?? [];
      await api.runs.sendChat({
        runId: id,
        text: wordsOf(message, text),
        // One just started too: a change since then that reaches it holds its first message, which goes to this same run once sent again.
        changeSeen,
        ...(canReopen(run) ? { continueChat: true } : {}),
        ...(skillId ? { skillId } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
      });
      void queryClient.invalidateQueries({ queryKey: orpc.runs.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.runs.conversations.key() });
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("sendFailed");
      // Changed since the page last asked: its line appears, and says that the message waits.
      if (!(await holds(err, id))) setError(closedBy(err, runId) ? { closed: true } : reason);
      // The library returns the submitted draft, including files and quote, without losing newer typing.
      throw new MessageNotSentError(reason);
    } finally {
      setSending(false);
      sessions.settle(session);
    }
  }

  const queue: QueueActions | undefined = runId
    ? {
        // Sent while a turn runs: the server queues it. The library cleared the draft already, so a failure gives it back whole.
        send: (message) => void send(message).catch(() => giveBackMessage(runtime.thread.composer, message)),
        // Refused when the turn ended or the message went first: it stays queued, or is sent already.
        steer: (queuedId) =>
          void api.runs.steerQueued({ runId, queuedId }).catch((err: unknown) => setError(conflict(err) ? t("steerLate") : t("steerFailed"))),
        edit: (queuedId, text) => void editQueued(queuedId, text),
        remove: (queuedId) =>
          void api.runs.removeQueued({ runId, queuedId }).catch((err: unknown) => setError(conflict(err) ? t("queuedGone") : t("queuedRemoveFailed"))),
      }
    : undefined;

  async function editQueued(queuedId: string, text: string): Promise<boolean> {
    if (!runId) return false;
    setError(null);
    try {
      await api.runs.editQueued({ runId, queuedId, text });
      return true;
    } catch (err) {
      // Sent before the edit landed: the edit isn't lost, it waits in the composer.
      if (conflict(err)) {
        giveBack(runtime.thread.composer, text);
        setError(t("queuedSentBeforeEdit"));
      } else setError(t("queuedEditFailed"));
      return false;
    }
  }

  const runtime = useRunThread({
    run,
    chatStepId: chatStep?.id,
    canSend: canSend && !sending && !stopping && holding === 0,
    onSend: send,
    onCancel: canStop ? stop : undefined,
    attachments,
    queue,
    suggestions: assistantAgentId ? starters(t) : [],
  });
  const view = (
    <div className="flex min-h-0 flex-1 flex-col">
      <p role="status" className="mx-auto w-full max-w-3xl shrink-0 px-4 py-2 text-[13px] text-muted empty:py-0">
        {unavailable ? t("unavailable") : interrupted ? t("reconnecting") : null}
      </p>
      <ChatThread
        runtime={runtime}
        run={run}
        chatStepId={chatStep?.id}
        canSend={canSend && !sending && holding === 0}
        canDraft={open && waiting !== "question"}
        person={person}
        onSend={send}
        onAttach={hold}
        welcome={welcome}
        changed={open ? change : null}
        held={held}
        firstMeeting={firstMeeting}
        starterPrompts={!!assistantAgentId}
        whoWillRead={readOnly === undefined && (!runId || isPrivate) && <WhoWillRead harnessId={selection?.harnessId ?? harnessId} />}
        centeredWelcome={!!composerTools || !!assistantAgentId}
        composer={
          <ChatComposer
            runId={runId}
            firstMeeting={firstMeeting}
            commandsAgentId={commandsAgentId}
            draftHarnessId={draftSelection?.harnessId}
            tools={
              readOnly === undefined ? (
                (composerTools ?? picker)
              ) : (
                <AssistantChoice agentId={pickerAgentId} name={readOnly} selection={chatStep?.chatSelection} />
              )
            }
            open={open}
            over={over}
            locked={locked}
            shared={!lost && conversation?.shared}
            waiting={waiting}
            waitsFor={waitsFor}
            busy={sending || stopping || deciding}
            error={typeof error === "string" ? error : error && !open ? t("over") : null}
            queued={<QueuedMessages queued={new Map((run?.queue ?? []).map((q) => [q.id, q]))} onEdit={editQueued} steering={canSteer ? steering : null} />}
            showNewConversation={!!picker}
            onNewConversation={
              onNewConversation
                ? () => {
                    sessions.newConversation(session.surfaceKey);
                    onNewConversation();
                  }
                : undefined
            }
          />
        }
      >
        <AfterChat run={run} chatStepId={chatStep?.id} def={runDef} theirs={person !== undefined} locked={!!locked} />
      </ChatThread>
    </div>
  );
  useLayoutEffect(() => {
    session.publish(view);
  });
  return null;
}

/** Under the messages: why the conversation stopped, or the steps that follow it. */
function AfterChat({
  run,
  chatStepId,
  def,
  theirs,
  locked,
}: {
  run: RunSnapshot | null;
  chatStepId: string | undefined;
  def: WorkflowDef | undefined;
  /** It is someone else's: what to do next is theirs to read. */
  theirs: boolean;
  locked: boolean;
}) {
  const { t } = useTranslation("chat");
  const stored = useStored();
  const chatStep = run?.steps.find((s) => s.id === chatStepId);
  const followUps = run?.steps.filter((s) => s.id !== chatStepId) ?? [];
  // Shown failed in the open chat (only an active session watches its run): its person has seen it.
  useSeenFailure(!theirs && run?.run.status === "failed" ? run.run.id : null);
  const goesOn = !locked && canReopen(run);
  return (
    <>
      {chatStep?.status === "failed" && (
        <p role="alert" className="mt-3 px-1 text-[13px] text-danger">
          {goesOn
            ? t("retryChat", { error: stored(chatStep.error ?? run?.run.error) ?? t("stoppedAgent") })
            : (chatStep.error ?? run?.run.error)
              ? t("stopped", { error: stored(chatStep.error ?? run?.run.error) })
              : // Retention removed why with the rest of the content: no reason is made up in its place.
                t(run?.run.contentRemovedAt ? "stoppedRemoved" : "stoppedAgent")}
        </p>
      )}
      {chatStep?.status === "succeeded" && run && <Progress run={run} steps={followUps} def={def} theirs={theirs} />}
      {run && (chatStep?.status === "failed" || run.run.status === "failed") && (
        <StoppedWork run={run} def={def} next={theirs ? null : goesOn ? "sendMessage" : "startAnew"} />
      )}
    </>
  );
}

/** After the confirmation: the steps that follow, with their results. */
function Progress({ run, steps, def, theirs }: { run: RunSnapshot; steps: Step[]; def: WorkflowDef | undefined; theirs: boolean }) {
  const { t } = useTranslation("chat");
  const stored = useStored();
  const names = new Map(def ? nodesOf(def).map((n) => [n.id, n.name]) : []);
  return (
    <section aria-label={t("progress")} className="mt-4 flex flex-col gap-2 rounded-2xl bg-hover p-3">
      {steps.map((s) => (
        <div key={s.id} className="rounded-xl bg-surface px-3 py-2.5">
          <div className="flex items-center gap-2">
            <StepIcon status={s.status} />
            <p className="flex-1 text-[14px] font-medium">{names.get(s.nodeId) ?? t("step")}</p>
            <span className="text-[12px] text-muted">{theirs && s.status === "waiting" ? t("waitsForOther") : t(`stepStatus.${s.status}`)}</span>
          </div>
          {s.status === "succeeded" && s.outputs && <Outputs outputs={s.outputs} />}
          {s.error && <p className="mt-1 text-[13px] text-danger">{stored(s.error)}</p>}
        </div>
      ))}
      <p className="px-1 pt-1 text-[13px] text-muted" role="status">
        {run.run.status === "succeeded"
          ? t("allDone")
          : run.run.status === "failed"
            ? run.run.error
              ? t("runStopped", { error: stored(run.run.error) })
              : t("runStoppedStep")
            : t("runRunning")}
      </p>
    </section>
  );
}

function Outputs({ outputs }: { outputs: Record<string, string> }) {
  const entries = Object.entries(outputs);
  if (entries.length === 1 && entries[0]![0] === "result") {
    return <p className="mt-1.5 whitespace-pre-wrap text-[14px] text-fg">{entries[0]![1]}</p>;
  }
  return (
    <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="whitespace-pre-wrap">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function StepIcon({ status }: { status: Step["status"] }) {
  if (status === "succeeded") return <Check size={15} className="text-success" aria-hidden />;
  if (status === "failed") return <CircleAlert size={15} className="text-danger" aria-hidden />;
  if (status === "pending" || status === "skipped") return <span aria-hidden className="mx-[3px] size-2 rounded-full bg-faint" />;
  return <Loader2 size={15} className="animate-spin text-accent" aria-hidden />;
}
