import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { POLL_MS } from "../../lib/run-watch.ts";

/**
 * Under a conversation's last message, to its person: its agent now runs on another runner, or calls
 * its model at another address, so the whole conversation goes there. Asked again while the chat is
 * open, so it shows before the next message, and gone once one went there (`runs.moved`).
 */
export function ChatMoved({ runId, messages, status }: { runId: string; messages: number; status: string | undefined }) {
  const { t } = useTranslation("chat");
  const { data, refetch } = useQuery({
    ...orpc.runs.moved.queryOptions({ input: { runId } }),
    retry: false,
    // Asked again after a failed read, but not once the run is refused.
    refetchInterval: (q) => ((q.state.error as { code?: unknown } | null)?.code === "NOT_FOUND" ? false : POLL_MS),
  });
  useEffect(() => {
    void refetch();
  }, [refetch, messages, status]);
  if (!data) return null;
  return (
    <p role="status" className="mt-3 px-1 text-center text-[13px] text-muted">
      {data.to === "address" ? t("moved.address", { agent: data.agent }) : t(data.later ? "moved.runnerLater" : "moved.runner", data)}
    </p>
  );
}
