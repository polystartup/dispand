import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { AskForAccount } from "../access/AskForAccount.tsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FormField } from "../settings/parts.tsx";
import { useStored } from "@/lib/message";
import { waitsForBudget } from "../settings/AgentSpending.tsx";
import type { Trigger } from "./TriggerList.tsx";
import { TryTrigger } from "./TryTrigger.tsx";

/** A poll's settings as the sheet edits them: the arguments as the JSON text typed; the continuation as a preset gave it. */
export type PollForm = {
  toolId: string;
  action: string;
  arguments: string;
  itemsPath: string;
  idPath: string;
  interval: number;
  continuation?: { path: string; query?: string; argument: string };
};
type PollItem = { itemId: string; status: string; runId?: string; message?: string };
export type PollRecord = { at: Date; status: string; found: number; fresh: number; message?: string; items: PollItem[] };

/**
 * A poll trigger's settings: the tool and one of its actions a poll may read, the arguments
 * (`{{lastPoll}}` for "newer than"), where the items and their ids are, how often, how many Jobs
 * an hour at most, and what its latest polls found.
 */
export function PollTriggerPanel({
  agentId,
  trigger,
  config,
  rateCap,
  onChange,
  onRateCap,
}: {
  agentId: string;
  /** The saved trigger, when editing one. */
  trigger?: Trigger;
  config: PollForm;
  rateCap: number;
  onChange: (config: PollForm) => void;
  onRateCap: (cap: number) => void;
}) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const stored = useStored();
  const when = (date: Date) => format.dateTime(date, { dateStyle: "short", timeStyle: "short" });
  const pollText = (p: PollRecord): string => {
    const values = { found: format.number(p.found), fresh: format.number(p.fresh), message: stored(p.message) };
    switch (p.status) {
      case "calling":
        return t("poll.calling");
      case "baseline":
        return t(p.message ? "poll.baselineNote" : "poll.baseline", values);
      case "polled":
        return t(p.message ? "poll.polledNote" : "poll.polled", values);
      case "skipped":
        return t("poll.skipped", { message: stored(p.message) ?? "" });
      case "failed":
        return t("poll.failed", { message: stored(p.message) ?? "" });
      default:
        return p.status;
    }
  };
  const polls = trigger?.lastPolls ?? [];
  const itemText = useItemText(!!trigger?.heldAt);
  // The agent's own tools, chosen or through its skills: a poll reads no more than its agent may.
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const actions = useQuery({ ...orpc.tools.pollable.queryOptions({ input: { id: config.toolId } }), enabled: !!config.toolId });
  // A tool from the catalog comes with its poll preset: picking it fills the settings.
  const tools = useQuery(orpc.tools.list.queryOptions());
  const catalog = useQuery(orpc.tools.catalog.queryOptions({ input: {} }));
  const presetOf = (toolId: string) => {
    const catalogId = tools.data?.find((t) => t.id === toolId)?.catalogId;
    return catalog.data?.find((e) => e.id === catalogId)?.poll;
  };
  function pickTool(toolId: string) {
    const preset = presetOf(toolId);
    if (!preset) return onChange({ ...config, toolId, action: "", continuation: undefined });
    onChange({
      ...config,
      toolId,
      action: preset.action,
      arguments: JSON.stringify(preset.arguments, null, 2),
      itemsPath: preset.itemsPath,
      idPath: preset.idPath,
      continuation: preset.continuation,
    });
  }
  // Only what a poll may read now, and the action already chosen (the server says why it no longer may).
  const pollable = (actions.data ?? []).filter((a) => a.pollable || a.name === config.action);

  return (
    <>
      <FormField label={t("poll.tool")} htmlFor="trigger-tool" hint={t("poll.toolHint")}>
        <select id="trigger-tool" className={selectClass} value={config.toolId} onChange={(e) => pickTool(e.target.value)}>
          <option value="">{t("poll.pickTool")}</option>
          {(agent.data?.tools ?? []).map((t) => (
            <option key={t.toolId} value={t.toolId}>
              {t.name}
            </option>
          ))}
        </select>
      </FormField>
      {config.toolId && (
        <FormField
          label={t("poll.action")}
          htmlFor="trigger-action"
          hint={actions.isSuccess && pollable.length === 0 ? t("poll.actionNone") : t("poll.actionHint")}
        >
          <select id="trigger-action" className={selectClass} value={config.action} onChange={(e) => onChange({ ...config, action: e.target.value })}>
            <option value="">{t("poll.pickAction")}</option>
            {pollable.map((a) => (
              <option key={a.name} value={a.name}>
                {a.name}
              </option>
            ))}
          </select>
        </FormField>
      )}
      {config.toolId && presetOf(config.toolId)?.action === config.action && <p className="text-[13px] text-muted">{t("poll.preset")}</p>}
      <FormField
        label={t("poll.arguments")}
        htmlFor="trigger-arguments"
        hint={t("poll.argumentsHint", { lastPoll: "{{lastPoll}}", lastPollEpoch: "{{lastPollEpoch}}" })}
      >
        <Textarea
          id="trigger-arguments"
          rows={3}
          className="font-mono text-[13px]"
          value={config.arguments}
          onChange={(e) => onChange({ ...config, arguments: e.target.value })}
        />
      </FormField>
      <FormField label={t("poll.itemsAt")} htmlFor="trigger-items-path" hint={t("poll.itemsAtHint")}>
        <Input id="trigger-items-path" value={config.itemsPath} maxLength={200} onChange={(e) => onChange({ ...config, itemsPath: e.target.value })} />
      </FormField>
      <FormField label={t("poll.idAt")} htmlFor="trigger-id-path" hint={t("poll.idAtHint")}>
        <Input id="trigger-id-path" value={config.idPath} maxLength={200} onChange={(e) => onChange({ ...config, idPath: e.target.value })} />
      </FormField>
      <PollCheck agentId={agentId} trigger={trigger} config={config} />
      {config.continuation && (
        <p className="text-[13px] text-muted">
          <Trans
            t={t}
            i18nKey="poll.continuation"
            values={{ path: config.continuation.path, argument: config.continuation.argument }}
            components={[<code key="path" className="font-mono" />, <code key="argument" className="font-mono" />]}
          />
        </p>
      )}
      <FormField label={t("poll.every")} htmlFor="trigger-interval">
        <Input
          id="trigger-interval"
          type="number"
          min={1}
          max={1440}
          value={config.interval / 60}
          onChange={(e) => onChange({ ...config, interval: Math.round(Number(e.target.value) * 60) })}
        />
      </FormField>
      <FormField label={t("poll.cap")} htmlFor="trigger-rate-cap" hint={t("poll.capHint")}>
        <Input id="trigger-rate-cap" type="number" min={1} max={1000} value={rateCap} onChange={(e) => onRateCap(Number(e.target.value))} />
      </FormField>
      {polls.length > 0 && (
        <div>
          <p className="mb-1.5 text-[13px] font-medium text-muted">{t("poll.latest")}</p>
          <ul aria-label={t("poll.latest")} className="space-y-2 text-[14px]">
            {polls.map((p) => (
              <li key={p.at.toISOString()}>
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span className="text-muted">{when(p.at)}</span>
                  <span className={p.status === "failed" || p.status === "skipped" ? "text-danger" : undefined}>{pollText(p)}</span>
                </div>
                {trigger && p === polls[0] && <AskForAccount failure={p.message} toolId={config.toolId} item={{ kind: "trigger", id: trigger.id }} />}
                {p.items.length > 0 && p.status === "polled" && (
                  <ul className="mt-1 space-y-0.5 pl-4 text-[13px]">
                    {p.items.map((i) => (
                      <li key={i.itemId} className="flex flex-wrap justify-between gap-x-3">
                        <span className="truncate font-mono">{i.itemId}</span>
                        {i.status === "started" && i.runId ? (
                          <a href={`/settings/workflows/runs/${i.runId}`}>{t("poll.item.started")}</a>
                        ) : (
                          <span className={i.status === "deferred" ? undefined : "text-danger"}>{itemText(i)}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/** What a polled item did: its status, with its message; one waiting for a budget names whose, as the scheduler stored it, and on a trigger on hold (`held`) says so. */
function useItemText(held: boolean) {
  const { t, i18n } = useTranslation("agents");
  const stored = useStored();
  return (i: PollItem): string => {
    const status = i18n.exists(`agents:poll.item.${i.status}`) ? t(`poll.item.${i.status}` as never) : i.status;
    if (i.status === "deferred" && held) return t("poll.item.onHold");
    if (i.status === "deferred" && waitsForBudget(i.message)) return stored(i.message) ?? status;
    return i.message && i.status !== "deferred" ? t("poll.item.withMessage", { status, message: stored(i.message) }) : status;
  };
}

/** Whether the sheet's poll settings read what `saved` reads: same tool, action, arguments and paths. */
function sameSource(saved: { toolId: string; action: string; arguments: Record<string, unknown>; itemsPath: string; idPath: string }, form: PollForm): boolean {
  let args: unknown;
  try {
    args = JSON.parse(form.arguments || "{}");
  } catch {
    return false;
  }
  const key = (c: { toolId: string; action: string; arguments: unknown; itemsPath: string; idPath: string }) =>
    JSON.stringify([c.toolId, c.action, c.arguments, c.itemsPath, c.idPath]);
  return key(saved) === key({ ...form, arguments: args });
}

/**
 * Check: the poll's settings as the sheet holds them, tried once for items since a day ago. It saves nothing and starts no
 * Job. Its result describes these settings only: once one changes, it is gone. On a saved trigger, the item it shows can be
 * tried (`TryTrigger`).
 */
function PollCheck({ agentId, trigger, config }: { agentId: string; trigger?: Trigger; config: PollForm }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const stored = useStored();
  const [checked, setChecked] = useState<{ for: PollForm; problem?: string }>();
  const check = useMutation(orpc.triggers.checkPoll.mutationOptions());
  function run() {
    let args: unknown;
    try {
      args = JSON.parse(config.arguments || "{}");
    } catch {
      args = null;
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) return setChecked({ for: config, problem: t("sheet.problem.jsonObject") });
    setChecked({ for: config });
    const { toolId, action, itemsPath, idPath, interval, continuation } = config;
    check.mutate({
      agentId,
      ...(trigger ? { triggerId: trigger.id } : {}),
      config: {
        kind: "poll",
        toolId,
        action,
        arguments: args as Record<string, unknown>,
        itemsPath,
        idPath,
        interval,
        ...(continuation ? { continuation } : {}),
      },
    });
  }
  const current = checked?.for === config;
  // A trial reads the saved poll: offered only for a check of the settings as saved.
  const asSaved = trigger?.config.kind === "poll" && sameSource(trigger.config, config);
  const result = current && !checked.problem ? check.data : undefined;
  const problem = current ? (checked.problem ?? (check.error ? check.error.message : undefined)) : undefined;
  const since = result ? format.dateTime(result.since, { dateStyle: "short", timeStyle: "short" }) : "";
  return (
    <div className="grid gap-2">
      <div>
        <Button type="button" variant="outline" size="sm" disabled={!config.toolId || !config.action || check.isPending} onClick={run}>
          {check.isPending && current ? t("poll.check.running") : t("poll.check.button")}
        </Button>
      </div>
      <div role="status" aria-label={t("poll.check.result")} className="grid gap-2 text-[14px]">
        {problem ? (
          <p className="text-danger">{problem}</p>
        ) : result && !check.isPending ? (
          result.ok ? (
            <>
              <p>
                {result.found === 0
                  ? t("poll.check.none", { since })
                  : t("poll.check.found", { count: result.found, found: format.number(result.found), since })}
                {result.noId > 0 && ` ${t("poll.check.noId", { count: result.noId, noId: format.number(result.noId) })}`}
                {result.tooLarge > 0 && ` ${t("poll.check.tooLarge", { count: result.tooLarge, tooLarge: format.number(result.tooLarge) })}`}
              </p>
              {result.more && <p className="text-[13px] text-muted">{t("poll.check.more")}</p>}
              {result.item !== null && (
                <div>
                  <p className="mb-1 text-[13px] font-medium text-muted">{t("poll.check.item")}</p>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg p-3 font-mono text-[12.5px]">
                    {JSON.stringify(JSON.parse(result.item), null, 2)}
                  </pre>
                </div>
              )}
              {trigger && asSaved && result.itemId !== null && <TryTrigger trigger={trigger} itemId={result.itemId} label={t("try.item")} />}
            </>
          ) : (
            <p className="text-danger">{stored(result.message)}</p>
          )
        ) : null}
      </div>
    </div>
  );
}
