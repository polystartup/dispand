import { EFFORTS } from "@dispand/domain/harnesses/model";
import { MODEL_CLASSES } from "@dispand/domain/models/catalog";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Aperture, Check, ChevronDown, ChevronRight, CircleCheck, Clock3, Layers, MessageCircle, Terminal, UserRound, WalletCards } from "lucide-react";
import { useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { HarnessIcon } from "./HarnessModelPicker.tsx";

export type ModelRule = NonNullable<Awaited<ReturnType<typeof api.agents.get>>["modelRule"]>;
type Row = Awaited<ReturnType<typeof api.agents.previewRule>>["rows"][number];
type Group = "class" | "provider" | "billing" | "harness";

/** A rule with no tag in any group: it matches nothing, and can't be saved. */
export const EMPTY_RULE: ModelRule = { v: 1, class: [], provider: [], billing: [], harness: [], effort: null };
export const isEmptyRule = (rule: ModelRule) => !rule.class.length && !rule.provider.length && !rule.billing.length && !rule.harness.length;

const ICONS: Record<Group, ComponentType<{ size?: number; className?: string }>> = {
  class: Layers,
  provider: Aperture,
  billing: WalletCards,
  harness: Terminal,
};
const providerOf = (kind: Row["kind"]) => (kind === "claude-code" || kind === "anthropic" ? "anthropic" : kind === "openai-compatible" ? null : "openai");

/**
 * An agent's "Match tags" choice: tags in four groups (any tag of a group, every group used), its reasoning, and what
 * they match now for the person editing (`agents.previewRule`), with where to connect their subscription.
 */
export function ModelRuleEditor({
  rule,
  onChange,
  toolIds,
  agentName,
}: {
  rule: ModelRule;
  onChange: (rule: ModelRule) => void;
  toolIds: string[];
  agentName: string;
}) {
  const { t } = useTranslation(["agents", "harnesses"]);
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const empty = isEmptyRule(rule);
  const preview = useQuery({ ...orpc.agents.previewRule.queryOptions({ input: { rule, toolIds } }), enabled: !empty, placeholderData: (previous) => previous });
  const [chat, setChat] = useState(false);
  const options: Record<Group, { value: string; label: string }[]> = {
    class: MODEL_CLASSES.map((c) => ({ value: c, label: t(`rule.classes.${c}`) })),
    provider: (["anthropic", "openai"] as const).map((p) => ({ value: p, label: t(`rule.providers.${p}`) })),
    billing: (["user", "workspace"] as const).map((b) => ({ value: b, label: t(`rule.billings.${b}`) })),
    harness: (harnesses.data ?? []).map((h) => ({ value: h.id, label: h.name })),
  };
  const toggle = (group: Group, value: string) => {
    const values = rule[group] as string[];
    onChange({ ...rule, [group]: values.includes(value) ? values.filter((v) => v !== value) : [...values, value] });
  };
  const rows = empty ? [] : (preview.data?.rows ?? []);
  const connect = empty ? [] : (preview.data?.connect ?? []);
  const first = rows.find((r) => !r.blocked);
  const metered = rows.some((r) => r.billing === "workspace");
  const subscribed = rows.some((r) => r.billing === "user");
  return (
    <div className="space-y-2">
      <p className="text-[13px] text-muted">{t("rule.hint")}</p>
      <div className="flex flex-col gap-0.5">
        {(Object.keys(options) as Group[]).map((group) => {
          const Icon = ICONS[group];
          return (
            <div key={group} role="group" aria-label={t(`rule.groups.${group}`)} className="flex flex-wrap items-start gap-x-2 sm:flex-nowrap">
              <h4 className="flex min-h-11 min-w-24 items-center gap-2 text-sm font-medium">
                <Icon size={16} className="text-muted" />
                {t(`rule.groups.${group}`)}
              </h4>
              <div className="flex flex-wrap items-center gap-x-1.5">
                {options[group].map(({ value, label }) => {
                  const on = (rule[group] as string[]).includes(value);
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggle(group, value)}
                      className="relative isolate inline-flex min-h-11 items-center gap-1 px-3.5 text-left [overflow-wrap:anywhere] text-sm font-medium before:absolute before:inset-x-0 before:inset-y-1 before:-z-10 before:rounded-[10px] before:bg-soft hover:before:bg-active aria-pressed:text-primary-foreground aria-pressed:before:bg-primary"
                    >
                      {on && <Check size={14} strokeWidth={2.4} />}
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {rows.length > 0 && (
        <p className={"my-3 flex gap-2 text-[13px] " + (metered ? "text-warning" : "text-muted")}>
          {metered ? <WalletCards size={16} className="mt-0.5 shrink-0" /> : <UserRound size={16} className="mt-0.5 shrink-0" />}
          {t(metered ? (subscribed ? "rule.budgetFallback" : "rule.budgetOnly") : "rule.subscriptionsOnly")}
        </p>
      )}
      {!empty && preview.isError && !preview.data ? (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
          {t("rule.previewFailed")}
          <button type="button" className="min-h-11 px-2 font-medium underline" onClick={() => void preview.refetch()}>
            {t("rule.retry")}
          </button>
        </p>
      ) : empty || (!preview.isPending && rows.length === 0 && connect.length === 0) ? (
        <p role="status" className="text-sm text-warning">
          {t(empty ? "rule.pickTag" : "rule.noMatch")}
        </p>
      ) : rows.length === 0 && connect.length > 0 ? (
        <div className="space-y-2 rounded-xl bg-stripe p-4">
          <h4 className="font-semibold">{t("rule.connectTitle")}</h4>
          <p className="text-sm text-muted">{t("rule.connectText")}</p>
          <Button asChild variant="secondary">
            <Link to="/settings/harnesses/runners" search={{ runner: connect[0]!.runnerId }}>
              <Terminal />
              {t("rule.connectOn", { harness: connect[0]!.harnessName })}
              <ChevronRight />
            </Link>
          </Button>
        </div>
      ) : (
        <Matches rows={rows} />
      )}
      {!empty && <MissingCopies missing={preview.data?.missing ?? []} />}
      <div className="flex flex-wrap items-center justify-between gap-1 text-[13px] text-muted">
        <label className="inline-flex items-center gap-2">
          {t("rule.reasoning")}
          <Select value={rule.effort ?? "default"} onValueChange={(v) => onChange({ ...rule, effort: v === "default" ? null : (v as ModelRule["effort"]) })}>
            <SelectTrigger className="min-h-11 border-0 bg-transparent font-semibold text-fg shadow-none hover:bg-hover">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">{t("model.default")}</SelectItem>
              {EFFORTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {t(`harnesses:cloud.${e}`, { defaultValue: e })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <div className="ml-auto flex items-center gap-2">
          <button type="button" className="min-h-11 px-2 hover:underline" onClick={() => onChange({ ...EMPTY_RULE, effort: rule.effort })}>
            {t("rule.clear")}
          </button>
          <Button
            type="button"
            variant="ghost"
            disabled={rows.length === 0 || preview.isPlaceholderData}
            onClick={() => setChat(true)}
            className="text-[13px] text-accent"
          >
            <MessageCircle />
            {t("rule.previewChat")}
          </Button>
        </div>
      </div>
      <Dialog open={chat} onOpenChange={setChat}>
        <DialogContent>
          <DialogTitle>{t("rule.chatTitle", { agent: agentName || t("rule.thisAgent") })}</DialogTitle>
          <DialogDescription>
            {first ? t("rule.chatStays", { model: modelLabel(first, t("model.cliDefault")), harness: first.harnessName }) : t("rule.chatWaits")}
          </DialogDescription>
          {rows[0] && (
            <ul className="rounded-xl bg-stripe">
              <Route row={first ?? rows[0]} />
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Its model, or the CLI's own when the harness names none. */
const modelLabel = (row: Row, cliDefault: string) => row.model ?? cliDefault;

/** One match: its model and provider, the harness it goes through and who pays, and whether it can start now. */
function Route({ row }: { row: Row }) {
  const { t } = useTranslation("agents");
  const provider = providerOf(row.kind);
  return (
    <li className="flex min-h-15 flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-xl px-3 py-2.5 text-sm even:bg-stripe sm:grid sm:grid-cols-[1fr_1.25fr_6rem]">
      <span className="flex items-center gap-2.5">
        <span aria-hidden className="hidden sm:inline-flex">
          <HarnessIcon harness={{ kind: row.kind, type: row.kind === "claude-code" || row.kind === "codex" ? "cli" : "cloud" }} />
        </span>
        <span>
          <strong className="font-semibold">{modelLabel(row, t("model.cliDefault"))}</strong>
          {provider && <small className="ml-1 text-xs text-muted sm:ml-0 sm:block">{t(`rule.providers.${provider}`)}</small>}
        </span>
      </span>
      <span className="order-3 basis-full text-xs text-muted sm:order-none sm:basis-auto sm:text-sm sm:text-fg">
        {row.harnessName}
        <small className="ml-1 text-xs text-muted sm:ml-0 sm:block">
          <span aria-hidden className="sm:hidden">
            ·{" "}
          </span>
          {t(row.billing === "user" ? "rule.yourSubscription" : "rule.workspaceBudget")}
        </small>
      </span>
      <span className={"ml-auto flex items-center justify-end gap-1.5 text-[13px] font-medium " + (row.blocked ? "text-warning" : "text-success")}>
        {row.blocked ? (
          <>
            <Clock3 size={14} />
            {t(`rule.blocked.${row.blocked}`)}
          </>
        ) : (
          <>
            <span className="size-1.5 rounded-full bg-success" />
            {t("rule.ready")}
          </>
        )}
      </span>
    </li>
  );
}

/** How many connections match and how many are available now, the first to be taken, and the list on demand. */
function Matches({ rows }: { rows: Row[] }) {
  const { t } = useTranslation("agents");
  const [expanded, setExpanded] = useState(false);
  const first = rows.find((r) => !r.blocked);
  const available = rows.filter((r) => !r.blocked).length;
  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-xl bg-stripe px-3 py-2 text-left text-sm font-medium hover:bg-soft"
      >
        <span className="inline-flex items-center gap-2">
          <span className="font-semibold" aria-live="polite">
            {t("rule.matches", { count: rows.length })}
          </span>
          <span className="text-muted">· {t("rule.available", { count: available })}</span>
        </span>
        <span className="flex items-center gap-2">
          {first ? (
            <>
              <CircleCheck size={16} className="shrink-0 text-success" />
              {t("rule.via", { model: modelLabel(first, t("model.cliDefault")), harness: first.harnessName })}
            </>
          ) : (
            <>
              <Clock3 size={15} className="text-warning" />
              {t("rule.waiting")}
            </>
          )}
          <ChevronDown size={16} className={expanded ? "rotate-180" : ""} />
        </span>
      </button>
      {expanded && (
        <ul className="max-h-84 overflow-auto overscroll-contain">
          {rows.map((row) => (
            <Route key={`${row.harnessId}:${row.model}:${row.billing}`} row={row} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The harnesses left out because their runner lacks a copy of one of the agent's runner tools. */
function MissingCopies({ missing }: { missing: { harnessId: string; harnessName: string; tools: string[] }[] }) {
  const { t } = useTranslation("agents");
  return missing.map((m) => (
    <p key={m.harnessId} className="text-[13px] text-muted">
      {t("rule.missingCopy", { harness: m.harnessName, tools: m.tools.join(", "), count: m.tools.length })}
    </p>
  ));
}
