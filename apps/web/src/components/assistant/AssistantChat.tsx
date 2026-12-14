import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, LockKeyhole, Maximize2, Minimize2, MoreHorizontal, MessageSquarePlus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate } from "@tanstack/react-router";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { api, orpc } from "../../lib/api.ts";
import { localTimezone } from "../agents/TriggerSheet.tsx";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { CloudConnect } from "../settings/CloudConnect.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { useChatSelection, useChatSessions } from "../../lib/chat-sessions.tsx";
import { ChatPanel } from "../widgets/ChatPanel.tsx";
// This page always shows a chat: its code arrives with the page, not one request after it.
import "../widgets/ChatSessionHost.tsx";
import { ReviewSwitch } from "./ReviewSwitch.tsx";
import { StemGreeting } from "./StemGreeting.tsx";

import { NEW_CONVERSATION } from "../../lib/chat-sessions-context.ts";

type Props = {
  /** The conversation the URL names: absent, the latest; `NEW_CONVERSATION`, a new one. */
  run: string | undefined;
  agent?: string;
  trigger?: string;
  onTarget?: (agent?: string, trigger?: string) => void;
  /** Opens a conversation (absent: the latest), by putting it in the URL. */
  onOpen: (run: string | undefined, options?: { replace?: boolean; trigger?: string }) => void;
};

/** Chat targets come from the same workspace-scoped lists used in the agent editor. */
export function AssistantChat({ run, onOpen, agent, trigger, onTarget }: Props) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const assistantName = t("messages:agent.assistant.name");
  const assistant = useQuery(orpc.agents.assistant.queryOptions());
  const agents = useQuery(orpc.agents.list.queryOptions());
  const selected = agents.data?.find((item) => item.id === agent && !item.builtIn);
  const triggers = useQuery({ ...orpc.triggers.list.queryOptions({ input: { agentId: agent ?? "" } }), enabled: !!selected });
  const chats = triggers.data?.filter((item) => item.enabled && item.config.kind === "manual" && item.config.placement === "chat");
  const chat = trigger ? chats?.find((item) => item.id === trigger) : chats?.[0];
  const stemId = assistant.data?.agentId;
  const target = agent ?? stemId;
  // Anyone who may start the agent's Jobs may talk to it: without a chat trigger that is on, the server makes one.
  // Pending until the list shows the chat it gave, so one open is asked at a time; a failure is shown, not retried.
  const opening = useMutation(
    orpc.agents.chat.mutationOptions({
      onSuccess: async (_, { agentId }) => {
        // A read that didn't load fails the open: it would otherwise still lack the chat and ask again.
        if ((await (agentId === stemId ? assistant : triggers).refetch()).isError) throw new Error("agents.chat");
      },
    }),
  );
  // Stem was started on this page: its chat takes over from the first run.
  const [justMet, setJustMet] = useState(false);
  const lacksChat = agent ? !!selected && !trigger && chats?.length === 0 : assistant.data?.triggerId === null;
  const openFailed = opening.isError && opening.variables?.agentId === target;
  useEffect(() => {
    if (lacksChat && !opening.isPending && !openFailed) opening.mutate({ agentId: target! });
  }, [lacksChat, target, opening, openFailed]);
  const agentPicker = (
    <div className="flex min-w-0 max-w-full items-center gap-2 text-[13px] text-muted">
      <select
        aria-label={t("chooseAgent")}
        className="min-w-0 max-w-full cursor-pointer rounded bg-surface py-1 text-fg"
        value={agent ?? ""}
        onChange={(e) => onTarget?.(e.target.value || undefined)}
      >
        {agent && !selected && <option value={agent}>{t("chooseAgent")}</option>}
        <option value="">{assistantName}</option>
        {agents.data
          ?.filter((item) => !item.builtIn)
          .map((item) => (
            <option key={item.id} value={item.id}>
              {qualifiedName(item.plugin?.name ?? null, item.name)}
            </option>
          ))}
      </select>
      {agents.isError && <span role="alert">{t("agentsFailed")}</span>}
    </div>
  );
  const triggerPicker = selected && chats && (chats.length > 1 || (!chat && chats.length > 0)) && (
    <select
      aria-label={t("chatTrigger")}
      className="min-w-0 max-w-full rounded bg-surface py-1"
      value={chat?.id ?? ""}
      onChange={(e) => onTarget?.(agent, e.target.value)}
    >
      {!chat && <option value="">{t("chatTrigger")}</option>}
      {chats.map((item) => (
        <option key={item.id} value={item.id}>
          {item.name}
        </option>
      ))}
    </select>
  );
  if (agent && selected && chat)
    return (
      <Conversation
        key={chat.id}
        agentId={selected.id}
        triggerId={chat.id}
        assistantName={qualifiedName(selected.plugin?.name ?? null, selected.name)}
        agentPicker={agentPicker}
        triggerPicker={triggerPicker}
        onPickAgent={onTarget}
        run={run}
        onOpen={(id, options) => onOpen(id, { ...options, trigger: chat.id })}
      />
    );
  if (!agent && assistant.data?.triggerId)
    return (
      <Conversation
        key={assistant.data.triggerId}
        agentId={assistant.data.agentId}
        triggerId={assistant.data.triggerId}
        reviewTriggerId={assistant.data.reviewTriggerId}
        stem
        justMet={justMet}
        assistantName={assistantName}
        agentPicker={agentPicker}
        onPickAgent={onTarget}
        run={run}
        onOpen={onOpen}
      />
    );
  if (!agent && assistant.data === null && !assistant.error)
    return <FirstRun agentPicker={agents.data?.some((item) => !item.builtIn) && agentPicker} onStart={() => setJustMet(true)} />;
  return (
    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
      {agentPicker}
      {triggerPicker}
      {(agent ? agents.error || triggers.error : assistant.error) || openFailed ? (
        <p role="alert">{t("loadFailed", { assistant: selected ? qualifiedName(selected.plugin?.name ?? null, selected.name) : assistantName })}</p>
      ) : agent && agents.data && (!selected || (chats && !chat && !lacksChat)) ? (
        <div className="space-y-2">
          <p role="status">{t("chatUnavailable")}</p>
          {selected && (
            <Link className="text-sm underline" to="/settings/agents/$id" params={{ id: selected.id }} search={{ tab: "triggers" }}>
              {t("manageTriggers")}
            </Link>
          )}
        </div>
      ) : (
        <p>{t("common:loading")}</p>
      )}
    </div>
  );
}

function Conversation({
  triggerId,
  agentId,
  reviewTriggerId,
  stem,
  justMet,
  assistantName,
  agentPicker,
  triggerPicker,
  onPickAgent,
  run,
  onOpen,
}: {
  triggerId: string;
  agentId: string;
  reviewTriggerId?: string | null;
  stem?: boolean;
  justMet?: boolean;
  assistantName: string;
  agentPicker: ReactNode;
  triggerPicker?: ReactNode;
  onPickAgent?: (id?: string) => void;
} & Pick<Props, "run" | "onOpen">) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const jobs = useQuery(orpc.runs.list.queryOptions({ input: { triggerId, kind: "chat" } }));
  const surfaceKey = `assistant:${triggerId}`;
  const [chosen, setChosen] = useChatSelection(surfaceKey);
  const sessions = useChatSessions();
  const selected = run === undefined ? chosen : run === NEW_CONVERSATION ? null : run;
  const runId = selected === undefined ? (jobs.data?.[0]?.id ?? null) : selected;
  const [startedHere, setStartedHere] = useState<string>();
  // A bookmark can outlive the first page of history. Confirm its trigger before attaching a composer.
  const unlisted = !!runId && runId !== startedHere && !!jobs.data && !jobs.data.some((job) => job.id === runId);
  const definition = useQuery({ ...orpc.jobs.def.queryOptions({ input: { runId: runId ?? "" } }), enabled: unlisted, staleTime: Infinity });
  const field = definition.data?.trigger.field;
  const matches = !unlisted || (field?.type === "chat" && field.id === triggerId && field.agentId === agentId);
  useEffect(() => {
    if (jobs.data && matches) setChosen(runId);
  }, [jobs.data, matches, runId, setChosen]);
  const [settings, setSettings] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setExpanded(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded]);
  if (jobs.error && !jobs.data)
    return (
      <div>
        {agentPicker}
        <p role="alert">{t("conversationsFailed", { assistant: assistantName })}</p>
      </div>
    );
  if (!jobs.data && justMet)
    return (
      <FirstMeeting title={assistantName}>
        <Starting assistantName={assistantName} />
      </FirstMeeting>
    );
  if (!jobs.data || (unlisted && definition.isPending)) return <p>{t("common:loading")}</p>;
  // Started in another chat, such as one deleted since: still readable, on its run's page.
  if (!matches && definition.data) return <Navigate to="/settings/workflows/runs/$runId" params={{ runId }} replace />;
  if (!matches)
    return (
      <div className="space-y-3 p-4">
        {agentPicker}
        <p role="alert">{t("chatUnavailable")}</p>
        <Button onClick={() => onOpen(NEW_CONVERSATION)}>{t("newConversation")}</Button>
      </div>
    );
  const title = jobs.data.find((job) => job.id === runId)?.title ?? t("newChat");
  const open = (id: string) => {
    if (id === NEW_CONVERSATION) sessions.newConversation(surfaceKey);
    onOpen(id);
  };
  return (
    <div className={expanded ? "fixed inset-0 z-40 flex h-dvh flex-col bg-surface" : "flex min-h-0 flex-1 flex-col bg-surface"}>
      <header className={`relative flex min-h-16 shrink-0 items-center gap-1 px-3 sm:gap-2 ${expanded ? "spectrum-header" : "border-b border-line"}`}>
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h1 className="truncate text-sm font-semibold min-[521px]:text-base" title={title}>
            {title}
          </h1>
          <span className="text-[13px] text-muted">{t(stem ? "privateChat" : "sharedChat")}</span>
          {triggerPicker}
        </div>
        <Button variant="ghost" size="icon" aria-label={t("newConversation")} onClick={() => open(NEW_CONVERSATION)}>
          <MessageSquarePlus aria-hidden />
        </Button>
        {stem && (
          <Button variant="ghost" size="icon" aria-label={t("options", { assistant: assistantName })} onClick={() => setSettings(true)}>
            <MoreHorizontal aria-hidden />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label={expanded ? t("exitFullPage") : t("fullPage")}
          aria-pressed={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
        </Button>
      </header>
      {settings && (
        <Sheet open onOpenChange={setSettings}>
          <SheetContent className="bg-surface">
            <SheetHeader>
              <SheetTitle>{t("options", { assistant: assistantName })}</SheetTitle>
              <SheetDescription>{t("optionsText", { assistant: assistantName })}</SheetDescription>
            </SheetHeader>
            <div className="p-4">{reviewTriggerId && <ReviewSwitch triggerId={reviewTriggerId} />}</div>
          </SheetContent>
        </Sheet>
      )}
      <section aria-label={t("chat", { assistant: assistantName })} className="flex min-h-0 flex-1 flex-col">
        <ChatPanel
          surfaceKey={surfaceKey}
          assistantAgentId={stem ? agentId : undefined}
          pickerAgentId={agentId}
          onPickAgent={onPickAgent}
          start={(skillId, chatSelection) =>
            api.jobs.start({ triggerId, timezone: localTimezone(), ...(skillId ? { skillId } : {}), ...(chatSelection ? { chatSelection } : {}) })
          }
          runId={runId}
          onRunStarted={(id) => {
            setStartedHere(id);
            onOpen(id, { replace: true });
          }}
          welcome={stem ? t("welcome") : undefined}
          firstMeeting={justMet && jobs.data.length === 0}
        />
      </section>
    </div>
  );
}

/** The page before Stem's chat, laid out as that chat: its header, the greeting, and in the composer's place what is still missing. */
function FirstMeeting({ title, actions, greeting, children }: { title: string; actions?: ReactNode; greeting?: ReactNode; children?: ReactNode }) {
  const { t } = useTranslation("assistant");
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <header className="flex min-h-16 shrink-0 items-center justify-between gap-3 border-b border-line px-3">
        <div>
          <h1 className="text-sm font-semibold min-[521px]:text-base">{title}</h1>
          <span className="text-[13px] text-muted">{t("privateChat")}</span>
        </div>
        {actions}
      </header>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto px-4 py-6">
        {greeting ?? <StemGreeting folded />}
        <div className="mt-7 flex min-h-37 w-full max-w-xl flex-col items-center gap-3 text-center">{children}</div>
      </div>
    </div>
  );
}

/** In the key's place while Stem starts. */
function Starting({ assistantName }: { assistantName: string }) {
  const { t } = useTranslation("assistant");
  return (
    <p role="status" className="flex min-h-[3.625rem] w-full items-center justify-center gap-2 rounded-[1.75rem] border border-line text-muted">
      <Loader2 size={17} className="animate-spin motion-reduce:animate-none" aria-hidden />
      {t("starting", { assistant: assistantName })}
    </p>
  );
}

/**
 * First launch, before the person has a Stem: its chat, short of the one thing it needs. While the
 * workspace has no harness, a manager connects one in place with the harness form's key step:
 * Connect saves the harness with the values the form's next step would start from, without showing
 * it (the model too, unless none was found for the key). A member waits for a manager. Once a
 * harness exists, Stem is made with no choice: on the one just connected, else on the server's
 * default (`agents.ensureAssistant`). The page then becomes the chat.
 */
function FirstRun({ agentPicker, onStart }: { agentPicker: ReactNode; onStart: () => void }) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const assistantName = t("messages:agent.assistant.name");
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";
  // A member waits for a manager's harness: the page moves on by itself once there is one.
  const harnesses = useQuery({ ...orpc.harnesses.list.queryOptions(), refetchInterval: (q) => (!manages && q.state.data?.length === 0 ? 5000 : false) });
  const ensure = useMutation(orpc.agents.ensureAssistant.mutationOptions({ onMutate: onStart }));
  const [onRunner, setOnRunner] = useState(false);
  const runners = useQuery({ ...orpc.runners.list.queryOptions({ refetchInterval: 5000 }), enabled: onRunner });
  const exists = !!harnesses.data?.length;
  useEffect(() => {
    if (exists && ensure.isIdle && !onRunner) ensure.mutate({});
  }, [exists, ensure, onRunner]);

  let greeting: ReactNode;
  let body: ReactNode;
  if (harnesses.error && !harnesses.data)
    body = (
      <>
        <p role="alert">{t("modelsFailed")}</p>
        <Button onClick={() => void harnesses.refetch()}>{t("common:routeError.retry")}</Button>
      </>
    );
  else if (!harnesses.data)
    body = (
      <div role="status" className="h-[3.625rem] w-full rounded-[1.75rem] bg-soft motion-safe:animate-pulse">
        <span className="sr-only">{t("common:loading")}</span>
      </div>
    );
  else if (ensure.isError)
    body = (
      <>
        <p role="alert">{t("notStarted", { assistant: assistantName })}</p>
        <Button onClick={() => ensure.mutate(ensure.variables ?? {})}>{t("common:routeError.retry")}</Button>
      </>
    );
  // Kept open while the harness it makes shows up in the list: it says when it is done.
  else if (onRunner)
    body = (
      <HarnessSheet
        type="cli"
        runners={runners.data ?? []}
        onClose={() => setOnRunner(false)}
        onSaved={(saved, created) => {
          setOnRunner(false);
          if (created) ensure.mutate({ harnessId: saved.id });
        }}
      />
    );
  else if (exists || !ensure.isIdle) body = <Starting assistantName={assistantName} />;
  else if (!manages)
    greeting = (
      <div role="status">
        <StemGreeting folded title={t("managerConnects", { assistant: assistantName })}>
          {t("askManager")}
        </StemGreeting>
      </div>
    );
  else {
    greeting = <StemGreeting folded>{t("oneKey")}</StemGreeting>;
    body = (
      <>
        {/* Its failure is the page's "connected, but Stem didn't start". */}
        <CloudConnect inline onConnected={(harnessId) => ensure.mutateAsync({ harnessId }).catch(() => undefined)} />
        <p className="text-balance text-[13px] text-muted">
          <LockKeyhole size={14} className="mr-1.5 inline align-[-2px]" aria-hidden />
          {t("keyStored")}
        </p>
        <Button variant="link" onClick={() => setOnRunner(true)}>
          {t("useRunner")}
        </Button>
      </>
    );
  }

  return (
    <FirstMeeting title={assistantName} actions={agentPicker} greeting={greeting}>
      {body}
    </FirstMeeting>
  );
}
