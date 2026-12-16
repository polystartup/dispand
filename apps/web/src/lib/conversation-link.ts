import { useTranslation } from "react-i18next";
import type { api } from "./api.ts";

export type Conversation = Awaited<ReturnType<typeof api.runs.conversations>>[number];

/** The address of a shared conversation, to send to a colleague: in its workspace, whichever they last worked in. */
export function sharedLink(runId: string, workspaceId: string | undefined) {
  const link = new URL("/assistant", location.origin);
  link.searchParams.set("run", runId);
  if (workspaceId) link.searchParams.set("w", workspaceId);
  return link.href;
}

/** The chat page, for every conversation: with the agent and the chat it goes on with, for one the reader may continue. */
export function conversationTarget(row: Pick<Conversation, "id" | "triggerId" | "agentId" | "canContinue" | "isStem">) {
  const search: { run: string; agent?: string; trigger?: string } = { run: row.id };
  if (row.canContinue && !row.isStem && row.agentId && row.triggerId) Object.assign(search, { trigger: row.triggerId, agent: row.agentId });
  return { to: "/assistant", search } as const;
}

/** Whose a listed conversation is, in one line: its agent, with its person's name when it is someone else's. */
export function useAgentAndPerson() {
  const { t } = useTranslation(["shell", "runs"]);
  return (row: Conversation) => {
    const agent = row.agentName ?? t("shell:history.unknownAgent");
    return row.scope === "personal" ? agent : t("shell:history.agentAndPerson", { agent, name: row.startedBy ?? t("runs:formerMember") });
  };
}
