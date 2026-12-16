import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ChatSession } from "../../lib/chat-sessions.tsx";
import { StemGreeting } from "../assistant/StemGreeting.tsx";
import { useChatSessions } from "../../lib/chat-sessions-context.ts";

// What a page showing a chat imports: no part of the chat stack, which `ChatSessionHost.tsx` brings once a session needs it.

export type ChatPanelOptions = {
  /** The workflow whose Chat field this is; absent for an agent's chat trigger, whose Job has its own definition. */
  workflowId?: string;
  /** The agent's chat trigger whose Job this is, or that the first message starts one of. */
  triggerId?: string;
  /** The conversation shown; null: a new one starts with the first message. */
  runId: string | null;
  onRunStarted: (runId: string) => void;
  /** Absent: no new conversation can start (a disabled trigger's). */
  onNewConversation?: () => void;
  /** What an empty conversation invites the owner to say (default: a plain hello). */
  welcome?: string;
  /** The person's first sight of Stem, just started: its mark unfurls, and the message field takes the focus. */
  firstMeeting?: boolean;
  composerTools?: ReactNode;
  assistantAgentId?: string;
  pickerAgentId?: string;
  onPickAgent?: (id: string | undefined) => void;
  /** In a conversation its reader can't write in, a colleague's or one that can't go on: its agent's name. */
  readOnly?: string;
};

export type ChatSessionView = ReactNode;

/** Visible surfaces attach to session-owned runtimes without copying composer state. */
export function ChatPanel({ surfaceKey, ...options }: ChatPanelOptions & { surfaceKey: string }) {
  const sessions = useChatSessions();
  const generation = useSyncExternalStore(
    sessions.subscribe,
    () => sessions.generation(surfaceKey),
    () => 0,
  );
  const [session, setSession] = useState<ChatSession | null>(null);
<<<<<<< e6cd8080
  const { workflowId, triggerId, runId, onRunStarted, onNewConversation, welcome, firstMeeting, composerTools, assistantAgentId, pickerAgentId, onPickAgent } =
    options;
||||||| 03c816a48
  const { workflowId, start, runId, onRunStarted, onNewConversation, welcome, firstMeeting, composerTools, assistantAgentId, pickerAgentId, onPickAgent } =
    options;
=======
  const {
    workflowId,
    start,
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
  } = options;
>>>>>>> 4f6dd7ec
  useLayoutEffect(() => {
    const options = {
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
    };
    const next = sessions.get(surfaceKey, options);
    next.setActive(true);
    next.update({ ...options, runId: runId ?? next.options.runId });
    // The surface attaches to its session in the store, and detaches in the cleanup.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSession(next);
    return () => {
      sessions.deactivate(next);
    };
  }, [
    sessions,
    surfaceKey,
    generation,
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
  ]);
  return session ? <SessionView key={session.id} session={session} /> : null;
}

function SessionView({ session }: { session: ChatSession }) {
  const view = useSyncExternalStore(session.subscribe, session.getView, session.getView);
  if (view || !session.options.firstMeeting) return view;
  // The chat is still mounting: its greeting holds its place over the room the composer takes, so the page doesn't blink empty.
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-4 pb-62">
      <StemGreeting folded />
    </div>
  );
}
