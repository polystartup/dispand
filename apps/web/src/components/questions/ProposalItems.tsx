import { openToAll } from "@dispand/domain/access/settings";
import { visibleDeep } from "@dispand/domain/visible-text";
import { ProposalGrants } from "./ProposalGrants.tsx";
import type { Text } from "@dispand/domain";
import { type FilterOp, takesValue } from "@dispand/domain/data/query";
import { Link } from "@tanstack/react-router";
import { createContext, use } from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { lineDiff } from "../../lib/line-diff.ts";
import { useText } from "../../lib/message.ts";
import { usePlanLimitText } from "../spending/planLimitText.ts";
import { LineDiff } from "./LineDiff.tsx";
import { PagePowers, PagePreview } from "./PageProposal.tsx";
import { PluginInstallItem } from "./PluginInstallItem.tsx";
import { SkillProposal } from "./SkillProposal.tsx";
import { useWindowName } from "../settings/PlanLimits.tsx";
import { AccountsLine, DropLines, opensItems } from "../agents/TriggerAccess.tsx";
import { useFieldTypeLabel } from "../data/field-types.ts";
import { useDescribeSchedule } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { HIDDEN_TABLE, type FieldType } from "@dispand/domain/data/fields";
import { memoryPlace } from "@dispand/domain/memory/model";

/** A proposal as the server gives it to its owner: every write, and a name for each id a write points at. */
export type ProposalView = {
  id: string;
  status: "draft" | "asked" | "approved" | "declined";
  /**
   * `refs`: the keys of the input that hold ids of the owner's things, read by name. An input may
   * hold `{ "$item": n }` where an id goes: what item `n` creates (`creates`), once made
   * `createdId`; `failed` when its call was refused. `{ "$item": n, "$field": "Name" }`: the Name
   * field of the table item `n` creates, once made `nameFieldId`.
   */
  items: {
    tool: string;
    input: unknown;
    used: boolean;
    pending?: boolean;
    refs: string[];
    creates?: string | null;
    createdId?: string | null;
    nameFieldId?: string;
    failed?: boolean;
    /** With `failed`: a restart cut its call, which may have made it all the same. */ interrupted?: boolean;
    /** Why it was refused, when the server says it. */ reason?: Text;
    tools?: { toolId: string | { $item: number }; runs: string[] }[];
    shown?: unknown;
    /** It writes to a table its reader may not open: the server gives nothing else of it, and the card says only that. */ managersOnly?: true;
    /** Retention removed the row values or the memory entry it held: its input is only where it wrote. */ contentRemoved?: boolean;
    /** A page to build: the code being approved, for the person deciding. */ code?: string;
    /** How many items waiting on a trigger on hold it would drop now, until it is decided. */ drops?: number;
    /** What it deletes of a trigger's private period now, and the table changes that wait on it, while it waits for an answer. */ privateDrops?: {
      waiting: number;
      polls: boolean;
      changes?: number;
    };
    /** The reader's private accounts it opens a trigger to, while it waits for an answer. */ accounts?: {
      tool: string;
      signIn: string;
      name: string;
    }[];
    /** An agent update's fields as they are now. */ before?: Record<string, unknown>;
    /** The names the fields it names by id have once the items before it are made, where they aren't their names now. */ fieldNames?: Record<string, string>;
    /** A row's values by the names of their fields: `field` null for one deleted since, `text` what a choice, a row or a file is called (null once gone, or for a file the reader may not open). */
    cells?: {
      field: string | null;
      /** Its name now, when the items before it give it another. */ now?: string;
      value: unknown;
      text?: string | null;
      /** A row's table. */ tableId?: string;
    }[];
  }[];
  names: Record<
    string,
    {
      kind: string;
      name: string;
      detail?: Text;
      /** A row's table. */ tableId?: string;
      /** Set on the card (`namesAt`), never by the server: a field's name now, when an item reads it under another. */ now?: string;
    }
  >;
  /** The existing tables its items change, their fields in order as they are now, by table; none once decided. */
  tables?: Record<string, { id: string; name: string; type: FieldType; choices: { id?: string; label: string }[]; referencesTableId: string | null }[]>;
  /** The person whose conversation made it, when the reader is someone else (a manager's step asked in a member's name). */
  from?: string | null;
  /** The business name of that setup, with it. */
  setup?: string | null;
  /** The generated plugin ("Generated: <business name>") that records what the items create. */
  plugin?: string | null;
  /** The agent's words: the outcome of the request, and the difference approving makes (null on older proposals). */
  outcome?: string | null;
  difference?: string | null;
  /**
   * A fix Stem drafted from a plugin's newer version: whose author's notes it read, when that version was installed, and
   * per edit whether the plugin's files changed what it answers or only its notes say so.
   */
  notes?: {
    plugin: string | null;
    version: string | null;
    installedAt: Date | string | null;
    /** Each edit: the text it was drafted against (what approval checks) and the new one; a workflow step by its name. */
    edits: { id: string; kind: string; field: string; mark: "files" | "notes"; before: string; after: string; step?: string }[];
    /** Each field of an item's element changed since the fix was drafted: that item is refused when approved, the others apply. */
    changed: { id: string; field: string; step?: string }[];
  } | null;
  /** The notes of the drafted setup it was made from, in the words of whoever wrote its file. */
  setupNotes?: string[] | null;
  /** The agent's reading aid: item indexes under names, each item in one group. */
  groups?: { name: string; items: number[] }[] | null;
  /** What approving does, by kind, read by the server from the items (never from the agent's words). */
  consequences?: { item: number; kind: "access" | "instructions" | "information" | "running" | "costs" | "loss" | "unclassified" }[];
};

/**
 * The names an item reads its ids by, wherever the card shows it: a field as the items before it leave it (`fieldNames`),
 * with its name now (`now`) shown apart beside it, so neither the card's order, nor its groups, nor a field named like that
 * note can make it read as another field.
 */
export function namesAt(names: ProposalView["names"], item: ProposalView["items"][number]): ProposalView["names"] {
  if (!item.fieldNames) return names;
  const renamed = Object.entries(item.fieldNames).flatMap(([id, name]) => (names[id] ? [[id, { ...names[id], name, now: names[id].name }] as const] : []));
  return { ...names, ...Object.fromEntries(renamed) };
}

/** A field's name now, beside the name an item reads it under: a note of the card's, set apart from any name. */
function NowCalled({ name }: { name: string }) {
  const { t } = useTranslation("questions");
  return (
    <>
      {" "}
      <span className="text-faint italic">({t("proposal.fieldNow", { name })})</span>
    </>
  );
}

/** The writes that can't be undone: their item says so. */
export const IRREVERSIBLE = new Set(["tables_delete", "fields_delete", "fields_retype", "tools_delete", "agents_delete"]);

/** The text of `key` in the questions namespace when there is one (an unknown tool or field shows as it is named). */
export function useWord() {
  const { t, i18n } = useTranslation("questions");
  // A key known only at run time: i18next types its result as a detailed one, but it is the text.
  return (key: string, fallback: string, values?: Record<string, unknown>) =>
    i18n.exists(`questions:${key}`) ? (t(key as never, values as never) as unknown as string) : fallback;
}

/** What naming an agent on another's consult list gives each of them (`ConsultList` says it too; its own translation will read `questions:consultLine`). */

/** An agent's consult entries: each agent by name, whether it asks first, and what the pair can do. */
export function Consults({ value, items, names }: { value: unknown; items: Items; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const entries = Array.isArray(value) ? value.filter((e): e is { agentId: unknown } => typeof e === "object" && e !== null) : [];
  if (entries.length === 0) return <span className="text-faint">{t("proposal.none")}</span>;
  return (
    <span className="flex flex-col gap-1">
      {entries.map((e, i) => (
        <span key={i}>
          <Id value={e.agentId} items={items} names={names} />
        </span>
      ))}
      <span className="text-muted">{t("consultLine")}</span>
    </span>
  );
}
type Items = ProposalView["items"];

/** An agent's consult or escalation mode in words: auto grants every agent it may consult, or every member with a profile, so it says so. */
export function ConsultMode({ value, people }: { value: unknown; people?: boolean }) {
  const word = useWord();
  return <span>{people ? word(`proposal.escalateModes.${String(value)}`, String(value)) : word(`proposal.consultModes.${String(value)}`, String(value))}</span>;
}

/** An agent's self-learning targets in words; writing the workspace's memory says what it does. */
export function Targets({ value }: { value: unknown }) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const targets = Array.isArray(value) ? value : [];
  if (targets.length === 0) return <span className="text-faint">{t("proposal.nothing")}</span>;
  return (
    <span className="flex flex-col gap-1">
      {targets.map((target, i) => (
        <span key={i}>{word(`proposal.targets.${String(target)}`, String(target))}</span>
      ))}
      {targets.includes("workspace") && <span className="text-muted">{t("proposal.workspaceLine")}</span>}
    </span>
  );
}

/** `{ "$item": n }`: what item `n` of the same proposal creates; with `$field`, the Name field of the table it creates. */
type ItemRefValue = { $item: number; $field?: "Name" };
export const isItemRef = (value: unknown): value is ItemRefValue =>
  typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { $item?: unknown }).$item === "number";

/** Whether another item makes a thing of the same kind and name: only its number tells them apart. */
export function sharesName(items: Items, at: number, names: ProposalView["names"]): boolean {
  const name = nameOf(items[at], names);
  return name !== undefined && items.some((other, i) => i !== at && other.creates === items[at]?.creates && nameOf(other, names) === name);
}

/** What an item calls what it creates: its name, a server's, a catalog tool's entry's; none when it gives none (a reference). */
export function nameOf(item: Items[number] | undefined, names: ProposalView["names"]): string | undefined {
  const input = (item?.input ?? {}) as { name?: unknown; server?: unknown; catalogId?: unknown };
  const name = input.name ?? input.server ?? (typeof input.catalogId === "string" ? names[input.catalogId]?.name : undefined);
  return typeof name === "string" && name !== "" ? name : undefined;
}

/** Set where a block summarises the proposal (the closed card's "On approval"): a new thing is named without its item's number. */
export const PlainRefs = createContext(false);

/** Set on a release-notes fix's "On approval": a thing by its name alone, its id left to the full definition below. */
export const NamesOnly = createContext(false);

/** Inside a workspace team's item: its people are read by name alone, as the team is. */
const PeopleByName = createContext(false);

/**
 * A reference to an earlier item: before it is made, the new thing by the name its item gives it, its number beside it (by its
 * number alone when it gives none); once made, by its number and the name it has.
 */
function ItemRef({ value, items, names }: { value: ItemRefValue; items: Items; names: ProposalView["names"] }) {
  const { t, i18n } = useTranslation("questions");
  const word = useWord();
  const at = value.$item;
  const item = items[at];
  const made = value.$field ? item?.nameFieldId : item?.createdId;
  const name = made ? undefined : nameOf(item, names);
  // Two new things of a kind called alike are told apart by their numbers, wherever they are named.
  const plain = use(PlainRefs) && !sharesName(items, at, names);
  // Once made, it is the thing itself; before, the new thing by its name: the number only where nothing else names it.
  if (plain && made && !value.$field) return <Ref id={made} names={names} />;
  if (name !== undefined) {
    const kind = `proposal.${plain ? "newRefPlain" : "newRef"}.${item?.creates}`;
    const key = value.$field
      ? `proposal.${plain ? "newRefPlain" : "newRef"}.nameField`
      : i18n.exists(`questions:${kind}`)
        ? kind
        : `proposal.${plain ? "newRefPlain" : "newRef"}.thing`;
    // The agent's text in an element of its own: no character in it can move the item's number beside it.
    return (
      <span>
        <Trans t={t} i18nKey={key as never} values={{ n: at + 1 }} components={[<bdi>{name}</bdi>]} />
      </span>
    );
  }
  const what = value.$field
    ? t("proposal.itemRef.nameField", { n: at + 1 })
    : word(`proposal.itemRef.${item?.creates}`, t("proposal.itemRef.thing", { n: at + 1 }), { n: at + 1 });
  return <span>{made ? <Trans t={t} i18nKey="proposal.itemRefMade" values={{ what }} components={[<Ref id={made} names={names} />]} /> : what}</span>;
}

/** An id, or a reference to an earlier item where an id goes. */
export function Id({ value, items, names }: { value: unknown; items: Items; names: ProposalView["names"] }) {
  return isItemRef(value) ? <ItemRef value={value} items={items} names={names} /> : <Ref id={String(value)} names={names} />;
}

/** Read by name alone: a table, a field, a row or a team by its id tells a person nothing. */
const BY_NAME = new Set(["table", "field", "row", "team"]);
const DELETED = { tbl: "proposal.deleted.table", fld: "proposal.deleted.field", row: "proposal.deleted.row", team: "proposal.deleted.team" } as const;

/** A row by what it is called, opening it in its table: two rows may be called the same. */
function RowName({ id, tableId, name }: { id: string; tableId?: string; name: string }) {
  const { t } = useTranslation("questions");
  const label = name || t("proposal.untitledRow");
  if (!tableId) return label;
  return (
    <Link to="/settings/data/$tableId" params={{ tableId }} search={{ row: id }} target="_blank" className="underline underline-offset-2">
      {label}
    </Link>
  );
}

function Ref({ id, names }: { id: string; names: ProposalView["names"] }) {
  const text = useText();
  const { t } = useTranslation("questions");
  const found = names[id];
  const namesOnly = use(NamesOnly);
  const byName = use(PeopleByName);
  const prefix = id.split("_")[0]!;
  if (!found && Object.hasOwn(DELETED, prefix)) return <span className="text-faint">{t(DELETED[prefix as keyof typeof DELETED])}</span>;
  if (!found && id === HIDDEN_TABLE) return <span>{t("proposal.hiddenTable")}</span>;
  if (!found) {
    return (
      <span role="alert" className="font-medium text-danger">
        {t("proposal.notYours", { id })}
      </span>
    );
  }
  return (
    <span>
      {found.kind === "row" ? <RowName id={id} tableId={found.tableId} name={found.name} /> : found.name}
      {found.now ? <NowCalled name={found.now} /> : null}
      {found.detail ? ` (${text(found.detail)})` : ""}
      {!BY_NAME.has(found.kind) && !namesOnly && !(byName && found.kind === "person") && (
        <>
          {" "}
          <span className="font-mono text-[12px] text-faint">{id}</span>
        </>
      )}
    </span>
  );
}

/** A table-change trigger's config in words, its table and fields read by name. */
export function ChangeConfig({
  config,
  items,
  names,
}: {
  config: { tableId?: unknown; operations?: unknown; fields?: unknown; conditions?: unknown };
  items: Items;
  names: ProposalView["names"];
}) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const format = useFormat();
  const job = config.tableId === "job";
  const words = job ? "jobOperations" : "operations";
  const operations = Array.isArray(config.operations) ? config.operations.map((o) => word(`proposal.${words}.${String(o)}`, String(o))) : [];
  const fields = Array.isArray(config.fields) ? config.fields.filter((f) => typeof f === "string" || isItemRef(f)) : null;
  const conditions = conditionsOf(config.conditions);
  return (
    <span className="flex flex-col gap-1">
      <span>
        {job ? (
          t("proposal.job")
        ) : (
          // A reference already says what it is ("the new table “Tasks” (item 1)"): "the table" isn't said twice.
          <Trans
            t={t}
            i18nKey={isItemRef(config.tableId) ? "proposal.changeRef" : "proposal.changeTable"}
            components={[<Id value={config.tableId} items={items} names={names} />]}
          />
        )}
      </span>
      <span>{operations.length ? t("proposal.when", { what: format.listOr(operations) }) : t("proposal.whenNothing")}</span>
      {fields && operations.length > 0 && (config.operations as unknown[]).includes("updated") && (
        <span className="flex flex-col">
          {t("proposal.onlyWhen")}
          {fields.map((id, i) => (
            <Id key={i} value={id} items={items} names={names} />
          ))}
        </span>
      )}
      {conditions.length > 0 && <ConditionList title={t("proposal.onlyIf")} conditions={conditions} items={items} names={names} />}
    </span>
  );
}

type Condition = { fieldId?: unknown; op?: unknown; value?: unknown };
const conditionsOf = (list: unknown): Condition[] => (Array.isArray(list) ? (list as Condition[]).filter((c) => typeof c?.op === "string") : []);

/** Conditions on a row's values under their title, each field by name, its operator, and its value where it counts. */
function ConditionList({ title, conditions, items, names }: { title: string; conditions: Condition[]; items: Items; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const { t: td, i18n } = useTranslation("data");
  return (
    <span className="flex flex-col">
      {title}
      {conditions.map((c, i) => (
        <span key={i}>
          <Id value={c.fieldId} items={items} names={names} />{" "}
          {i18n.exists(`data:view.op.${String(c.op)}`) ? td(`view.op.${String(c.op) as "is"}`) : String(c.op)}
          {takesValue(c.op as FilterOp) && typeof c.value === "string" && (
            // Quoted, its spaces kept: a trailing space changes what the condition matches.
            <span className="whitespace-pre-wrap">{t("proposal.quoted", { value: c.value })}</span>
          )}
        </span>
      ))}
    </span>
  );
}

/** A trigger's check on what each Job leaves behind: the table it must add or change a row in, the conditions on its row. */
function DoneWhenView({ value, items, names }: { value: unknown; items: Items; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const check = value as { wroteIn?: unknown; rowMeets?: unknown } | null;
  const rowMeets = conditionsOf(check?.rowMeets);
  if (!check || (check.wroteIn === undefined && rowMeets.length === 0)) return <span className="text-faint">{t("proposal.doneWhen.none")}</span>;
  return (
    <span className="flex flex-col gap-1">
      {check.wroteIn !== undefined && (
        <span>
          <Trans t={t} i18nKey="proposal.doneWhen.wrote" components={[<Id value={check.wroteIn} items={items} names={names} />]} />
        </span>
      )}
      {rowMeets.length > 0 && <ConditionList title={t("proposal.doneWhen.row")} conditions={rowMeets} items={items} names={names} />}
    </span>
  );
}

/** All that is said of an item that writes to a table its reader may not open. */
export function ManagersOnlyItem() {
  const { t } = useTranslation("questions");
  return <p className="mt-1 text-[13px]">{t("proposal.managersOnly")}</p>;
}

/** The sentence each kind of item reads as, with its variant: whole, with values interpolated (`proposal.sentences`). */
function variantOf(item: Items[number]): string {
  const input = (item.input ?? {}) as Record<string, unknown>;
  if (item.tool === "tables_set_primitive") return input.primitive ? "_on" : "_off";
  if (item.tool === "agents_set_tool_permission") return `_${String(input.permission)}`;
  if (item.tool === "fields_create") return input.referencesTableId ? "_names" : "";
  if (item.tool === "plugins_add_server") return input.url ? "" : "_runner";
  if (item.tool === "workspace_create_team") return Array.isArray(input.people) && input.people.length ? "_people" : "";
  if (item.tool === "workflows_save") return input.id ? "_version" : "";
  if (item.tool === "spending_set_plan_limit") return input.percent === null ? "_remove" : "";
  if (item.tool === "skills_write") return input.kind === "change" ? "_change" : "_create";
  // The place the write lands, from the same function (`memoryPlace`): none when scope and table contradict (refused when proposed).
  if (item.tool === "memory_add" || item.tool === "memory_update" || item.tool === "memory_remove") {
    const place = memoryPlace(input);
    return "error" in place ? "" : `_${place.scope}`;
  }

  return "";
}

/** What an item does, in one sentence: references by name (`<0/>`, `<1/>`, in the order of the item's `refs`), the rest as values. */
export function Sentence({ item, items, names, orTitle }: { item: Items[number]; items: Items; names: ProposalView["names"]; orTitle?: boolean }) {
  const { t, i18n } = useTranslation("questions");
  const word = useWord();
  const format = useFormat();
  const windowName = useWindowName();
  const fieldType = useFieldTypeLabel();
  if (item.contentRemoved) return <p className="mt-1 text-[13px] text-muted">{t("proposal.contentRemoved")}</p>;
  const key = `proposal.sentences.${item.tool}${variantOf(item)}`;
  const count = typeof (item.input as { maxWorking?: unknown } | null)?.maxWorking === "number" ? (item.input as { maxWorking: number }).maxWorking : undefined;
  if (!i18n.exists(`questions:${key}`, { count }))
    return orTitle ? <p className="mt-1 text-[13px]">{word(`proposal.titles.${item.tool}`, item.tool)}</p> : null;
  const input = (item.input ?? {}) as Record<string, unknown>;
  const ids = item.refs.filter((k) => typeof input[k] === "string" || isItemRef(input[k]));
  const values: Record<string, unknown> = {
    ...input,
    ...(item.tool === "marketplaces_add" && (item.shown as { url?: string } | undefined)?.url ? { url: (item.shown as { url: string }).url } : {}),
  };
  if (item.tool === "workspace_create_team" && Array.isArray(input.people))
    values.people = format.list(input.people.map((id) => names[String(id)]?.name ?? String(id)));
  if (typeof input.type === "string" && item.tool.startsWith("fields_")) values.type = fieldType(input.type as FieldType);
  if (item.tool === "spending_set_plan_limit") {
    // Its key: a length in minutes, then a model's name, which may hold a colon too.
    const [, minutes, model] = /^(\d+)(?::(.*))?$/.exec(String(input.window)) ?? [];
    values.subscription = input.harness === "codex" ? "ChatGPT" : "Claude";
    values.window = windowName({ minutes: Number(minutes), model });
    values.percent = format.number(Number(input.percent) / 100, { style: "percent" });
  }
  return (
    <p className="mt-1 text-[13px]">
      <Trans
        t={t}
        i18nKey={key as never}
        count={count}
        values={values}
        components={ids.map((k) => (
          <Id value={input[k]} items={items} names={names} />
        ))}
      />
    </p>
  );
}

/** An id an item points at that names nothing of the person's: its group opens, so the warning shows. */
export const namesForeign = (proposal: ProposalView, index: number) => {
  const item = proposal.items[index]!;
  const input = (item.input ?? {}) as Record<string, unknown>;
  // Every place an id is read by name: the item's refs, consulted agents, a parent table, a trigger's table, fields and tool.
  const consulted = Array.isArray(input.consults) ? input.consults.map((e) => (e as { agentId?: unknown } | null)?.agentId) : [];
  const parent = (input.parent as { tableId?: unknown } | null | undefined)?.tableId;
  const config = (input.config ?? {}) as { kind?: unknown; tableId?: unknown; fields?: unknown; conditions?: unknown; toolId?: unknown };
  const conditioned = Array.isArray(config.conditions) ? config.conditions.map((c) => (c as { fieldId?: unknown } | null)?.fieldId) : [];
  const watched =
    config.kind === "primitive" && config.tableId !== "job" ? [config.tableId, config.fields, ...conditioned] : config.kind === "poll" ? [config.toolId] : [];
  return [...item.refs.map((key) => input[key]), ...consulted, parent, ...watched]
    .flat()
    .some((v) => typeof v === "string" && v !== "all" && !proposal.names[v]);
};

/** The values of a row, each under the name of its field. */
function Cells({ cells, items, names }: { cells: NonNullable<Items[number]["cells"]>; items: Items; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  if (cells.length === 0) return <span className="text-faint">{t("proposal.none")}</span>;
  return (
    <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-lg bg-hover p-2">
      {cells.map(({ field, now, value, text, tableId }, i) => (
        <div key={i} className="contents">
          <dt className={field === null ? "text-faint" : "text-muted"}>
            {field ?? t("proposal.deleted.field")}
            {now ? <NowCalled name={now} /> : null}
          </dt>
          <dd className="min-w-0">
            {value === null || (Array.isArray(value) && value.length === 0) ? (
              <span className="text-faint">{t("proposal.empty")}</span>
            ) : text === null ? (
              <span className="text-faint">{t("proposal.deleted.value")}</span>
            ) : tableId !== undefined && typeof value === "string" ? (
              <RowName id={value} tableId={tableId} name={text ?? ""} />
            ) : typeof value === "number" ? (
              // Exactly as it will be saved.
              String(value)
            ) : (
              <Value name="" value={text === undefined ? value : text || t("proposal.untitledRow")} items={items} names={names} isRef={false} address={false} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Who a schedule's Jobs and subscription are: the item's ownership asks, shown as their own line when the card can say it. */
const OWNERSHIP = new Set(["takeOver", "workspaceKey"]);

/** The settings of a trigger that do nothing on each kind of it, as the engine reads them (`engine/scheduler.ts`). */
const UNUSED: Record<string, string[]> = {
  manual: ["concurrency", "rateCap", "workspaceKey"],
  schedule: ["rateCap"],
  primitive: ["workspaceKey"],
  poll: ["workspaceKey"],
  webhook: ["workspaceKey"],
};

/** The settings an item gives that do nothing for what starts it; none when the card can't tell what does. */
function unusedOf(item: Items[number], items: Items): string[] {
  type Input = { id?: unknown; config?: { kind?: string }; def?: { trigger?: { type?: string } } } | null;
  const input = item.input as Input;
  // Whose a workflow is, and its key, are its schedule's.
  if (item.tool === "workflows_save") return input?.def?.trigger?.type === "manual" ? [...OWNERSHIP] : [];
  if (item.tool !== "triggers_create" && item.tool !== "triggers_update") return [];
  // A change that leaves its config out: the trigger's as it is now, or as the item that creates it gives it.
  const made = isItemRef(input?.id) ? (items[input.id.$item]?.input as Input) : null;
  const config = input?.config ?? (item.before as Input | undefined)?.config ?? made?.config;
  return UNUSED[config?.kind ?? ""] ?? [];
}

type Shown = { runsOn?: { owner: string | null; workspaceKey: boolean }; owner?: string | null; newSchedule?: true };
type RunsOnWords = { label: "label" | "whose"; before: string | null; after: string; takesOver: boolean };

/**
 * What a schedule runs on once the item is made, beside what it runs on now (read when it was proposed): "Workspace model key →
 * Your subscription". A new schedule is its approver's unless put on the key; another trigger taken over changes only whose its
 * Jobs are. Null when the item changes neither, or the card can't say it: its fields are then shown as they are.
 */
function runsOnOf(item: Items[number], t: TFunction<"questions">): RunsOnWords | null {
  const input = (item.input ?? {}) as { takeOver?: unknown; workspaceKey?: unknown; config?: { kind?: unknown } };
  const shown = (item.shown ?? {}) as Shown;
  const takesOver = input.takeOver === true;
  const onKey = (key: boolean) => (key ? t("proposal.runsOn.key") : null);
  const made = (item.tool === "triggers_create" && input.config?.kind === "schedule") || shown.newSchedule;
  if (made) return { label: "label", before: null, after: onKey(input.workspaceKey === true) ?? t("proposal.runsOn.yours"), takesOver: false };
  if (item.tool === "triggers_update" && shown.owner !== undefined && takesOver)
    return {
      label: "whose",
      before: shown.owner ? t("proposal.runsOn.theirJobs", { name: shown.owner }) : null,
      after: t("proposal.runsOn.yourJobs"),
      takesOver,
    };
  const was = shown.runsOn;
  if (!was || (input.takeOver === undefined && input.workspaceKey === undefined)) return null;
  const before = onKey(was.workspaceKey || !was.owner) ?? t("proposal.runsOn.theirs", { name: was.owner });
  const key = typeof input.workspaceKey === "boolean" ? input.workspaceKey : was.workspaceKey;
  // Off the key without taking it over is approved only by its owner: their own subscription.
  const after = onKey(key) ?? (takesOver || input.workspaceKey === false ? t("proposal.runsOn.yours") : before);
  return { label: "label", before, after, takesOver };
}

function RunsOnLine({ words }: { words: RunsOnWords }) {
  const { t } = useTranslation("questions");
  return (
    <div className="contents">
      <dt className="mt-2 text-muted @md:mt-0">{t(`proposal.runsOn.${words.label}`)}</dt>
      <dd className="min-w-0">
        {words.before === null ? words.after : `${words.before} → ${words.after}`}
        {words.takesOver && <span className="block text-muted">{t("proposal.runsOn.takesOver")}</span>}
      </dd>
    </div>
  );
}

/** A field of an agent that an update gives, as it is now and as it becomes (kept visible when equal: nothing is hidden by comparing with the live row). */
function Change({
  before,
  after,
  diffOf: [was, now],
  ...rest
}: {
  before: unknown;
  after: unknown;
  /** The two values as they came, which the diff compares (`LineDiff` writes out its lines). */
  diffOf: [unknown, unknown];
  name: string;
  items: Items;
  names: ProposalView["names"];
  isRef: boolean;
}) {
  const { t } = useTranslation("questions");
  const diff =
    typeof was === "string" && typeof now === "string" && (was.includes("\n") || now.includes("\n") || was.length > 80 || now.length > 80)
      ? lineDiff(was, now)
      : null;
  if (diff) return <LineDiff lines={diff} />;
  const show = (value: unknown) =>
    rest.name === "selfLearning" ? (
      <Targets value={value} />
    ) : rest.name === "consultMode" || rest.name === "escalateMode" ? (
      <ConsultMode value={value} people={rest.name === "escalateMode"} />
    ) : (
      <Value {...rest} value={value} address={false} />
    );
  return (
    <span className="flex flex-col gap-1">
      <span>
        <span className="text-muted">{t("proposal.was")} </span>
        {show(before)}
      </span>
      <span>
        <span className="text-muted">{t("proposal.becomes")} </span>
        {show(after)}
      </span>
    </span>
  );
}

export function Value({
  name,
  value,
  items,
  names,
  isRef,
  address,
}: {
  name: string;
  value: unknown;
  items: Items;
  names: ProposalView["names"];
  isRef: boolean;
  address: boolean;
}) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const format = useFormat();
  const describeSchedule = useDescribeSchedule();
  const list = Array.isArray(value) ? value : null;
  // A row's cells, by field: shown as they are, whatever their fields are called, never read as a setting below.
  if (name === "values")
    return <pre className="whitespace-pre-wrap break-words rounded-lg bg-hover p-2 font-mono text-[12.5px]">{JSON.stringify(value, null, 2)}</pre>;
  if (isItemRef(value)) return <ItemRef value={value} items={items} names={names} />;
  // Read by name, never taken on trust ("all" tables is not an id).
  if (isRef && value !== "all") {
    const ids = (list ?? [value]).filter((v) => typeof v === "string" || isItemRef(v));
    if (ids.length === 0) return <span className="text-faint">{t("proposal.none")}</span>;
    return (
      <span className="flex flex-col">
        {ids.map((id, i) => (
          <Id key={i} value={id} items={items} names={names} />
        ))}
      </span>
    );
  }
  if (typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "primitive")
    return <ChangeConfig config={value} items={items} names={names} />;
  const schedule = value as { kind?: unknown; cron?: unknown; timezone?: unknown } | null;
  if (typeof value === "object" && schedule?.kind === "schedule" && typeof schedule.cron === "string" && typeof schedule.timezone === "string") {
    const { cron, timezone } = schedule as { cron: string; timezone: string };
    // In words, and exactly as it will be saved.
    return (
      <span className="flex flex-col">
        <span>{describeSchedule(cron, timezone)}</span>
        <span className="font-mono text-[12px] text-faint">
          {cron} · {timezone}
        </span>
      </span>
    );
  }
  // A poll's tool read by name, or as the item that adds it; the rest of its config as it is.
  if (typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "poll") {
    const { toolId, ...rest } = value as { toolId: unknown };
    return (
      <span className="flex flex-col gap-1">
        <span>
          <Trans t={t} i18nKey="proposal.polls" components={[<Id value={toolId} items={items} names={names} />]} />
        </span>
        <pre className="whitespace-pre-wrap break-words rounded-lg bg-hover p-2 font-mono text-[12.5px]">{JSON.stringify(rest, null, 2)}</pre>
      </span>
    );
  }
  // A primitive table's parent: a table, and whether every row must name one.
  if (typeof value === "object" && value !== null && "tableId" in value && "required" in value) {
    const parent = value;
    return (
      <span>
        {parent.required === true ? (
          <Trans t={t} i18nKey="proposal.parentRequired" components={[<Id value={parent.tableId} items={items} names={names} />]} />
        ) : (
          <Id value={parent.tableId} items={items} names={names} />
        )}
      </span>
    );
  }
  if (name === "doneWhen") return <DoneWhenView value={value} items={items} names={names} />;
  if (name === "rateCap" && typeof value === "number") return <span>{t("proposal.rateCap", { value: format.number(value) })}</span>;
  if (name === "concurrency" && typeof value === "string") return <span>{word(`proposal.concurrency.${value}`, value)}</span>;
  if (name === "kind" && typeof value === "string") return <span>{word(`proposal.marketKinds.${value}`, value)}</span>;
  // A choice field's choices by their labels, never as JSON.
  if (name === "choices" && list && list.every((v) => typeof v === "object" && v !== null && typeof (v as { label?: unknown }).label === "string")) {
    return <span>{list.length ? format.list(list.map((c) => (c as { label: string }).label)) : <span className="text-faint">{t("proposal.none")}</span>}</span>;
  }
  if (address && typeof value === "string") {
    // The whole address, and the host it reaches set apart: that is where calls will go.
    const host = URL.parse(value)?.host;
    return (
      <span className="flex flex-col">
        <span className="break-all font-mono text-[12.5px]">{value}</span>
        <span>
          <Trans t={t} i18nKey="proposal.callsGo" values={{ host: host ?? t("proposal.unreadable") }} components={[<span className="font-medium" />]} />
        </span>
      </span>
    );
  }
  if (typeof value === "string") {
    // Shown whole, however long: this is what the owner approves.
    return value.includes("\n") || value.length > 80 ? (
      <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed">{value}</pre>
    ) : (
      <span>{value === "" ? <span className="text-faint">{t("proposal.empty")}</span> : value}</span>
    );
  }
  // A model or an effort cleared: the harness's own applies.
  if (value === null && (name === "model" || name === "effort")) return <span className="text-faint">{t("proposal.harnessDefault")}</span>;
  if (typeof value === "boolean") return <span>{value ? t("proposal.yes") : t("proposal.no")}</span>;
  if (list && list.every((v) => typeof v === "string"))
    return <span>{list.length ? format.list(list) : <span className="text-faint">{t("proposal.none")}</span>}</span>;
  return <pre className="whitespace-pre-wrap break-words rounded-lg bg-hover p-2 font-mono text-[12.5px]">{JSON.stringify(value, null, 2)}</pre>;
}

type Budget = { period: "day" | "month"; cents: number } | null;
type Price = { free: true } | { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
/** What a proposed lowering would pause now: running Jobs past a limit per Job, or a budget's work once its spend reaches it. */
type Pauses = { jobs: number } | { spentMicros: number; resetsAt: string };

/** Proposals of what the workspace may spend: each is one line, the setting as it is now and as it becomes. */
export const SPENDING = new Set([
  "spending_set_budget",
  "spending_set_job_limit",
  "spending_set_price",
  "spending_set_time_zone",
  "spending_set_runner_plan_limit",
]);

/** What only someone who manages the workspace can approve too, though it shows as any other item: the checkpoint and the teams. */
const MANAGERS = new Set(["workspace_set_checkpoint", "workspace_create_team", "workspace_update_team", "workspace_delete_team"]);

/** Whether an item is a change only someone who manages the workspace can approve. */
export const forManagers = (item: Items[number]) => SPENDING.has(item.tool) || MANAGERS.has(item.tool);

/**
 * A change of what the workspace may spend, as one sentence with its before and after ("Raise Mail
 * triage's daily budget from $10 to $20"), its subject named as the server read it when it was
 * proposed, and what a lowering would pause.
 */
export function SpendingLine({ item }: { item: Items[number] }) {
  const { t } = useTranslation("questions");
  // Keys known only at run time: i18next types its result as a detailed one, but it is the text.
  const say = (key: string, values?: Record<string, unknown>) => t(`proposal.spending.${key}` as never, values as never) as unknown as string;
  const format = useFormat();
  const plan = usePlanLimitText();
  const { change, before } = item.input as { change: Record<string, unknown>; before: unknown };
  const shown = (item.shown ?? {}) as { name?: string; agent?: string; inherits?: number; pauses?: Pauses };
  // A trigger with its agent and its id, as every other item names one: two agents' triggers may share a name.
  const name = shown.agent ? `${shown.name ?? ""} ${say("ofAgent", { agent: shown.agent })}` : (shown.name ?? "");
  const triggerId = typeof change.triggerId === "string" ? change.triggerId : null;
  const money = (cents: number) => format.money.limit(cents);
  // A rate in millionths of a dollar per million tokens, exact to the millionth, as the price form shows it.
  const rate = (micros: number) =>
    format.number(micros / 1_000_000, { style: "currency", currency: "USD", minimumFractionDigits: micros % 1_000_000 ? 2 : 0, maximumFractionDigits: 6 });
  const budget = (b: NonNullable<Budget>) => say(`amount_${b.period}`, { amount: money(b.cents) });
  const rates = (p: Price) =>
    p === null
      ? say("listPrice")
      : "free" in p
        ? say("free")
        : say("rates", { input: rate(p.input), output: rate(p.output), cacheRead: rate(p.cacheRead), cacheWrite: rate(p.cacheWrite) });
  let line: string;
  let after = "";
  if (item.tool === "spending_set_budget") {
    const scope = change.scope as "workspace" | "agent" | "trigger";
    const next: Budget =
      scope === "workspace" ? (change.cents === null ? null : { period: "month", cents: change.cents as number }) : (change.budget as Budget);
    const was = before as Budget;
    const subject = (period?: "day" | "month") => say(`budget.${scope}${period ? `_${period}` : ""}`, { name });
    if (!next) line = say("remove", { subject: subject(), before: was ? budget(was) : say("none") });
    else if (was && was.period === next.period) {
      line = say(next.cents >= was.cents ? "raise" : "lower", {
        subject: subject(next.period),
        before: money(was.cents),
        after: money(next.cents),
      });
      after = money(next.cents);
    } else {
      line = say("set", { subject: subject(), after: budget(next), before: was ? budget(was) : say("none") });
      after = budget(next);
    }
  } else if (item.tool === "spending_set_job_limit") {
    const scope = change.scope as "workspace" | "agent" | "trigger";
    const subject = say(`jobLimit.${scope}`, { name });
    const next = change.cents as number | null;
    const was = before as number | null;
    // What its Jobs inherit, as the server read it: the limit that holds them once it sets none.
    const inherited = shown.inherits === undefined ? say("inherited") : say("inheritedAmount", { amount: money(shown.inherits) });
    // Its override taken back: the limit its Jobs go from and to, as the server read both.
    if (next === null && was !== null && shown.inherits !== undefined) line = say("inheritFrom", { subject, before: money(was), after: money(shown.inherits) });
    else if (next === null) line = say("inherit", { subject, before: was === null ? inherited : money(was) });
    else if (was === null) line = say("set", { subject, after: money(next), before: inherited });
    else line = say(next >= was ? "raise" : "lower", { subject, before: money(was), after: money(next) });
  } else if (item.tool === "spending_set_price") {
    // The endpoint the price is approved for, as the server read it with its binding.
    const at = (item.shown as { at?: string } | undefined)?.at;
    const values = { model: String(change.model), harness: name, at, after: rates(change.price as Price), before: rates(before as Price) };
    line = say(at ? "priceAt" : "price", values);
  } else if (item.tool === "spending_set_runner_plan_limit") {
    const share = (n: unknown) => (typeof n === "number" ? plan.percent(n) : say("none"));
    line = say(change.percent === null ? "runnerPlanLimitRemove" : "runnerPlanLimit", {
      runner: name,
      subscription: plan.subscription(String(change.harness)),
      window: plan.window(String(change.window)),
      after: share(change.percent),
      before: share(before),
    });
  } else {
    line = say("timeZone", { after: String(change.timeZone), before: String(before) });
  }
  const pauses = shown.pauses;
  const pausing = !pauses
    ? null
    : "jobs" in pauses
      ? say("pausesJobs", { count: pauses.jobs })
      : say("pausesBudget", { spent: format.money.spend(pauses.spentMicros), after, date: format.dateTime(pauses.resetsAt) });
  return (
    <div className="mt-1 text-[13px]">
      <p className="font-medium">
        {line}
        {triggerId && (
          <>
            {" "}
            <span className="font-mono text-[12px] text-faint">{triggerId}</span>
          </>
        )}
      </p>
      {pausing && <p className="mt-1 text-danger">{pausing}</p>}
    </div>
  );
}

/** What a deletion or a type change takes with it (work a budget holds, forms, files), as the server read it when it was proposed; and what a new agent would be given (`ProposalGrants`). */
export function Losses({ item }: { item: Items[number] }) {
  const { t } = useTranslation(["questions", "data"]);
  const say = (key: string, values?: Record<string, unknown>) => t(`proposal.spending.${key}` as never, values as never) as unknown as string;
  const format = useFormat();
  const shown = (item.shown ?? {}) as {
    budget?: { period: "day" | "month"; cents: number; reached: boolean; resetsAt: string; jobs?: number; items?: number };
    pausedJobs?: number;
    forms?: number;
    files?: number;
    built?: number;
  };
  const lines: string[] = [];
  if (item.tool === "triggers_delete" && shown.forms) lines.push(say("deletedForms", { count: shown.forms }));
  if (item.tool === "triggers_delete" && shown.built) lines.push(say("deletedBuilt", { count: shown.built }));
  const b = shown.budget;
  if (item.tool === "triggers_delete" && b) {
    const values = { budget: say(`amount_${b.period}`, { amount: format.money.limit(b.cents) }), date: format.dateTime(b.resetsAt) };
    if (!b.reached) lines.push(say("deletedBudget", values));
    else {
      lines.push(say("deletedReached", { ...values, count: b.jobs ?? 0 }));
      if (b.items) lines.push(say("deletedItems", { count: b.items }));
    }
  }
  if (item.tool === "agents_delete" && shown.pausedJobs) lines.push(say("agentPaused", { count: shown.pausedJobs }));
  if (item.tool === "fields_retype" && shown.files) lines.push(t("data:retype.files", { count: shown.files }));
  return (
    <>
      {lines.map((line, i) => (
        <p key={i} className="mt-1 text-[13px] font-medium text-danger">
          {line}
        </p>
      ))}
      <ProposalGrants item={item} />
    </>
  );
}

/** What a change of a trigger on hold drops of what waits, in the words of the person's own dialogs (`DropWaiting`, `DeleteTrigger`, `DropsWaiting`). */
export function ItemDrops({ item }: { item: Items[number] }) {
  const { t } = useTranslation("agents");
  const count = item.drops;
  if (!count) return null;
  const off = (item.input as { enabled?: boolean }).enabled === false;
  return (
    <p className="mt-1 text-[13px] font-medium text-danger">
      {item.tool === "triggers_delete"
        ? t("deleteTrigger.waiting", { count })
        : off
          ? `${t("triggers.hold.turnOffTitle", { count })} ${t("triggers.hold.dropText", { count })}`
          : t("sheet.dropsWaiting", { count })}
    </p>
  );
}

/** Whether the item, not decided yet, opens a private trigger whose items the Audit counted. */
export const opensTrigger = (item: Items[number], { status }: ProposalView) =>
  (status === "draft" || status === "asked") && item.tool === "triggers_update" && opensItems(item.before, (item.input as { access?: unknown } | null)?.access);

/** The private accounts the item opens a trigger to: private, as a trigger is that uses one, unless it says the workspace. */
export function ItemAccounts({ item }: { item: Items[number] }) {
  if (!item.accounts) return null;
  const access = openToAll({ access: String((item.input as { access?: unknown }).access) }) ? "workspace" : "private";
  return (
    <p className="mt-1 text-[13px] font-medium">
      <AccountsLine names={item.accounts.map((a) => a.name)} access={access} />
    </p>
  );
}

/** What the card named, sent with its answer: the kinds of what its items drop (`DropLines`), and the private accounts they open a trigger with (`AccountsLine`). Approved, they drop, and use, no other. */
export function cardRead(proposal: ProposalView | null | undefined) {
  const dropKinds = (proposal?.items ?? []).flatMap((entry, item) => {
    const kinds = (["waiting", "polls", "changes"] as const).filter(
      // The sentence an opening shows names what it collected until the change is applied, so a kind empty when read is named too.
      (kind) => entry.privateDrops?.[kind] || (kind !== "changes" && proposal && opensTrigger(entry, proposal)),
    );
    return kinds.length ? [{ item, kinds }] : [];
  });
  const accounts = (proposal?.items ?? []).flatMap((entry, item) =>
    entry.accounts ? [{ item, shown: entry.accounts.map(({ tool, signIn }) => ({ tool, signIn })) }] : [],
  );
  return { ...(dropKinds.length ? { dropKinds } : {}), ...(accounts.length ? { accounts } : {}) };
}

/** The settings of an agent kept as a draft that a draft can't hold, by their keys. */
const notKept = (item: Items[number]) => (item.shown as { notKept?: string[] } | undefined)?.notKept ?? [];

/**
 * `proposal` with its hidden characters written out (`visibleDeep`), but for what the components it reaches compare or run, and
 * write out themselves: a page's code (the preview runs it as approved) and a plugin's native files (`RunsNatively`).
 */
export const shownProposal = (proposal: ProposalView): ProposalView => {
  // Already a shown copy (a card handing it to another): as it is, so nothing is written out twice.
  if (originals.has(proposal)) return proposal;
  const shown = visibleDeep(proposal);
  const copy: ProposalView = {
    ...shown,
    items: shown.items.map((item, i) => {
      const { code, shown: extra } = proposal.items[i]!;
      const native = (extra as { runsNatively?: unknown } | undefined)?.runsNatively;
      return {
        ...item,
        ...(code === undefined ? {} : { code }),
        ...(native === undefined ? {} : { shown: { ...(item.shown as object), runsNatively: native } }),
      };
    }),
  };
  originals.set(copy, proposal);
  return copy;
};

/** Each shown copy's proposal as it came: what is compared (an instruction's diff) is compared as it came. */
const originals = new WeakMap<ProposalView, ProposalView>();
export const originalOf = (proposal: ProposalView) => originals.get(proposal) ?? proposal;

/**
 * The writes of a proposal, each whole: what the owner approves, read from the server and not
 * from the agent's words. `only`: the indexes of one group's items, numbered as in the proposal.
 */
/** A trigger a Job makes that starts by itself, made off unless its item turns it on (`triggers.create`). */
export const madeOff = (item: { tool: string; input?: unknown }): boolean => {
  const input = (item.input ?? {}) as { enabled?: unknown; config?: { kind?: unknown } };
  return item.tool === "triggers_create" && input.config?.kind !== "manual" && input.enabled !== true;
};

/** The private accounts an item opens a trigger to, what opening it deletes, and what waits on a trigger on hold that the item drops. */
const OpensAndDrops = ({ item, proposal }: { item: Items[number]; proposal: ProposalView }) => (
  <>
    <ItemAccounts item={item} />
    <div className="mt-1 text-[13px] font-medium empty:hidden">
      <DropLines drops={item.privateDrops} opens={opensTrigger(item, proposal)} />
    </div>
    <ItemDrops item={item} />
  </>
);

/** `byPerson`: the items a person's own setup makes (a plugin they install), where a trigger is on unless its item says off. */
export function ProposalItems({
  proposal: askedProposal,
  only,
  label: askedLabel,
  byPerson = false,
}: {
  proposal: ProposalView;
  only?: number[];
  label?: string;
  byPerson?: boolean;
}) {
  // Shown with its hidden characters written out (`visibleText`).
  const proposal = shownProposal(askedProposal);
  const asked = originalOf(proposal);
  const label = visibleDeep(askedLabel);
  const { t } = useTranslation("questions");
  const word = useWord();
  const format = useFormat();
  const fieldType = useFieldTypeLabel();
  const text = useText();
  return (
    <>
      {proposal.plugin && !only && (
        <p className="mb-2 text-[13px] text-muted [overflow-wrap:anywhere]">
          <Trans t={t} i18nKey="proposal.recorded" values={{ plugin: proposal.plugin }} components={[<span className="font-medium text-fg" />]} />
        </p>
      )}
      <ol aria-label={label ?? t("proposal.label")} className="@container min-w-0 space-y-4 [overflow-wrap:anywhere]">
        {proposal.items.map((item, i) => {
          const names = namesAt(proposal.names, item);
          const unused = unusedOf(item, proposal.items);
          const runsOn = item.tool.startsWith("triggers_") || (item.tool === "workflows_save" && !unused.length) ? runsOnOf(item, t) : null;
          return only && !only.includes(i) ? null : (
            <PeopleByName value={item.tool.endsWith("_team")} key={i}>
              <li className="rounded-2xl bg-row p-3 @md:p-4">
                <p className="font-heading text-base font-semibold tracking-tight">
                  <span className="mr-1.5 text-accent">{i + 1}.</span>
                  {word(`proposal.titles.${item.tool}`, item.tool)}
                  {item.used && !item.pending && (
                    <span className={`ml-2 text-[12px] font-normal ${item.failed ? "text-danger" : "text-faint"}`}>
                      {item.interrupted ? t("proposal.interrupted") : item.failed ? t("proposal.refused") : t("proposal.done")}
                    </span>
                  )}
                </p>
                {item.managersOnly ? (
                  <ManagersOnlyItem />
                ) : (
                  <>
                    {SPENDING.has(item.tool) ? <SpendingLine item={item} /> : <Sentence item={item} items={proposal.items} names={names} />}
                    {item.reason && <p className="mt-1 text-[13px] text-danger">{text(item.reason)}</p>}
                    <Losses item={item} />
                    <OpensAndDrops item={item} proposal={proposal} />
                    {item.tool === "agents_draft" && notKept(item).length > 0 && (
                      <p className="mt-1 text-[13px] text-muted">
                        {t("proposal.notKept", { fields: format.list(notKept(item).map((key) => word(`proposal.labels.${key}`, key))) })}
                      </p>
                    )}
                    {(byPerson ? (item.input as { enabled?: unknown } | undefined)?.enabled === false : madeOff(item)) && (
                      <p className="mt-1 text-[13px] font-medium">{t("proposal.offUntil")}</p>
                    )}
                    {IRREVERSIBLE.has(item.tool) && <p className="mt-1 text-[13px] font-medium text-danger">{t("proposal.undone")}</p>}
                    {/* A spending change's line, and a limit's on one's own subscription, say the whole item. */}
                    {SPENDING.has(item.tool) || item.tool === "spending_set_plan_limit" ? null : item.tool === "plugins_install" ? (
                      <PluginInstallItem input={asked.items[i]!.input as never} shown={asked.items[i]!.shown as never} />
                    ) : item.tool === "skills_write" ? (
                      <SkillProposal input={asked.items[i]!.input as never} shown={asked.items[i]!.shown as never} />
                    ) : item.tool === "pages_build" ? (
                      <div className="mt-2 flex flex-col gap-2">
                        <PagePowers page={item} names={names} />
                        {proposal.status === "asked" && <PagePreview page={item} />}
                      </div>
                    ) : (
                      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-sm @md:grid-cols-[fit-content(36%)_minmax(0,1fr)] @md:gap-y-2">
                        {Object.entries((item.input ?? {}) as Record<string, unknown>)
                          .filter(
                            ([name]) =>
                              !(item.tools && name === "toolPermissions") &&
                              !(item.tool === "fields_retype" && name === "dryRun") &&
                              // Shown as the checkpoint's before.
                              !(item.tool === "workspace_set_checkpoint" && name === "before") &&
                              !(runsOn && OWNERSHIP.has(name)) &&
                              !unused.includes(name),
                          )
                          .map(([name, value]) => (
                            <div key={name} className="contents">
                              <dt className="mt-2 text-muted @md:mt-0">
                                {word(`proposal.labelsOf.${item.tool}.${name}`, word(`proposal.labels.${name}`, name))}
                              </dt>
                              <dd className="min-w-0">
                                {/* A checkpoint's before is the one proposed, so it stays true once approved. */}
                                {(proposal.status === "draft" || proposal.status === "asked" || item.tool === "workspace_set_checkpoint") &&
                                item.before &&
                                name in item.before ? (
                                  <Change
                                    name={name}
                                    before={item.before[name]}
                                    after={value}
                                    diffOf={[asked.items[i]!.before?.[name], (asked.items[i]!.input as Record<string, unknown>)[name]]}
                                    items={proposal.items}
                                    names={names}
                                    isRef={item.refs.includes(name)}
                                  />
                                ) : name === "toolIds" && item.tools && item.tools.length > 0 ? (
                                  <div className="space-y-2">
                                    {item.tools.map((tool, index) => (
                                      <div key={index} className="flex flex-col gap-1">
                                        <Id value={tool.toolId} items={proposal.items} names={names} />
                                        <span>{t("proposal.runsWithout", { runs: tool.runs.length ? format.list(tool.runs) : t("proposal.none") })}</span>
                                        <span className="text-muted">{t("proposal.othersAsk")}</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : item.tool.startsWith("agents_") && name === "consults" ? (
                                  <Consults value={value} items={proposal.items} names={names} />
                                ) : item.tool.startsWith("agents_") && (name === "consultMode" || name === "escalateMode") ? (
                                  <ConsultMode value={value} people={name === "escalateMode"} />
                                ) : item.tool.startsWith("agents_") && name === "selfLearning" ? (
                                  <Targets value={value} />
                                ) : item.tool.startsWith("fields_") && name === "type" && typeof value === "string" ? (
                                  <span>{fieldType(value as FieldType)}</span>
                                ) : name === "values" && item.cells ? (
                                  <Cells cells={item.cells} items={proposal.items} names={names} />
                                ) : (
                                  <Value
                                    name={name}
                                    // A marketplace's address as the server will read it (GitHub's owner/repo made whole).
                                    value={
                                      item.tool === "marketplaces_add" && name === "url" ? ((item.shown as { url?: string } | undefined)?.url ?? value) : value
                                    }
                                    items={proposal.items}
                                    names={names}
                                    isRef={item.refs.includes(name)}
                                    address={
                                      (item.tool === "tools_add" || item.tool === "plugins_add_server" || item.tool === "marketplaces_add") && name === "url"
                                    }
                                  />
                                )}
                              </dd>
                            </div>
                          ))}
                        {runsOn && <RunsOnLine words={runsOn} />}
                      </dl>
                    )}
                  </>
                )}
              </li>
            </PeopleByName>
          );
        })}
      </ol>
    </>
  );
}
