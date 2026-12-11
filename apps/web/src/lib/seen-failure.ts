import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { orpc } from "./api.ts";

/**
 * Acknowledges a failed run once the chat shows it in a visible tab: its person saw the failure
 * there, so the bell needn't ask again. The server acknowledges only for the run's own person
 * (`runs.acknowledge` with `seen`), so a manager opening it changes nothing. Null: nothing to see.
 * A reopened chat that fails anew is seen again. If the call fails, the bell's own Acknowledge stays.
 */
export function useSeenFailure(failedRunId: string | null) {
  const { mutate } = useMutation(orpc.runs.acknowledge.mutationOptions());
  useEffect(() => {
    if (!failedRunId) return;
    let sent = false;
    const see = () => {
      if (sent || document.visibilityState !== "visible") return;
      sent = true;
      mutate({ runId: failedRunId, seen: true });
    };
    see();
    document.addEventListener("visibilitychange", see);
    return () => document.removeEventListener("visibilitychange", see);
  }, [failedRunId, mutate]);
}
