import { openToAll } from "@dispand/domain/access/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, LockKeyhole, Maximize2, Minimize2, MessageSquarePlus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { conversationTarget, type Conversation as Row } from "../../lib/conversation-link.ts";
import { usePageTitle } from "../../lib/page-title.ts";
import { forgetRun } from "../../lib/query-client.ts";
import { useRunWatch } from "../../lib/run-watch.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { CloudConnect } from "../settings/CloudConnect.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { useChatSelection, useChatSessions } from "../../lib/chat-sessions.tsx";
import { ChatPanel } from "../widgets/ChatPanel.tsx";
// This page always shows a chat: its code arrives with the page, not one request after it.
import "../widgets/ChatSessionHost.tsx";
import { PrivateLine, WhoReads } from "./Sharing.tsx";
import { StemGreeting } from "./StemGreeting.tsx";
import { useSharing } from "../../lib/sharing.ts";

import { NEW_CONVERSATION } from "../../lib/chat-sessions-context.ts";
import { useCan } from "../../lib/can.ts";

type Props = {
  /** The conversation the URL names: absent, the latest; `NEW_CONVERSATION`, a new one. */
  run: string | undefined;
  agent?: string;
  trigger?: string;
  onTarget?: (agent?: string, trigger?: string) => void;
  /** Opens a conversation (absent: the latest), by putting it in the URL. */
  onOpen: (run: string | undefined, options?: { replace?: boolean; trigger?: string }) => void;
};

/**
 * The conversation the URL names, as the server tells its reader: whether it is theirs, what it is with, and whether it
 * can go on. `gone`: the reader may not open it, or no longer.
 */
function useNamedConversation(run: string | null) {
  const { conversation, known, answered, refused } = useSharing(run);
  const { current } = useWorkspaces();
  const { unavailable } = useRunWatch(run);
  const found = useQuery({ ...orpc.runs.conversations.queryOptions({ input: { runId: run ?? "" } }), enabled: !!run });
  // Nothing of it, nor a field to write in, before the server said whose it is.
  const row = conversation ? found.data?.find((c) => c.id === run) : undefined;
  return {
    gone: !!run && (refused || unavailable),
    // A Job an agent consulted, or a run in no conversation: it has a page of its own.
    job: !!run && answered && conversation?.id !== run,
    // A link followed while the page has another workspace open.
    workspaceId: current && conversation && conversation.workspaceId !== current.workspaceId ? conversation.workspaceId : null,
    row,
    reads: !!row && !(conversation?.mine && row.canContinue),
    failed: !row && (found.isError || (known && !answered)),
  };
}

/** Chat targets come from the same workspace-scoped lists used in the agent editor. */
export function AssistantChat({ run, onOpen, agent, trigger, onTarget }: Props) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const navigate = useNavigate();
  const sessions = useChatSessions();
  // One started on this page is its person's, and stays in the composer that started it.
  const [startedHere, setStartedHere] = useState<string>();
  const named = run && run !== NEW_CONVERSATION && run !== startedHere ? run : null;
  const { gone, job, workspaceId, row, reads, failed } = useNamedConversation(named);
  const assistantName = t("messages:agent.assistant.name");
  const assistant = useQuery(orpc.agents.assistant.queryOptions());
  const agents = useQuery(orpc.agents.list.queryOptions());
  const selected = agents.data?.find((item) => item.id === agent);
  const triggers = useQuery({ ...orpc.triggers.list.queryOptions({ input: { agentId: agent ?? "" } }), enabled: !!selected });
  const chats = triggers.data?.filter((item) => item.enabled && item.config.kind === "manual" && item.config.placement === "chat");
  const chat = trigger ? chats?.find((item) => item.id === trigger) : chats?.[0];
  const stemId = assistant.data?.agentId;
  const target = agent ?? stemId;
  const targetName = selected ? qualifiedName(selected.plugin?.name ?? null, selected.name) : assistantName;
  // Anyone who may start the agent's Jobs may talk to it: without a chat trigger that is on, the server makes one.
  // Pending until the list shows the chat it gave, so one open is asked at a time; a failure is shown, not retried.
  const opening = useMutation(
    orpc.agents.chat.mutationOptions({
      onSuccess: async () => {
        // A read that didn't load fails the open: it would otherwise still lack the chat and ask again.
        if ((await (agent ? triggers : assistant).refetch()).isError) throw new Error("agents.chat");
      },
    }),
  );
  // Stem was started on this page: its chat takes over from the first run.
  const [justMet, setJustMet] = useState(false);
  const lacksChat = agent ? !!selected && !trigger && chats?.length === 0 : assistant.data?.triggerId === null;
  const openFailed = opening.isError && opening.variables?.agentId === target;
  // A conversation only read, not known yet or not there needs none.
  const opensChat = lacksChat && (!named || (!!row && !reads));
  useEffect(() => {
    if (opensChat && !opening.isPending && !openFailed) opening.mutate({ agentId: target! });
  }, [opensChat, target, opening, openFailed]);
  /** A conversation of the reader's own: with the agent of `row` while there is one they can see, else with Stem. */
  function startNew(row?: Row) {
    const other = row && row.agentId !== stemId && agents.data?.some((item) => item.id === row.agentId) ? (row.agentId ?? undefined) : undefined;
    sessions.newAssistantConversation(other);
    void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION, ...(other ? { agent: other } : {}) } });
  }
  const agentPicker = (
    <div className="flex min-w-0 max-w-full items-center gap-2 text-[13px] text-muted">
      <select
        aria-label={t("chooseAgent")}
        className="min-w-0 max-w-full cursor-pointer rounded bg-surface py-1 text-fg"
        value={agent === stemId ? "" : (agent ?? "")}
        onChange={(e) => onTarget?.(e.target.value || undefined)}
      >
        {agent && !selected && <option value={agent}>{t("chooseAgent")}</option>}
        <option value="">{assistantName}</option>
        {agents.data
          ?.filter((item) => item.id !== stemId)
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
  if (named && gone) return <Unavailable key={named} run={named} onNew={() => startNew()} />;
  if (named && job) return <Navigate to="/settings/workflows/runs/$runId" params={{ runId: named }} replace />;
  if (named && workspaceId) return <Navigate to="/assistant" search={{ run: named, w: workspaceId }} replace />;
  if (row && reads) return <ReadConversation key={row.id} row={row} onNew={() => startNew(row)} />;
  if (row) {
    const { to, search } = conversationTarget(row);
    if (search.agent !== agent || search.trigger !== trigger) return <Navigate to={to} search={search} replace />;
  }
  const opened = { confirmed: !named || !!row, named: row?.title, failed, onStarted: setStartedHere };
  if (agent && selected && chat)
    return (
      <Conversation
        key={chat.id}
        agentId={selected.id}
        triggerId={chat.id}
        stem={chat.id === assistant.data?.triggerId}
        assistantName={targetName}
        agentPicker={agentPicker}
        triggerPicker={triggerPicker}
        onPickAgent={onTarget}
        run={run}
        {...opened}
        onOpen={(id, options) => onOpen(id, { ...options, trigger: chat.id })}
      />
    );
  if (!agent && assistant.data?.triggerId)
    return (
      <Conversation
        key={assistant.data.triggerId}
        agentId={assistant.data.agentId}
        triggerId={assistant.data.triggerId}
        stem
        justMet={justMet}
        assistantName={assistantName}
        agentPicker={agentPicker}
        onPickAgent={onTarget}
        run={run}
        {...opened}
        onOpen={onOpen}
      />
    );
  if (!named && !agent && assistant.data === null && !assistant.error)
    return <FirstRun agentPicker={!!agents.data?.length && agentPicker} onStart={() => setJustMet(true)} />;
  return (
    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
      {agentPicker}
      {triggerPicker}
      {(agent ? agents.error || triggers.error : assistant.error) || openFailed || failed ? (
        <p role="alert">{t("loadFailed", { assistant: targetName })}</p>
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
  stem,
  justMet,
  assistantName,
  agentPicker,
  triggerPicker,
  onPickAgent,
  run,
  confirmed,
  named,
  failed,
  onStarted,
  onOpen,
}: {
  triggerId: string;
  agentId: string;
  stem?: boolean;
  justMet?: boolean;
  assistantName: string;
  agentPicker: ReactNode;
  triggerPicker?: ReactNode;
  onPickAgent?: (id?: string) => void;
  /** Whether the conversation the URL names is known to be one the person goes on with here; `failed`: it couldn't be read. */
  confirmed: boolean;
  failed: boolean;
  /** That conversation's title, which the first page of history may not hold. */
  named: string | null | undefined;
  onStarted: (runId: string) => void;
} & Pick<Props, "run" | "onOpen">) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const jobs = useQuery(orpc.runs.list.queryOptions({ input: { triggerId, kind: "chat", mine: true } }));
  const surfaceKey = `assistant:${triggerId}`;
  const [chosen, setChosen] = useChatSelection(surfaceKey);
  const sessions = useChatSessions();
  const selected = run === undefined ? chosen : run === NEW_CONVERSATION ? null : run;
  const runId = selected === undefined ? (jobs.data?.[0]?.id ?? null) : selected;
  // A bookmark can outlive the first page of history: it is confirmed before a composer is attached.
  const unconfirmed = !confirmed && !!jobs.data && !jobs.data.some((job) => job.id === runId);
  useEffect(() => {
    if (jobs.data && !unconfirmed) setChosen(runId);
  }, [jobs.data, unconfirmed, runId, setChosen]);
  // Before its composer attaches: a chat started here earlier, then left, isn't the new one the URL names.
  useLayoutEffect(() => {
    if (run === NEW_CONVERSATION) sessions.keepNew(surfaceKey);
  }, [run, sessions, surfaceKey]);
  if ((jobs.error && !jobs.data) || (unconfirmed && failed))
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
  if (!jobs.data || unconfirmed) return <p>{t("common:loading")}</p>;
  const title = jobs.data.find((job) => job.id === runId)?.title ?? named ?? t("newChat");
  const open = (id: string) => {
    if (id === NEW_CONVERSATION) sessions.newConversation(surfaceKey);
    onOpen(id);
  };
  return (
    <Frame
      title={title}
      label={t("chat", { assistant: assistantName })}
      line={runId ? <WhoReads key={runId} runId={runId} agent={assistantName} beside /> : <PrivateLine />}
      picker={triggerPicker}
      onNew={() => open(NEW_CONVERSATION)}
    >
      <ChatPanel
        surfaceKey={surfaceKey}
        assistantAgentId={stem ? agentId : undefined}
        pickerAgentId={agentId}
        onPickAgent={onPickAgent}
        triggerId={triggerId}
        runId={runId}
        onRunStarted={(id) => {
          onStarted(id);
          onOpen(id, { replace: true });
        }}
        welcome={stem ? t("welcome") : undefined}
        firstMeeting={justMet && jobs.data.length === 0}
      />
    </Frame>
  );
}

/** The page's header: one row, its title in line with the messages' text. */
const bar = "relative flex min-h-13 shrink-0 items-center gap-1 pr-3 pl-4 sm:gap-2 md:min-h-16 md:px-7";
const barTitle = "truncate font-heading text-[0.9375rem] font-semibold tracking-tight md:text-base";

/** A conversation's page: its title, who reads it, a new one, and the whole page for it. */
function Frame({
  title,
  label,
  line,
  picker,
  onNew,
  children,
}: {
  title: string;
  label: string;
  line: ReactNode;
  picker?: ReactNode;
  onNew: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("assistant");
  usePageTitle(title);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setExpanded(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded]);
  return (
    <div
      data-workspace-canvas={expanded || undefined}
      className={
        expanded
          ? "fixed inset-0 z-40 flex h-dvh flex-col pt-[var(--top-gap)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]"
          : "flex min-h-0 flex-1 flex-col"
      }
    >
      <header className={`${bar} max-md:flex-wrap ${expanded ? "spectrum-header" : ""}`}>
        <h1 className={`min-w-0 flex-1 ${barTitle}`} title={title}>
          {title}
        </h1>
        {picker && <div className="flex min-w-0 max-md:order-last max-md:basis-full max-md:pb-2 md:max-w-1/4">{picker}</div>}
        <div className="flex max-w-1/2 shrink-0">{line}</div>
        <Button variant="ghost" size="icon" aria-label={t("newConversation")} onClick={onNew}>
          <MessageSquarePlus aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          // A phone has no sidebar to cover; a page expanded before it got this narrow can still be restored.
          className={expanded ? undefined : "max-md:hidden"}
          aria-label={expanded ? t("exitFullPage") : t("fullPage")}
          aria-pressed={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
        </Button>
      </header>
      <section aria-label={label} className="flex min-h-0 flex-1 flex-col">
        {children}
      </section>
    </div>
  );
}

/** Nothing starts from a conversation its reader only reads. */
const nothingStarts = () => {};

/** Someone else's conversation, or the reader's own that can't go on: the same page, its message field closed (`ChatSessionHost`). */
function ReadConversation({ row, onNew }: { row: Row; onNew: () => void }) {
  const { t } = useTranslation(["assistant", "shell"]);
  const name = row.agentName ?? t("shell:history.unknownAgent");
  return (
    <Frame title={row.title ?? t("newChat")} label={t("chat", { assistant: name })} line={<WhoReads runId={row.id} agent={name} beside />} onNew={onNew}>
      <ChatPanel surfaceKey={`conversation:${row.id}`} runId={row.id} onRunStarted={nothingStarts} pickerAgentId={row.agentId ?? undefined} readOnly={name} />
    </Frame>
  );
}

/**
 * Not shared with the reader, or no longer, deleted, or never there: one page for all, which keeps nothing of it. Its
 * sentence takes the focus, as what had it may have just left.
 */
function Unavailable({ run, onNew }: { run: string; onNew: () => void }) {
  const { t } = useTranslation(["assistant", "chat"]);
  usePageTitle(t("unavailableTitle"));
  const client = useQueryClient();
  const sentence = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    sentence.current?.focus();
    forgetRun(client, run);
  }, [client, run]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={bar}>
        <h1 className={barTitle}>{t("unavailableTitle")}</h1>
      </header>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-4 py-6 text-center">
        <p ref={sentence} tabIndex={-1} className="max-w-md text-[15px] outline-none">
          {t("chat:unavailable")}
        </p>
        <Button variant="outline" onClick={onNew}>
          {t("newConversation")}
        </Button>
      </div>
    </div>
  );
}

/** The page before Stem's chat, laid out as that chat: its header, the greeting, and in the composer's place what is still missing. */
function FirstMeeting({ title, actions, greeting, children }: { title: string; actions?: ReactNode; greeting?: ReactNode; children?: ReactNode }) {
  usePageTitle(title);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={bar}>
        <h1 className={`mr-auto shrink-0 ${barTitle}`}>{title}</h1>
        <PrivateLine />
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
    <p role="status" className="flex min-h-[3.625rem] w-full items-center justify-center gap-2 rounded-3xl bg-paper text-muted">
      <Loader2 size={17} className="animate-spin motion-reduce:animate-none" aria-hidden />
      {t("starting", { assistant: assistantName })}
    </p>
  );
}

/**
 * First launch, before the workspace has Stem: its chat, short of the one thing it needs. While the
 * workspace has no harness, a manager connects one in place with the harness form's key step:
 * Connect saves the harness with the values the form's next step would start from, without showing
 * it (the model too, unless none was found for the key). A member waits for a manager. Once a
 * harness exists, Stem is made with no choice: on the one just connected, else on the server's
 * default (`agents.ensureAssistant`). The page then becomes the chat.
 */
function FirstRun({ agentPicker, onStart }: { agentPicker: ReactNode; onStart: () => void }) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const assistantName = t("messages:agent.assistant.name");
  const manages = useCan("harnesses");
  // A member waits for a manager's harness: the page moves on by itself once there is one.
  // Stem runs on a Workspace harness: someone's own Private one doesn't count.
  const shared = (list: { access: string }[] | undefined) => !!list?.some((h) => openToAll(h));
  const harnesses = useQuery({
    ...orpc.harnesses.list.queryOptions(),
    refetchInterval: (q) => (!manages && q.state.data && !shared(q.state.data) ? 5000 : false),
  });
  const ensure = useMutation(orpc.agents.ensureAssistant.mutationOptions({ onMutate: onStart }));
  const [connection, setConnection] = useState<"cloud" | "compatible" | "runner">("cloud");
  const onRunner = connection === "runner";
  const runners = useQuery({ ...orpc.runners.list.queryOptions({ refetchInterval: 5000 }), enabled: onRunner });
  const exists = shared(harnesses.data);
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
        forStem
        runners={runners.data ?? []}
        onClose={() => setConnection("cloud")}
        onSaved={(saved, created) => {
          setConnection("cloud");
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
    greeting = <StemGreeting folded>{t(connection === "compatible" ? "compatibleServer" : "oneKey")}</StemGreeting>;
    body = (
      <>
        {/* Its failure is the page's "connected, but Stem didn't start". */}
        <CloudConnect
          inline
          onProviderPick={(kind) => setConnection(kind === "openai-compatible" ? "compatible" : "cloud")}
          onConnected={(harnessId) => ensure.mutateAsync({ harnessId }).catch(() => undefined)}
        />
        <p className="text-balance text-[13px] text-muted">
          <LockKeyhole size={14} className="mr-1.5 inline align-[-2px]" aria-hidden />
          {t("keyStored")}
        </p>
        <Button variant="link" onClick={() => setConnection("runner")}>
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
