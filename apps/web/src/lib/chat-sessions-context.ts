import { createContext, useContext } from "react";
import type { ChatSessions } from "./chat-sessions.tsx";

// Apart from `chat-sessions.tsx`: its provider renders the hosts (`ChatSessionHost.tsx`) that read this.
/** The assistant route uses this value for a fresh conversation. */
export const NEW_CONVERSATION = "new";

/** The conversation a change of agent or chat trigger opens: a new one stays new, any other gives way to the target's latest. */
export const runAfterTarget = (run: string | undefined) => (run === NEW_CONVERSATION ? run : undefined);

export const ChatSessionsContext = createContext<ChatSessions | null>(null);

export function useChatSessions() {
  const sessions = useContext(ChatSessionsContext);
  if (!sessions) throw new Error("ChatSessionsProvider is required");
  return sessions;
}
