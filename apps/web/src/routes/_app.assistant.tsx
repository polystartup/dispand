import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { AssistantChat } from "../components/assistant/AssistantChat.tsx";
import { runAfterTarget } from "../lib/chat-sessions-context.ts";

export const Route = createFileRoute("/_app/assistant")({
  component: Assistant,
  validateSearch: z.object({ run: z.string().max(100).optional(), agent: z.string().max(100).optional(), trigger: z.string().max(100).optional() }),
});

function Assistant() {
  const { run, agent, trigger } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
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
