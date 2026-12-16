import type { api } from "./api.ts";

export type Conversation = Awaited<ReturnType<typeof api.runs.conversations>>[number];

/** The address of a shared conversation, to send to a colleague: in its workspace, whichever they last worked in. */
export function sharedLink(runId: string, workspaceId: string | undefined) {
  const link = new URL(`/settings/workflows/runs/${encodeURIComponent(runId)}`, location.origin);
  if (workspaceId) link.searchParams.set("w", workspaceId);
  return link.href;
}

/** Only an owner's current chat trigger supports a writable conversation. Historical and shared links open the run reader. */
export function conversationTarget(row: Pick<Conversation, "id" | "triggerId" | "agentId" | "canContinue" | "isStem">) {
  if (row.canContinue && row.agentId && row.triggerId) {
    return { to: "/assistant", search: row.isStem ? { run: row.id } : { run: row.id, trigger: row.triggerId, agent: row.agentId } } as const;
  }
  return { to: "/settings/workflows/runs/$runId", params: { runId: row.id } } as const;
}
