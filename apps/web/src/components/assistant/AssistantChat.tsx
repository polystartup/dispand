import { useMutation, useQuery } from "@tanstack/react-query";
import { Maximize2, Minimize2, PanelLeft, MoreHorizontal, MessageSquarePlus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useAgentName } from "../../lib/agent-name.ts";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { api, orpc } from "../../lib/api.ts";
import { localTimezone } from "../agents/TriggerSheet.tsx";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { Empty } from "../settings/parts.tsx";
import { useChatSelection, useChatSessions } from "../../lib/chat-sessions.tsx";
import { useFormat } from "../../lib/format.ts";
import { ChatPanel } from "../widgets/ChatPanel.tsx";
// This page always shows a chat: its code arrives with the page, not one request after it.
import "../widgets/ChatSessionHost.tsx";
import { ReviewSwitch } from "./ReviewSwitch.tsx";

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
  const nameOf = useAgentName();
  const assistant = useQuery(orpc.agents.assistant.queryOptions());
  const agents = useQuery(orpc.agents.list.queryOptions());
  const selected = agents.data?.find((item) => item.id === agent && !item.builtIn);
  const triggers = useQuery({ ...orpc.triggers.list.queryOptions({ input: { agentId: agent ?? "" } }), enabled: !!selected });
  const chats = triggers.data?.filter((item) => item.enabled && item.config.kind === "manual" && item.config.placement === "chat");
  const chat = trigger ? chats?.find((item) => item.id === trigger) : chats?.[0];
  // Anyone who may start the agent's Jobs may talk to it: without a chat trigger that is on, the server makes one.
  // Pending until the list shows the chat it gave, so one open is asked at a time; a failure is shown, not retried.
  const opening = useMutation(
    orpc.agents.chat.mutationOptions({
      onSuccess: async () => {
        // A list that didn't load fails the open: it would otherwise still lack the chat and ask again.
        if ((await triggers.refetch()).isError) throw new Error("triggers.list");
      },
    }),
  );
  const lacksChat = !!selected && !trigger && chats?.length === 0;
  const openFailed = opening.isError && opening.variables?.agentId === agent;
  useEffect(() => {
    if (lacksChat && !opening.isPending && !openFailed) opening.mutate({ agentId: agent! });
  }, [lacksChat, agent, opening, openFailed]);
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
              {nameOf(item)}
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
        assistantName={nameOf(selected)}
        agentPicker={agentPicker}
        triggerPicker={triggerPicker}
        onPickAgent={onTarget}
        run={run}
        onOpen={(id, options) => onOpen(id, { ...options, trigger: chat.id })}
      />
    );
  if (!agent && assistant.data)
    return (
      <Conversation
        key={assistant.data.triggerId}
        {...assistant.data}
        stem
        assistantName={assistantName}
        agentPicker={agentPicker}
        onPickAgent={onTarget}
        run={run}
        onOpen={onOpen}
      />
    );
  return (
    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
      {agentPicker}
      {triggerPicker}
      {(agent ? agents.error || triggers.error || openFailed : assistant.error) ? (
        <p role="alert">{t("loadFailed", { assistant: selected ? nameOf(selected) : assistantName })}</p>
      ) : !agent && assistant.data === null ? (
        <PickHarness />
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
  const [history, setHistory] = useState(false);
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
  if (!jobs.data || (unlisted && definition.isPending)) return <p>{t("common:loading")}</p>;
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
    setHistory(false);
  };
  return (
    <div className={expanded ? "fixed inset-0 z-40 flex h-dvh flex-col bg-surface" : "flex min-h-0 flex-1 flex-col bg-surface"}>
      <header className={`relative flex min-h-16 shrink-0 items-center gap-1 px-3 sm:gap-2 ${expanded ? "spectrum-header" : "border-b border-line"}`}>
        <Button variant="ghost" size="icon" aria-label={t("history")} onClick={() => setHistory(true)}>
          <PanelLeft aria-hidden />
        </Button>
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
      {history && <ConversationHistory jobs={jobs.data} runId={runId} name={assistantName} onOpen={open} onClose={() => setHistory(false)} />}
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
        />
      </section>
    </div>
  );
}

function ConversationHistory({
  jobs,
  runId,
  name,
  onOpen,
  onClose,
}: {
  jobs: { id: string; title: string | null; createdAt: Date }[];
  runId: string | null;
  name: string;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("assistant");
  const format = useFormat();
  return (
    <Sheet open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <SheetContent side="left" className="bg-surface">
        <SheetHeader>
          <SheetTitle>{t("conversations")}</SheetTitle>
          <SheetDescription>{t("conversationsText", { assistant: name })}</SheetDescription>
        </SheetHeader>
        <nav aria-label={t("conversations")} className="min-h-0 flex-1 overflow-y-auto p-3">
          <Button variant="ghost" onClick={() => onOpen(NEW_CONVERSATION)}>
            <MessageSquarePlus aria-hidden />
            {t("newConversation")}
          </Button>
          <ul className="space-y-1">
            {jobs.map((job) => (
              <li key={job.id}>
                <button
                  type="button"
                  aria-current={job.id === runId ? "true" : undefined}
                  onClick={() => onOpen(job.id)}
                  className="w-full rounded-lg px-3 py-2 text-left hover:bg-hover"
                >
                  <span className="block truncate text-sm">{job.title ?? t("noMessage")}</span>
                  <span className="text-xs text-muted">{format.dateTimeSeconds(job.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </SheetContent>
    </Sheet>
  );
}

/**
 * First launch, before there is an Assistant: the harness it will run on. Without one yet, the
 * owner adds it here (the harness sheet: a cloud provider and key, or a paired runner's CLI);
 * the Assistant is made only when the owner then starts it on the harness picked.
 */
function PickHarness() {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const assistantName = t("messages:agent.assistant.name");
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const [adding, setAdding] = useState(false);
  const runners = useQuery({ ...orpc.runners.list.queryOptions({ refetchInterval: 5000 }), enabled: adding });
  const [harnessId, setHarnessId] = useState("");
  const ensure = useMutation(orpc.agents.ensureAssistant.mutationOptions());
  if (harnesses.error && !harnesses.data)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("harnessesFailed")}
      </p>
    );
  if (!harnesses.data) return <p className="text-[14px] text-faint">{t("common:loading")}</p>;
  const none = harnesses.data.length === 0;
  return (
    <>
      {none ? (
        <Empty title={t("chooseTitle", { assistant: assistantName })} text={t("chooseText")}>
          <Button onClick={() => setAdding(true)}>{t("addHarness")}</Button>
        </Empty>
      ) : (
        <form
          className="space-y-4 rounded-2xl bg-surface p-6 shadow-card"
          onSubmit={(e) => {
            e.preventDefault();
            if (harnessId) ensure.mutate({ harnessId });
          }}
        >
          <p className="text-[14px] text-muted">{t("pickText", { assistant: assistantName })}</p>
          <div className="flex flex-wrap items-center gap-3">
            <select aria-label={t("harness")} value={harnessId} onChange={(e) => setHarnessId(e.target.value)} className={selectClass}>
              <option value="">{t("pickHarness")}</option>
              {harnesses.data.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <Button type="button" variant="ghost" onClick={() => setAdding(true)}>
              {t("addHarness")}
            </Button>
          </div>
          {ensure.error && (
            <p role="alert" className="text-[13px] text-danger">
              {t("startFailed", { assistant: assistantName })}
            </p>
          )}
          <Button type="submit" disabled={!harnessId || ensure.isPending}>
            {t("start", { assistant: assistantName })}
          </Button>
        </form>
      )}
      {adding && (
        <HarnessSheet
          runners={runners.data ?? []}
          onClose={() => setAdding(false)}
          onSaved={(saved, created) => {
            setAdding(false);
            if (created) setHarnessId(saved.id);
          }}
        />
      )}
    </>
  );
}
