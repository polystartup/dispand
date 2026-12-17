import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { orpc } from "./api.ts";

/** While an agent waits for a model or a runner, which may connect elsewhere with nothing told: how often its setup is read again, in ms. */
export const rereadAfter = (setups: { steps: { kind: string }[] }[]) =>
  setups.some((setup) => setup.steps.some((s) => ["harness", "runner", "set-up"].includes(s.kind))) ? 10_000 : false;

/** The person's setups that wait for them, kept as fresh as their cards, and the bell counted again when they change. */
export function useWaitingSetups(enabled: boolean) {
  const queryClient = useQueryClient();
  const setups = useQuery({
    ...orpc.questions.setups.queryOptions(),
    enabled,
    refetchInterval: (q) => rereadAfter((q.state.data ?? []).map((s) => s.setup)),
  });
  const { data } = setups;
  useEffect(() => {
    if (data) void queryClient.invalidateQueries({ queryKey: orpc.questions.count.key() });
  }, [data, queryClient]);
  return setups;
}
