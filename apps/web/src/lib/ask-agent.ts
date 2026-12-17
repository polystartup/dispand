import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { orpc } from "./api.ts";
import { NEW_CONVERSATION, useChatSessions } from "./chat-sessions-context.ts";

/** Opens a new conversation about a page, its message started with `draft`: with the agent that built `pageId` while it can make pages, else with Stem. */
export function useAskForPage() {
  const navigate = useNavigate();
  const sessions = useChatSessions();
  const queryClient = useQueryClient();
  return async (draft: string, pageId?: string) => {
    // Waited for: a click before they are read would go to Stem. It also does when one can't be read.
    const [stem, agents, pages] = await Promise.all([
      queryClient.ensureQueryData(orpc.agents.assistant.queryOptions()),
      queryClient.ensureQueryData(orpc.agents.list.queryOptions()),
      queryClient.ensureQueryData(orpc.pages.list.queryOptions()),
    ]).catch(() => []);
    const builtById = pages?.find((p) => p.id === pageId)?.builtById;
    const builder = agents?.find((a) => a.id === builtById && a.id !== stem?.agentId && a.bundles.includes("configure"));
    sessions.newAssistantConversation(builder?.id, draft);
    void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION, ...(builder ? { agent: builder.id } : {}) } });
  };
}
