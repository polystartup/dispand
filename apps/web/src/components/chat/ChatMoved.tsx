import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { POLL_MS } from "../../lib/run-watch.ts";

/** Asked again while the chat is open, a failed read included, until the read is refused. */
const untilRefused = (q: { state: { error: unknown } }) => ((q.state.error as { code?: unknown } | null)?.code === "NOT_FOUND" ? false : POLL_MS);

/** Read for each harness picked apart: what was true of the one before never shows while the next one's is on its way. */
const forPick = <T extends { queryKey: readonly unknown[] }>(options: T, picked: string | undefined) => ({
  ...options,
  queryKey: [...options.queryKey, picked],
});

/**
 * Under a conversation's last message, to its person: its agent now runs on another runner, or calls
 * its model at another address, so the whole conversation goes there. Asked again while the chat is
 * open, so it shows before the next message, and gone once one went there (`runs.moved`). At once when
 * its person picks another harness or model (`picked`), which may be what it says.
 */
export function ChatMoved({ runId, messages, status, picked }: { runId: string; messages: number; status: string | undefined; picked?: string }) {
  const { t } = useTranslation("chat");
  const { data, refetch } = useQuery({
    ...forPick(orpc.runs.moved.queryOptions({ input: { runId } }), picked),
    retry: false,
    refetchInterval: untilRefused,
  });
  useEffect(() => {
    void refetch();
  }, [refetch, messages, status, picked]);
  if (!data) return null;
  return (
    <p role="status" className="mt-3 px-1 text-center text-[13px] text-muted">
      {data.to === "address" ? t("moved.address", { agent: data.agent }) : t(data.later ? "moved.runnerLater" : "moved.runner", data)}
    </p>
  );
}

/** What the person picked for the chat, or it runs on, as one word of it: another one once any of it changes. */
export const pickedIn = (step: { chatSelection?: ChatSelection } | undefined) => JSON.stringify(step?.chatSelection);

/** Which of its messages the server refused with. */
export const keyOf = (err: unknown) => (err as { data?: { key?: string } } | null)?.data?.key;

/**
 * Whether someone else changed the agent since the person last wrote, as it reaches their conversation
 * (`runs.changed`), or the one they are about to start on `agentId` from its chat `triggerId` (`agents.changed`; none for a workflow's,
 * which reads no other). `enabled`: the chat is the one shown; `picked`: what its person picked for it (`pickedIn`), as each harness
 * has its own changes. `seen` is what the page showed when a message
 * goes (`changeSeen`); `holds`, whether the server held it back for a change since, which then shows (`held`): one that reaches
 * `sentTo`, the conversation it went to, which may have started with it.
 */
export function useAgentChange(
  { runId, agentId, triggerId, harnessId }: { runId: string | null; agentId: string | undefined; triggerId: string | undefined; harnessId: string | undefined },
  { enabled, messages, status, picked }: { enabled: boolean; messages: number; status: string | undefined; picked: string | undefined },
) {
  const polled = { retry: false, refetchInterval: untilRefused } as const;
  const inRun = (id: string) => forPick(orpc.runs.changed.queryOptions({ input: { runId: id } }), picked);
  const started = useQuery({ ...inRun(runId ?? ""), ...polled, enabled: enabled && !!runId });
  const ofAgent = orpc.agents.changed.queryOptions({ input: { agentId: agentId ?? "", triggerId, ...(harnessId ? { harnessId } : {}) } });
  const fresh = useQuery({ ...ofAgent, ...polled, enabled: enabled && !runId && !!agentId });
  const { refetch } = started;
  useEffect(() => {
    if (enabled && runId) void refetch();
  }, [enabled, runId, refetch, messages, status, picked]);
  const { data: change } = runId ? started : fresh;
  const queryClient = useQueryClient();
  const [held, setHeld] = useState(false);
  return {
    change,
    held,
    seen: () => {
      setHeld(false);
      return change?.mark ?? null;
    },
    holds: async (err: unknown, sentTo: string | null) => {
      if (keyOf(err) !== "agent.changedUnseen") return false;
      const there = { ...inRun(sentTo ?? ""), retry: false, staleTime: 0 };
      // A read still on its way may have left before the change.
      await queryClient.cancelQueries({ queryKey: sentTo ? there.queryKey : ofAgent.queryKey });
      const holds = !!(sentTo ? await queryClient.query(there).catch(() => null) : (await fresh.refetch()).data);
      setHeld(holds);
      return holds;
    },
  };
}

export type AgentChange = NonNullable<Awaited<ReturnType<typeof api.runs.changed>>>;

const CHANGED = { new: "agentChanged", tools: "agentChangedTools", instructions: "agentChangedInstructions" } as const;

/**
 * Says that someone else changed the agent, with a link to what it is now. `before` the first message it is
 * plain text of the empty conversation; `held`, it also says that the message just sent waits in the field.
 */
export function ChatChanged({ change, held, before = false }: { change: AgentChange; held: boolean; before?: boolean }) {
  const { t } = useTranslation("chat");
  const announced = before ? undefined : "status";
  return (
    <p role={held ? "alert" : announced} className={`text-center text-[13px] text-muted ${before ? "max-w-md" : "mt-3 px-1"}`}>
      {t(CHANGED[change.reaches], { agent: change.agent.name })}{" "}
      {held && (
        <>
          <strong className="font-medium text-fg">{t("notSentYet")}</strong>{" "}
        </>
      )}
      <Link to="/settings/agents/$id" params={{ id: change.agent.id }} className="text-accent underline underline-offset-2">
        {t("agentChangedSee")}
      </Link>
    </p>
  );
}
