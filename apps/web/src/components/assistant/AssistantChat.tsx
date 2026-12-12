import { useMutation, useQuery } from "@tanstack/react-query";
import { Maximize2, Minimize2, MoreHorizontal, MessageSquarePlus, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useAgentName } from "../../lib/agent-name.ts";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { api, orpc, workspaceHeaders } from "../../lib/api.ts";
import { localTimezone } from "../agents/TriggerSheet.tsx";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { cloudInput, NO_EFFORT } from "../settings/cloud-harness-input.ts";
import { type CloudKey, CloudKeyStep } from "../settings/CloudKeyStep.tsx";
import { ModelEffortPicker } from "../settings/HarnessModelPicker.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { useChatSelection, useChatSessions } from "../../lib/chat-sessions.tsx";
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
        <FirstRun />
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
      {stem && jobs.data.length === 0 && <HarnessLine agentId={agentId} assistantName={assistantName} />}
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

/** Above a Stem with no conversation yet: the harness it runs on, and where to change it. Closed, it stays closed while the page is open. */
function HarnessLine({ agentId, assistantName }: { agentId: string; assistantName: string }) {
  const { t } = useTranslation(["assistant", "common"]);
  const [shown, setShown] = useState(true);
  const agents = useQuery(orpc.agents.list.queryOptions());
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const harnessId = agents.data?.find((a) => a.id === agentId)?.harnessId;
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  if (!shown || !harness) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 text-[13px] text-muted">
      <p className="flex-1 py-2">
        <Trans
          t={t}
          i18nKey="usesHarness"
          values={{ assistant: assistantName, harness: harness.name }}
          components={[<Link key="settings" to="/settings/harnesses" className="underline" />]}
        />
      </p>
      <Button variant="ghost" size="icon" aria-label={t("common:actions.close")} onClick={() => setShown(false)}>
        <X aria-hidden />
      </Button>
    </div>
  );
}

/** What a refused key step says, in the page's words: the provider's refusal, or a key that looks like another provider's. */
function keyError(t: TFunction<["assistant", "harnesses"]>, key: CloudKey): string {
  const provider = t(`harnesses:provider.${key.kind}`);
  const anthropicKey = key.apiKey.startsWith("sk-ant");
  const elsewhere = key.kind !== "openai-compatible" && anthropicKey !== (key.kind === "anthropic");
  switch (key.failureKey) {
    case "harness.models.keyRefused":
      return elsewhere ? t("otherProvider", { provider }) : t("keyRefused", { provider });
    case "harness.models.keyNoAccess":
      return t("keyNoAccess", { provider });
    case "harness.models.unreachable":
      return t("unreachable", { provider });
    default:
      return key.failure ?? t("connectFailed");
  }
}

/**
 * First launch, before the person has a Stem: what Stem is, then the one thing it needs. While the
 * workspace has no harness, a manager connects one in place with the harness form's key step:
 * Connect saves the harness with the values the form's next step would start from, without showing
 * it (the model too, unless none was found for the key). A member waits for a manager. Once a
 * harness exists, Stem is made with no choice: on the one just connected, else on the server's
 * default (`agents.ensureAssistant`). The page then becomes the chat.
 */
function FirstRun() {
  const { t } = useTranslation(["assistant", "harnesses", "messages", "common"]);
  const assistantName = t("messages:agent.assistant.name");
  const format = useFormat();
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";
  // A member waits for a manager's harness: the page moves on by itself once there is one.
  const harnesses = useQuery({ ...orpc.harnesses.list.queryOptions(), refetchInterval: (q) => (!manages && q.state.data?.length === 0 ? 5000 : false) });
  const spending = useQuery({ ...orpc.spending.workspace.queryOptions(), enabled: manages });
  const ensure = useMutation(orpc.agents.ensureAssistant.mutationOptions());
  const create = useMutation(orpc.harnesses.create.mutationOptions());
  const [error, setError] = useState<string | null>(null);
  // The models of a key no default model was found for, and where it goes: the Model field shows until one is picked.
  const [listed, setListed] = useState<{ target: string; models: NonNullable<CloudKey["models"]> } | null>(null);
  const [model, setModel] = useState("");
  const [onRunner, setOnRunner] = useState(false);
  const runners = useQuery({ ...orpc.runners.list.queryOptions({ refetchInterval: 5000 }), enabled: onRunner });
  const exists = !!harnesses.data?.length;
  useEffect(() => {
    if (exists && ensure.isIdle && !onRunner) ensure.mutate({});
  }, [exists, ensure, onRunner]);

  async function connect(key: CloudKey) {
    setError(null);
    if (key.failure !== null) return setError(keyError(t, key));
    // A model picked for another key or provider isn't this one's.
    const target = [key.kind, key.baseUrl, key.apiKey].join("\n");
    const chosen = key.model ?? (listed?.target === target ? model.trim() : "");
    if (!chosen) {
      setModel("");
      return setListed({ target, models: key.models ?? [] });
    }
    // The tab moved to another workspace while the key was checked: the key isn't saved there.
    if (workspaceHeaders()["dispand-workspace"] !== current?.workspaceId) return;
    let harnessId: string;
    try {
      const { kind, baseUrl, apiKey } = key;
      // An OpenAI-compatible server has no provider's name: its address names it.
      const name = key.name || new URL(baseUrl).host;
      const input = cloudInput({
        name,
        kind,
        baseUrl,
        apiKey,
        clearKey: false,
        model: chosen,
        systemPrompt: "",
        maxTokens: "",
        effort: NO_EFFORT,
        temperature: "",
      });
      harnessId = (await create.mutateAsync(input)).id;
    } catch (e) {
      return setError(refusal(e, t("connectFailed"), ["BAD_REQUEST"]));
    }
    // Its failure is the page's "connected, but Stem didn't start".
    await ensure.mutateAsync({ harnessId }).catch(() => undefined);
  }

  const budget = spending.data?.budget;
  let body: ReactNode;
  if (harnesses.error && !harnesses.data)
    body = (
      <div className="space-y-3">
        <p role="alert">{t("modelsFailed")}</p>
        <Button onClick={() => void harnesses.refetch()}>{t("common:routeError.retry")}</Button>
      </div>
    );
  else if (!harnesses.data)
    body = (
      <div role="status" className="h-56 rounded-2xl bg-soft motion-safe:animate-pulse">
        <span className="sr-only">{t("common:loading")}</span>
      </div>
    );
  else if (ensure.isError)
    body = (
      <div className="space-y-3">
        <p role="alert">{t("notStarted", { assistant: assistantName })}</p>
        <Button onClick={() => ensure.mutate(ensure.variables ?? {})}>{t("common:routeError.retry")}</Button>
      </div>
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
  else if (exists || !ensure.isIdle) body = <p role="status">{t("starting", { assistant: assistantName })}</p>;
  else if (!manages)
    body = (
      <div role="status" className="space-y-1">
        <p className="font-medium">{t("managerConnects", { assistant: assistantName })}</p>
        <p className="text-muted">{t("askManager")}</p>
      </div>
    );
  else
    body = (
      <div className="space-y-3">
        <div className="rounded-2xl bg-surface p-6 shadow-card">
          <CloudKeyStep onNext={connect} submitLabel={t("connect")} error={error}>
            {listed && (
              <ModelEffortPicker
                models={listed.models}
                model={model}
                effort={null}
                showEffort={false}
                modelInputLabel={t("harnesses:cloud.model")}
                columnTitles={{ models: t("harnesses:cloud.defaultModel") }}
                onModelChange={setModel}
                onEffortChange={() => undefined}
              />
            )}
          </CloudKeyStep>
          <Button variant="link" className="mt-3 px-0" onClick={() => setOnRunner(true)}>
            {t("useRunner")}
          </Button>
        </div>
        <p className="text-[13px] text-muted">
          {t("keyStored")} {budget === undefined ? null : budget ? t("budget", { budget: format.money.limit(budget.cents) }) : t("noBudget")}
        </p>
      </div>
    );

  return (
    <div className="max-w-xl space-y-5">
      <header className="space-y-2">
        <h1 className="text-[20px] font-semibold tracking-tight">{assistantName}</h1>
        <p>{t("intro", { assistant: assistantName })}</p>
        {manages && !exists && harnesses.data && ensure.isIdle && <p className="text-muted">{t("needsModel", { assistant: assistantName })}</p>}
      </header>
      {body}
    </div>
  );
}
