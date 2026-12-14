import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { AssistantChat } from "../components/assistant/AssistantChat.tsx";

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
      onTarget={(agent, trigger) => void navigate({ search: { agent, trigger } })}
      onOpen={(next, options) =>
        void navigate({ search: { run: next, agent: options?.agent ?? agent, trigger: options?.trigger ?? trigger }, replace: options?.replace })
      }
    />
  );
}
