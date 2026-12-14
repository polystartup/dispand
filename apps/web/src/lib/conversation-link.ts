import type { api } from "./api.ts";

export type Conversation = Awaited<ReturnType<typeof api.runs.conversations>>[number];

/** One the reader can go on with opens in the chat, with its agent and trigger; any other, someone else's included, on its run's page, read-only. */
export function conversationLink(row: Pick<Conversation, "id" | "triggerId" | "agentId" | "canContinue">) {
  if (row.canContinue && row.agentId && row.triggerId)
    return { to: "/assistant", search: { run: row.id, trigger: row.triggerId, agent: row.agentId } } as const;
  return { to: "/settings/workflows/runs/$runId", params: { runId: row.id } } as const;
}
