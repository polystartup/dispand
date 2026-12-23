import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { AssistantChat } from "../components/assistant/AssistantChat.tsx";
import { NEW_CONVERSATION, runAfterTarget, useChatSessions } from "../lib/chat-sessions-context.ts";
import { readyMade } from "../lib/ready-made.ts";

export const Route = createFileRoute("/_app/assistant")({
  component: Assistant,
  validateSearch: z.object({
    run: z.string().max(100).optional(),
    agent: z.string().max(100).optional(),
    trigger: z.string().max(100).optional(),
    /** A ready-made setup's link: a new conversation with Stem, its words in the message box, unsent. */
    starter: z.string().max(64).optional().catch(undefined),
  }),
});

function Assistant() {
  const { run, agent, trigger, starter } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const sessions = useChatSessions();
  const { t } = useTranslation("chat");
  // Taken once, then out of the address, so a reload or Back doesn't fill it again. The words wait for Stem's next new
  // conversation, so they outlast the key form that makes Stem; an unknown id does nothing.
  useEffect(() => {
    if (!starter) return;
    const setup = readyMade(t).find((s) => s.id === starter);
    if (setup) sessions.newAssistantConversation(undefined, setup.prompt);
    void navigate({ search: setup ? { run: NEW_CONVERSATION } : { run, agent, trigger }, replace: true });
  }, [starter, sessions, t, navigate, run, agent, trigger]);
  return (
    <AssistantChat
      run={run}
      agent={agent}
      trigger={trigger}
      onTarget={(agent, trigger) => void navigate({ search: { agent, trigger, run: runAfterTarget(run) } })}
      onOpen={(next, options) => void navigate({ search: { agent, trigger: options?.trigger ?? trigger, run: next }, replace: options?.replace })}
    />
  );
}
