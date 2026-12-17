import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { untilRefused } from "../../lib/run-watch.ts";

/** What a chat says under its last message, without interrupting. */
export const ChatLine = ({ children }: { children: ReactNode }) => (
  <p role="status" className="mt-3 px-1 text-center text-[13px] text-muted">
    {children}
  </p>
);

/**
 * Under a conversation's last message, to its person: its agent now runs on another runner, or calls
 * its model at another address, so the whole conversation goes there. Asked again while the chat is
 * open, so it shows before the next message, and gone once one went there (`runs.moved`). At once when
 * its person picks another harness or model (`picked`), which may be what it says.
 */
export function ChatMoved({ runId, messages, status, picked }: { runId: string; messages: number; status: string | undefined; picked?: string }) {
  const { t } = useTranslation("chat");
  const moved = orpc.runs.moved.queryOptions({ input: { runId } });
  const { data, refetch } = useQuery({
    ...moved,
    // Read for each harness picked apart: what was true of the one before never shows while the next one's is on its way.
    queryKey: [...moved.queryKey, picked],
    retry: false,
    refetchInterval: untilRefused,
  });
  useEffect(() => {
    void refetch();
  }, [refetch, messages, status, picked]);
  if (!data) return null;
  return <ChatLine>{data.to === "address" ? t("moved.address", { agent: data.agent }) : t(data.later ? "moved.runnerLater" : "moved.runner", data)}</ChatLine>;
}

/** What the person picked for the chat, or it runs on, as one word of it: another one once any of it changes. */
export const pickedIn = (step: { chatSelection?: ChatSelection } | undefined) => JSON.stringify(step?.chatSelection);
