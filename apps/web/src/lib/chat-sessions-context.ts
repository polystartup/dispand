import { createContext, useContext } from "react";
import type { ChatSessions } from "./chat-sessions.tsx";

// Apart from `chat-sessions.tsx`: its provider renders the hosts (`ChatSessionHost.tsx`) that read this.
/** The assistant route uses this value for a fresh conversation. */
export const NEW_CONVERSATION = "new";

export const ChatSessionsContext = createContext<ChatSessions | null>(null);

export function useChatSessions() {
  const sessions = useContext(ChatSessionsContext);
  if (!sessions) throw new Error("ChatSessionsProvider is required");
  return sessions;
}
