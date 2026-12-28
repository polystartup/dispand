import { useQuery } from "@tanstack/react-query";
import { orpc } from "../../lib/api.ts";
import { untilRefused } from "../../lib/run-watch.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { JobWait } from "../runs/JobWait.tsx";

/**
 * Under a waiting chat's last answer: what its agent waits for, that a message ends the wait, and Go on now for whoever may
 * continue its wait (`runs.access`'s `canContinueWait`, the page's own poll).
 */
export function ChatWait({ runId, step }: { runId: string; step: RunSnapshot["steps"][number] | undefined }) {
  const access = useQuery({ ...orpc.runs.access.queryOptions({ input: { runId } }), retry: false, refetchInterval: untilRefused });
  return <JobWait runId={runId} step={step} canAct={!!access.data?.canContinueWait} chat />;
}
