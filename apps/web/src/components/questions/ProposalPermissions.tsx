import { Brain, ShieldCheck, Table2, Wrench } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { Id, isItemRef, nameOf, sharesName, type ProposalView, useWord } from "./ProposalItems.tsx";

type Item = ProposalView["items"][number];
type Items = ProposalView["items"];
type Names = ProposalView["names"];

/** What one agent item gives its agent, read from its input: only what the item sets. */
export type Grant = {
  /** Who is given it, whatever the item calls the agent: its own item for a new one, its id for another. */
  key: string;
  /** A new agent by its name, an existing one by its id (or a reference to the item that creates it). */
  agent: { name: string } | { id: unknown };
  bundles?: string[];
  /** `all`, or the tables (ids or references to the items that create them): none when empty. */
  tables?: "all" | unknown[];
  learns?: string[];
  runs: { toolId: unknown; runs: string[] }[];
};

/** The grant an item makes, or null when it gives no right (so it is shown as any other change). */
export function grantOf(item: Item, index: number): Grant | null {
  const input = (item.input ?? {}) as Record<string, unknown>;
  const keyOfAgent = (id: unknown) => (isItemRef(id) ? `item:${id.$item}` : `id:${String(id)}`);
  if (item.tool === "agents_set_tool_permission")
    return { key: keyOfAgent(input.agentId), agent: { id: input.agentId }, runs: [{ toolId: input.toolId, runs: [String(input.action)] }] };
  if (item.tool !== "agents_create" && item.tool !== "agents_update") return null;
  const grant: Grant = {
    key: item.tool === "agents_create" ? `item:${index}` : keyOfAgent(input.id),
    agent: item.tool === "agents_create" ? { name: typeof input.name === "string" ? input.name : "" } : { id: input.id },
    bundles: Array.isArray(input.bundles) ? input.bundles.map(String) : undefined,
    // A new agent given no tables gets every one.
    tables: input.dataTables === undefined && item.tool === "agents_update" ? undefined : Array.isArray(input.dataTables) ? input.dataTables : "all",
    learns: Array.isArray(input.selfLearning) ? input.selfLearning.map(String) : undefined,
    runs: (item.tools ?? []).filter((tool) => tool.runs.length > 0),
  };
  return grant.bundles || grant.tables || grant.learns?.length || grant.runs.length ? grant : null;
}

/** A thing an item points at by its name: as the server read it, or the item that creates it; the id itself only where it names nothing. */
export function labelOf(value: unknown, items: Items, names: Names): string | undefined {
  return isItemRef(value) ? nameOf(items[value.$item], names) : typeof value === "string" ? names[value]?.name : undefined;
}

/** A table as the items name it: a new one by its name, unless another of that name is made too, then as everywhere on the card. */
export function TableName({ table, items, names }: { table: unknown; items: Items; names: Names }) {
  const label = isItemRef(table) && !sharesName(items, table.$item, names) ? labelOf(table, items, names) : undefined;
  return <bdi>{label ?? <Id value={table} items={items} names={names} />}</bdi>;
}

/** Elements joined as the language writes a list: "A, B and C". */
export function List({ nodes }: { nodes: ReactNode[] }) {
  const { i18n } = useTranslation();
  const parts = new Intl.ListFormat(i18n.language, { type: "conjunction" }).formatToParts(nodes.map((_, i) => String(i)));
  return parts.map((part, i) => <Fragment key={i}>{part.type === "element" ? nodes[Number(part.value)] : part.value}</Fragment>);
}

/** The value of a row for an agent given none (no table, no permission). */
const NONE = Symbol("none");
const keyOf = (value: unknown) => (isItemRef(value) ? `$item:${value.$item}` : String(value));
type Row = { value: unknown; grants: Grant[] };

/** The grants by what they give: one row for each, with every agent given it. */
function group(grants: Grant[], pick: (grant: Grant) => { key: string; value: unknown }[]): Row[] {
  const rows = new Map<string, Row>();
  for (const grant of grants)
    for (const { key, value } of pick(grant)) {
      const row = rows.get(key) ?? { value, grants: [] };
      // An agent named by two items is one agent.
      if (!row.grants.some((known) => known.key === grant.key)) row.grants.push(grant);
      rows.set(key, row);
    }
  return [...rows.values()];
}

/** The rights the agents get, one line for each (a permission, a table, a memory, a tool's actions) naming the agents given it. */
export function Permissions({ grants, items, names }: { grants: Grant[]; items: Items; names: Names }) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const format = useFormat();
  const sections = [
    {
      icon: ShieldCheck,
      label: t("proposal.labels.bundles"),
      rows: group(grants, (g) => (g.bundles?.length === 0 ? [{ key: "none", value: NONE }] : (g.bundles ?? []).map((value) => ({ key: value, value })))),
      show: (value: unknown) => (value === NONE ? t("proposal.none") : word(`proposal.bundleWords.${String(value)}`, String(value))),
    },
    {
      icon: Table2,
      label: t("proposal.labels.dataTables"),
      rows: group(grants, (g) =>
        g.tables === undefined
          ? []
          : g.tables === "all"
            ? [{ key: "all", value: "all" }]
            : g.tables.length === 0
              ? [{ key: "none", value: NONE }]
              : g.tables.map((value) => ({ key: keyOf(value), value })),
      ),
      show: (value: unknown) =>
        value === "all" ? t("proposal.allTables") : value === NONE ? t("proposal.none") : <Id value={value} items={items} names={names} />,
    },
    {
      icon: Brain,
      label: t("proposal.labels.selfLearning"),
      rows: group(grants, (g) => (g.learns ?? []).map((value) => ({ key: value, value }))),
      show: (value: unknown) => (
        <>
          {word(`proposal.targets.${String(value)}`, String(value))}
          {/* What it writes there steers every agent of the workspace. */}
          {value === "workspace" && <span className="block font-normal text-muted">{t("proposal.workspaceLine")}</span>}
        </>
      ),
    },
    {
      icon: Wrench,
      label: t("proposal.labels.toolIds"),
      rows: group(grants, (g) =>
        g.runs.map((run) => ({ key: JSON.stringify([keyOf(run.toolId), [...run.runs].sort((a, b) => a.localeCompare(b))]), value: run })),
      ),
      show: (value: unknown) => {
        const run = value as Grant["runs"][number];
        return (
          <>
            <Id value={run.toolId} items={items} names={names} />: {t("proposal.runsWithout", { runs: format.list(run.runs) })}
          </>
        );
      },
    },
  ].filter((section) => section.rows.length > 0);
  return (
    <div className="mt-1 flex flex-col gap-2">
      {sections.map(({ icon: Icon, label, rows, show }) => (
        <section key={label}>
          <p className="flex items-center gap-3 text-[0.9375rem] font-medium">
            <Icon aria-hidden className="size-5 shrink-0 text-accent" />
            {label}
          </p>
          <ul className="mt-0.5 ml-8 flex flex-col gap-1">
            {rows.map((row, i) => (
              <li key={i}>
                <span className="block font-medium">{show(row.value)}</span>
                <span className="block text-muted">
                  <List
                    nodes={row.grants.map((g, j) => (
                      <AgentName key={j} grant={g} items={items} names={names} />
                    ))}
                  />
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Who is given it: a new agent by its name, set apart from any existing agent of that name; an existing one as everywhere on the card (name and id). */
function AgentName({ grant, items, names }: { grant: Grant; items: Items; names: Names }) {
  const { t } = useTranslation("questions");
  if ("name" in grant.agent)
    return (
      <>
        <bdi>{grant.agent.name}</bdi>{" "}
        <span className="text-faint">
          ({t(sharesName(items, Number(grant.key.slice(5)), names) ? "proposal.newAgentNumbered" : "proposal.newAgent", { n: Number(grant.key.slice(5)) + 1 })})
        </span>
      </>
    );
  return <Id value={grant.agent.id} items={items} names={names} />;
}

/** The agents given access that the overview tells apart: new or existing, with what they can do and where. */
export type AccessGroup = { isNew: boolean; count: number; bundles: string[]; tables: "all" | unknown[] | undefined };

/** Whether the overview's access lines tell this grant: something given, not taken away (an agent left with no table and no permission gains nothing). */
export const tellsAccess = (g: Grant) =>
  (g.bundles?.length ?? 0) > 0 || g.tables === "all" || (g.tables?.length ?? 0) > 0 || (g.learns?.length ?? 0) > 0 || g.runs.length > 0;

/**
 * The grants as the overview says them, each as its item gives it (a bundle with the tables of the same item): the agents
 * alike in what they may do and where, counted once each; and how many more agents are given something the sentences leave to
 * the list (a table, a memory, a tool's actions) without a permission set by any item. Tables are told apart by what they are,
 * not by their names.
 */
export function accessGroups(grants: Grant[]): { groups: AccessGroup[]; others: number } {
  const groups = new Map<string, AccessGroup & { agents: Set<string> }>();
  for (const grant of grants.filter((g) => g.bundles?.length)) {
    const tables = grant.tables;
    const where = tables === undefined || tables === "all" ? tables : tables.map(keyOf);
    const isNew = grant.key.startsWith("item:");
    const key = JSON.stringify([isNew, grant.bundles, where]);
    const group = groups.get(key) ?? { isNew, count: 0, bundles: grant.bundles!, tables, agents: new Set<string>() };
    group.agents.add(grant.key);
    group.count = group.agents.size;
    groups.set(key, group);
  }
  const told = new Set(grants.filter((g) => g.bundles?.length).map((g) => g.key));
  const others = new Set(grants.filter((g) => tellsAccess(g) && !told.has(g.key)).map((g) => g.key));
  return { groups: [...groups.values()], others: others.size };
}
