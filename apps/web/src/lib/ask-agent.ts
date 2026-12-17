import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { orpc } from "./api.ts";
import { NEW_CONVERSATION, useChatSessions } from "./chat-sessions-context.ts";

/** Opens a new conversation about a page, its message started with `draft`: with `agentId` while it can make pages, else with Stem. */
export function useAskForPage() {
  const navigate = useNavigate();
  const sessions = useChatSessions();
  const stem = useQuery(orpc.agents.assistant.queryOptions());
  const agents = useQuery(orpc.agents.list.queryOptions());
  return (draft: string, agentId?: string | null) => {
    const builder = agents.data?.find((a) => a.id === agentId && a.id !== stem.data?.agentId && a.bundles.includes("configure"));
    sessions.newAssistantConversation(builder?.id, draft);
    void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION, ...(builder ? { agent: builder.id } : {}) } });
  };
}
