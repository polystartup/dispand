import { EFFORTS, type Effort } from "@dispand/domain/harnesses/model";
import { useQuery } from "@tanstack/react-query";
import { Aperture, Asterisk, Blocks, Check, ChevronDown, Cloud, Search, Terminal, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type InputHTMLAttributes, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import type { Harness } from "./HarnessSheet.tsx";

type Model = { id: string; label: string; efforts?: readonly Effort[] };
type PickerAgent = { id: string; name: string; plugin?: { name: string } | null };
export type AgentPickerOptions = { agents: readonly PickerAgent[]; selectedId: string; onSelect: (id: string) => void };
export type Column = "agents" | "harnesses" | "models" | "reasoning";
/** The picker one column at a time, for a phone: whoever renders it places the same lists. */
export type OneColumn = {
  /** A harness, model or effort was tapped, the ticked one included. */
  onPick: () => void;
  render: (picker: {
    rows: { column: Column; value: string; list: ReactNode }[];
    status: ReactNode;
    query: (column: Column) => string;
    search: (column: Column, query: string) => void;
  }) => ReactNode;
};
type Filter = { column: Column; query: string } | null;
const row = "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-hover aria-pressed:bg-hover disabled:opacity-60";
const match = (text: string, query: string) => text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

/** A harness's mark: its provider or CLI, with a cloud or terminal badge. */
export function HarnessIcon({ harness }: { harness: Pick<Harness, "type" | "kind"> }) {
  const Mark = harness.kind === "claude-code" || harness.kind === "anthropic" ? Asterisk : harness.kind === "openai-compatible" ? Blocks : Aperture;
  const Badge = harness.type === "cli" ? Terminal : Cloud;
  return (
    <span aria-hidden className="relative block size-6 shrink-0">
      <Mark className="size-5" />
      <Badge className="absolute -bottom-0.5 -right-0.5 size-3.5 rounded-sm bg-surface p-px" strokeWidth={2.25} />
    </span>
  );
}

function PickerColumn({
  column,
  filter,
  setFilter,
  children,
  className = "",
  title,
}: {
  column: Column;
  filter: Filter;
  setFilter: (filter: Filter) => void;
  children: ReactNode;
  className?: string;
  /** The heading, when not the column's own name. */
  title?: string;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const heading = useRef<HTMLButtonElement>(null);
  const container = useRef<HTMLElement>(null);
  const searching = filter?.column === column;
  const label = t(`picker.search.${column}`);
  function closeSearch() {
    setFilter(null);
    requestAnimationFrame(() => heading.current?.focus());
  }
  // Radix dismisses at document capture. Consume Escape in the active search before its sheet or popover.
  useEffect(() => {
    if (!searching) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !(event.target instanceof Node) || !container.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      setFilter(null);
      requestAnimationFrame(() => heading.current?.focus());
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [searching, setFilter]);
  return (
    <section ref={container} aria-label={title ?? t(`picker.columns.${column}`)} className={`min-w-0 p-1.5 ${className}`}>
      <div className="mb-1 flex h-9 items-center border-b border-line">
        {searching ? (
          <>
            <input
              aria-label={label}
              placeholder={label}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- the heading was activated to search this column
              autoFocus
              value={filter.query}
              onChange={(e) => setFilter({ column, query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                }
              }}
              className="h-full min-w-0 flex-1 bg-transparent px-1 text-sm outline-none focus-visible:border-b focus-visible:border-accent"
            />
            <button
              type="button"
              aria-label={t("common:actions.close")}
              onClick={closeSearch}
              className="grid size-7 shrink-0 place-items-center rounded hover:bg-hover"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          </>
        ) : (
          <h3 className="h-full w-full">
            <button
              type="button"
              ref={heading}
              title={label}
              onClick={() => setFilter({ column, query: "" })}
              className="flex h-full w-full items-center justify-between gap-1 rounded px-1 text-left text-[13px] font-medium text-muted hover:bg-hover hover:text-fg"
            >
              {title ?? t(`picker.columns.${column}`)}
              <Search aria-hidden className="size-3.5 shrink-0" />
            </button>
          </h3>
        )}
      </div>
      <div className="max-h-64 overflow-y-auto">{children}</div>
    </section>
  );
}

function Choice({
  selected,
  onClick,
  children,
  disabled,
  label,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button type="button" className={row} disabled={disabled} aria-label={label} aria-pressed={selected} onClick={onClick}>
      {children}
      {selected && <Check aria-hidden className="ml-auto size-3.5 shrink-0" />}
    </button>
  );
}

function AgentChoices({ picker, query }: { picker: AgentPickerOptions; query: string }) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const shown = picker.agents.filter((agent) => match(agent.plugin ? agent.plugin.name + "/" + agent.name : agent.name, query));
  const plugins = new Map<string | null, PickerAgent[]>();
  for (const agent of shown) {
    const key = agent.plugin?.name ?? null;
    const group = plugins.get(key);
    if (group) group.push(agent);
    else plugins.set(key, [agent]);
  }
  const choice = (agent: PickerAgent) => (
    <Choice key={agent.id} selected={agent.id === picker.selectedId} onClick={() => picker.onSelect(agent.id)}>
      <span className="min-w-0 break-words">{agent.name}</span>
    </Choice>
  );
  return (
    <>
      {plugins.get(null)?.map(choice)}
      {Array.from(plugins, ([plugin, agents]) => {
        if (plugin === null) return null;
        const expanded = !!query || !collapsed.has(plugin);
        return (
          <div key={plugin} className="border-t border-line">
            <button
              type="button"
              aria-expanded={expanded}
              disabled={!!query}
              className="flex min-h-8 w-full items-center gap-1 px-1 text-left text-xs font-medium text-muted"
              onClick={() =>
                setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (expanded) next.add(plugin);
                  else next.delete(plugin);
                  return next;
                })
              }
            >
              <ChevronDown aria-hidden className={`size-3.5 shrink-0 ${expanded ? "" : "-rotate-90"}`} />
              <span className="min-w-0 break-words">{plugin}</span>
              <span className="ml-auto">{agents.length}</span>
            </button>
            {expanded && (
              <div role="group" aria-label={plugin} className="ml-2 border-l border-line pl-1">
                {agents.map(choice)}
              </div>
            )}
          </div>
        );
      })}
      {!shown.length && <Empty />}
    </>
  );
}

function Empty() {
  const { t } = useTranslation("agents");
  return (
    <p role="status" className="p-2 text-sm text-muted">
      {t("picker.empty")}
    </p>
  );
}

function HarnessOptions({ harnesses, picker, onTap }: { harnesses: readonly Harness[] | undefined; picker: HarnessChoices; onTap: (id: string) => void }) {
  const { t } = useTranslation("harnesses");
  return harnesses?.map((h) => (
    <Choice
      key={h.id}
      selected={h.id === picker.selectedId}
      disabled={picker.disabled}
      label={h.name + " · " + t(`sheet.type.${h.type}.label`)}
      onClick={() => onTap(h.id)}
    >
      <HarnessIcon harness={h} />
      <span className="min-w-0 break-words">{h.name}</span>
    </Choice>
  ));
}

function ModelOptions({
  models,
  selected,
  defaultModelId,
  disabled,
  onTap,
}: {
  models: readonly Model[];
  selected: string;
  defaultModelId?: string;
  disabled?: boolean;
  onTap: (id: string) => void;
}) {
  const { t } = useTranslation("agents");
  return models.map((m) => (
    <Choice key={m.id} selected={selected === m.id} disabled={disabled} onClick={() => onTap(m.id)}>
      <span className="min-w-0 break-words">{m.label}</span>
      {!m.id && defaultModelId && <span className="text-xs text-muted">{t("model.default")}</span>}
    </Choice>
  ));
}

type ModelProps = {
  models: readonly Model[];
  model: string;
  effort: Effort | null;
  showEffort: boolean;
  onModelChange: (model: string, effort: Effort | null) => void;
  onEffortChange: (effort: Effort | null) => void;
  defaultModelLabel?: string;
  inheritedEffort?: Effort | null;
  defaultModelId?: string;
  modelInputLabel?: string;
  modelInputProps?: Pick<InputHTMLAttributes<HTMLInputElement>, "id" | "aria-required" | "aria-invalid" | "aria-describedby" | "maxLength">;
  disabled?: boolean;
};
type HarnessChoices = { disabled?: boolean; harnesses: readonly Harness[]; selectedId: string; onSelect: (id: string) => void };

function CustomModelField({
  value,
  label,
  placeholder,
  inputProps,
  disabled,
  onChange,
  onApply,
}: {
  value: string;
  label: string;
  placeholder?: string;
  inputProps?: ModelProps["modelInputProps"];
  disabled?: boolean;
  onChange: (model: string) => void;
  onApply?: () => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2 text-xs text-muted">
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <span>{label}</span>
        <Input
          {...inputProps}
          aria-label={label}
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          maxLength={inputProps?.maxLength ?? 100}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (onApply && e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onApply();
            }
          }}
          className="h-8 min-h-8 min-w-0 flex-1"
        />
      </label>
      {onApply && (
        <button type="button" disabled={disabled} className="rounded px-2 py-1 font-medium text-fg hover:bg-hover" onClick={onApply}>
          {t("picker.apply")}
        </button>
      )}
    </div>
  );
}

export function ModelEffortPicker({
  models,
  model,
  effort,
  showEffort,
  onModelChange,
  onEffortChange,
  defaultModelLabel,
  defaultModelId,
  inheritedEffort,
  modelInputLabel,
  modelInputProps,
  disabled,
  agentPicker,
  harnessPicker,
  status,
  columnTitles,
  oneColumn,
}: ModelProps & {
  oneColumn?: OneColumn;
  agentPicker?: AgentPickerOptions;
  harnessPicker?: HarnessChoices;
  status?: ReactNode;
  /** Headings in place of the columns' own names, such as a harness's "Default model". */
  columnTitles?: Partial<Record<Column, string>>;
}) {
  const { t } = useTranslation(["agents", "harnesses"]);
  const [filter, setFilter] = useState<Filter>(null);
  const [custom, setCustom] = useState<string | null>(null);
  const query = (column: Column) => (filter?.column === column ? filter.query : "");
  const levelsFor = (id: string) => models.find((m) => m.id === (id || defaultModelId))?.efforts ?? EFFORTS;
  const levels = levelsFor(model);
  const reasoning = showEffort && (levels.length > 0 || effort !== null);
  const selectModel = (id: string) => onModelChange(id, effort && levelsFor(id).includes(effort) ? effort : null);
  const choices: Model[] = defaultModelLabel
    ? [{ id: "", label: defaultModelLabel }, ...models.filter((m) => m.id !== defaultModelId || m.id === model)]
    : [...models];
  if (model && !choices.some((m) => m.id === model)) choices.push({ id: model, label: model });
  const shown = choices.filter((m) => match(m.label + " " + m.id, query("models")));
  const harnesses = harnessPicker?.harnesses.filter((h) => match(h.name + " " + h.kind + " " + h.type, query("harnesses")));
  const effortLabel = (e: Effort | null) =>
    e ? t(`harnesses:cloud.${e}`) : inheritedEffort ? t("model.inheritedEffort", { effort: t(`harnesses:cloud.${inheritedEffort}`) }) : t("model.default");
  const efforts = ([null, ...levels] as const).filter((e) => match(effortLabel(e), query("reasoning")));
  // A tap on a harness, model or effort, then on a phone back to the summary.
  const pick = (change: () => void) => {
    change();
    oneColumn?.onPick();
  };
  const agentChoices = agentPicker && <AgentChoices picker={agentPicker} query={query("agents")} />;
  const harnessChoices = harnessPicker && (
    <>
      <HarnessOptions
        harnesses={harnesses}
        picker={harnessPicker}
        onTap={(id) =>
          pick(() => {
            if (id === harnessPicker.selectedId) return;
            setCustom(null);
            harnessPicker.onSelect(id);
          })
        }
      />
      {!harnesses?.length && filter?.column === "harnesses" && <Empty />}
    </>
  );
  const modelChoices = (
    <Fragment key="choices">
      <ModelOptions
        models={shown}
        selected={model}
        defaultModelId={defaultModelId}
        disabled={disabled}
        onTap={(id) =>
          pick(() => {
            setCustom(null);
            selectModel(id);
          })
        }
      />
      {status}
      {!shown.length && !status && <Empty />}
      {agentPicker && custom === null && (
        <button type="button" disabled={disabled} className={row + " text-muted"} onClick={() => setCustom(model)}>
          {t("picker.custom")}
        </button>
      )}
    </Fragment>
  );
  const effortChoices = (
    <>
      {efforts.map((e) => (
        <Choice key={e ?? "default"} selected={e === effort} disabled={disabled} onClick={() => pick(() => onEffortChange(e))}>
          {effortLabel(e)}
        </Choice>
      ))}
      {!efforts.length && <Empty />}
    </>
  );
  const customField = (!agentPicker || custom !== null) && (
    <CustomModelField
      key="custom"
      label={modelInputLabel ?? t("model.model")}
      placeholder={defaultModelLabel}
      inputProps={modelInputProps}
      value={custom ?? model}
      disabled={disabled}
      onChange={agentPicker ? setCustom : selectModel}
      onApply={
        agentPicker
          ? () =>
              pick(() => {
                selectModel((custom ?? "").trim());
                setCustom(null);
              })
          : undefined
      }
    />
  );
  if (oneColumn) {
    const agent = agentPicker?.agents.find((a) => a.id === agentPicker.selectedId);
    const rows = [
      agentPicker && { column: "agents" as const, value: agent ? qualifiedName(agent.plugin?.name ?? null, agent.name) : "—", list: agentChoices },
      !!harnessPicker?.harnesses.length && {
        column: "harnesses" as const,
        value: harnessPicker.harnesses.find((h) => h.id === harnessPicker.selectedId)?.name ?? t("model.pickHarness"),
        list: harnessChoices,
      },
      { column: "models" as const, value: choices.find((m) => m.id === model)?.label ?? (model || "—"), list: [modelChoices, customField] },
      reasoning && { column: "reasoning" as const, value: effortLabel(effort), list: effortChoices },
    ].filter((r) => !!r);
    return oneColumn.render({ rows, status, query, search: (column, query) => setFilter({ column, query }) });
  }
  return (
    <PickerColumns
      filter={filter}
      setFilter={setFilter}
      titles={columnTitles}
      agents={agentChoices}
      harnesses={harnessChoices}
      models={modelChoices}
      efforts={reasoning && effortChoices}
      customField={customField}
    />
  );
}

/** The lists side by side, or stacked where there is no room: a popover or a form. */
function PickerColumns({
  titles,
  agents,
  harnesses,
  models,
  efforts,
  customField,
  ...header
}: {
  filter: Filter;
  setFilter: (filter: Filter) => void;
  titles?: Partial<Record<Column, string>>;
  agents: ReactNode;
  harnesses: ReactNode;
  models: ReactNode;
  efforts: ReactNode;
  customField: ReactNode;
}) {
  const columns = [agents && "minmax(0,1.1fr)", harnesses && "minmax(0,1fr)", "minmax(0,1.65fr)", efforts && "minmax(0,.95fr)"].filter(Boolean).join(" ");
  return (
    <div className="@container min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
      <div
        style={{ "--picker-columns": columns } as CSSProperties}
        className={`grid ${efforts ? "grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]" : "grid-cols-1"} @min-[32rem]:grid-cols-[var(--picker-columns)]`}
      >
        {agents && (
          <PickerColumn
            {...header}
            column="agents"
            className="col-span-full border-b border-line @min-[32rem]:col-span-1 @min-[32rem]:border-b-0 @min-[32rem]:border-r"
          >
            {agents}
          </PickerColumn>
        )}
        {harnesses && (
          <PickerColumn
            {...header}
            column="harnesses"
            className="col-span-full border-b border-line @min-[32rem]:col-span-1 @min-[32rem]:border-b-0 @min-[32rem]:border-r"
          >
            {harnesses}
          </PickerColumn>
        )}
        <PickerColumn {...header} column="models" title={titles?.models}>
          {models}
        </PickerColumn>
        {efforts && (
          <PickerColumn {...header} column="reasoning" title={titles?.reasoning} className="border-l border-line">
            {efforts}
          </PickerColumn>
        )}
      </div>
      {customField}
    </div>
  );
}

export function HarnessModelPicker({
  harnessId,
  model,
  effort,
  disabledModelSelection,
  onChange,
  onEffortChange,
  agentPicker,
  oneColumn,
}: {
  oneColumn?: OneColumn;
  harnessId: string;
  model: string;
  effort: Effort | null;
  disabledModelSelection?: boolean;
  onChange: (harnessId: string, model: string, effort: Effort | null) => void;
  onEffortChange: (effort: Effort | null) => void;
  agentPicker?: AgentPickerOptions;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  const models = useQuery({ ...orpc.harnesses.models.queryOptions({ input: { harnessId } }), enabled: !!harness, retry: false, staleTime: 60_000 });
  const status = harnesses.isError
    ? t("model.harnessesFailed")
    : !harness
      ? harnesses.isPending
        ? t("common:loading")
        : t("model.pickHarness")
      : models.isError
        ? t("model.listFailed")
        : models.isPending
          ? t("common:loading")
          : null;
  return (
    <ModelEffortPicker
      key={harnessId}
      models={models.data ?? []}
      model={model}
      effort={effort}
      disabled={disabledModelSelection || !harness}
      showEffort={!!harness && harness.kind !== "openai-compatible"}
      onModelChange={(id, level) => onChange(harnessId, id, level)}
      onEffortChange={onEffortChange}
      defaultModelLabel={harness ? (harness.model ?? t("model.cliDefault")) : undefined}
      defaultModelId={harness?.model}
      inheritedEffort={harness?.effort}
      agentPicker={agentPicker}
      oneColumn={oneColumn}
      harnessPicker={{ disabled: disabledModelSelection, harnesses: harnesses.data ?? [], selectedId: harnessId, onSelect: (id) => onChange(id, "", null) }}
      status={
        status ? (
          <p role="status" className="p-2 text-xs text-muted">
            {status}
          </p>
        ) : undefined
      }
    />
  );
}
