import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { List } from "../settings/parts.tsx";
import type { Trigger } from "./TriggerList.tsx";

/**
 * Takes the decider off each trigger in turn (`triggers.update`): the server stops their open decisions as it saves. Each
 * trigger is read again first and keeps its check as it is now, only without the decider it named when listed: a check
 * changed since is never put back, and a decider changed since stays.
 */
function useTakeBack() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (triggers: Trigger[]) => {
      for (const listed of triggers) {
        const now = await api.triggers.get({ id: listed.id });
        const passes = now.doneWhen?.passes;
        if (!passes?.decider || passes.decider !== listed.doneWhen?.passes?.decider) continue;
        const { decider: _, ...rest } = passes;
        await api.triggers.update({ id: now.id, doneWhen: { ...now.doneWhen, passes: rest } });
      }
    },
    onSettled: () => client.invalidateQueries({ queryKey: orpc.triggers.key() }),
  });
}

/** Among an agent's triggers, those whose check lets another agent send a Job back first, with Take back all. */
export function DecidedBy({ triggers }: { triggers: Trigger[] }) {
  const { t } = useTranslation("agents");
  const takeBack = useTakeBack();
  const named = triggers.filter((tr) => tr.doneWhen?.passes?.decider);
  if (named.length === 0) return null;
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-[13px] text-muted">
      <span>{t("deciders.decideFor", { count: named.length })}</span>
      <Button variant="outline" size="sm" disabled={takeBack.isPending} onClick={() => takeBack.mutate(named)}>
        {t("deciders.takeBackAll")}
      </Button>
      {takeBack.error && (
        <p role="alert" className="basis-full text-danger">
          {takeBack.error.message}
        </p>
      )}
    </div>
  );
}

/** The triggers, of any agent the reader can open, that let this agent send their Jobs back first: each with Remove. */
export function DecidesFor({ agentId }: { agentId: string }) {
  const { t } = useTranslation("agents");
  const agents = useQuery(orpc.agents.list.queryOptions());
  // shortcut: one triggers read per agent, fine for a workspace's handful; a server list of deciders' triggers once many agents.
  const reads = useQueries({
    queries: (agents.data ?? []).filter((a) => a.id !== agentId).map((a) => orpc.triggers.list.queryOptions({ input: { agentId: a.id } })),
  });
  const takeBack = useTakeBack();
  const names = new Map((agents.data ?? []).map((a) => [a.id, a.name]));
  const rows = reads.flatMap((r) => r.data ?? []).filter((tr) => tr.doneWhen?.passes?.decider === agentId);
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="decides-for" className="mt-6">
      <h2 id="decides-for" className="mb-1 text-[15px] font-medium">
        {t("deciders.decidesFor")}
      </h2>
      <p className="mb-2 text-[13px] text-muted">{t("deciders.decidesForHint")}</p>
      <List>
        {rows.map((tr) => (
          <li key={tr.id} className="flex items-center justify-between gap-4 px-5 py-3">
            <span className="min-w-0 truncate text-[14px]">{t("deciders.trigger", { trigger: tr.name, agent: names.get(tr.agentId) ?? "" })}</span>
            <Button
              variant="outline"
              size="sm"
              aria-label={t("deciders.removeLabel", { trigger: tr.name })}
              disabled={takeBack.isPending}
              onClick={() => takeBack.mutate([tr])}
            >
              {t("deciders.remove")}
            </Button>
          </li>
        ))}
      </List>
      {takeBack.error && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {takeBack.error.message}
        </p>
      )}
    </section>
  );
}
