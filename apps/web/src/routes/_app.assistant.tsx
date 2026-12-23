import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { AssistantChat } from "../components/assistant/AssistantChat.tsx";
import { runAfterTarget } from "../lib/chat-sessions-context.ts";
import { useReadyMadeLink } from "../lib/ready-made.ts";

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
  useReadyMadeLink(starter, { run, agent, trigger });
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
