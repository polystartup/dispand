import type { WorkflowDef } from "@dispand/domain/workflows/model";
import { Bot, ChevronDown, Coins, Ellipsis, Layers, Play, ScrollText, Send, ShieldCheck, Table2, Trash2 } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { Button } from "../ui/button.tsx";
import { useDescribeSchedule } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { pageOf, PageProposal } from "./PageProposal.tsx";
import { PluginInstallItem } from "./PluginInstallItem.tsx";
import { WorkflowEffects } from "./WorkflowEffects.tsx";
import { accessGroups, grantOf, labelOf, List, Permissions } from "./ProposalPermissions.tsx";
import {
  ChangeConfig,
  ConsultMode,
  Consults,
  DeletionHolds,
  forManagers,
  Id,
  IRREVERSIBLE,
  isItemRef,
  nameOf,
  namesAt,
  PlainRefs,
  ProposalItems,
  type ProposalView,
  Sentence,
  sharesName,
  SPENDING,
  SpendingLine,
  useWord,
  Value,
} from "./ProposalItems.tsx";

type Item = ProposalView["items"][number];
type Kind = NonNullable<ProposalView["consequences"]>[number]["kind"];
/** The order the closed card states them in. */
const KINDS: Kind[] = ["access", "instructions", "information", "running", "costs", "loss", "unclassified"];

/**
 * A proposal as its card shows it before a decision: the outcome and the difference approving
 * makes (the agent's words), what approving does (the server's, from the items), then the
 * items: one change whole, more in groups that only help reading.
 */
export function ProposalSummary({ proposal }: { proposal: ProposalView }) {
  const { t } = useTranslation("questions");
  const single = proposal.items.length === 1;
  const role = useWorkspaces().current?.role;
  const page = pageOf(proposal);
  if (page) return <PageProposal page={page} names={proposal.names} asked={proposal.status === "asked"} />;
  // Waiting for someone who doesn't manage the workspace (they lost the role since it was proposed): their yes wouldn't make it.
  const notMine = proposal.status === "asked" && role === "member" && proposal.items.some(forManagers);
  return (
    <>
      {proposal.outcome ? (
        <div className="flex flex-col gap-1">
          <p className="font-heading text-xl leading-snug font-semibold tracking-[-0.035em] sm:text-2xl">{proposal.outcome}</p>
          {proposal.difference && <p className="max-w-[65ch] text-base">{proposal.difference}</p>}
        </div>
      ) : (
        <p className="text-[15px]">
          {proposal.from
            ? t(proposal.setup ? "proposal.introFromSetup" : "proposal.introFrom", { name: proposal.from, plugin: proposal.setup })
            : t("proposal.intro")}
        </p>
      )}
      {notMine && <p className="text-[13px] font-medium text-danger">{t("proposal.forManagers")}</p>}
      {single && <ProposalItems proposal={proposal} />}
      <div data-proposal-review className="grid grid-cols-1 gap-3 empty:hidden">
        <Consequences proposal={proposal} brief={single} />
        {!single && proposal.plugin && (
          <p className="text-[13px] text-muted [overflow-wrap:anywhere]">
            <Trans t={t} i18nKey="proposal.recorded" values={{ plugin: proposal.plugin }} components={[<span className="font-medium text-fg" />]} />
          </p>
        )}
        {!single && <Groups proposal={proposal} />}
      </div>
      {proposal.outcome && <p className="text-sm text-muted">{t(single ? "proposal.coversOne" : "proposal.covers")}</p>}
    </>
  );
}

/** The icon of what each kind of consequence says on the overview. */
const KIND_ICONS = { access: ShieldCheck, instructions: ScrollText, information: Send, running: Play, costs: Coins, loss: Trash2, unclassified: Ellipsis };

/**
 * What approving does, on the closed card: first an overview in a few sentences, then the detail of each kind (the rights
 * grouped by what they give, the rest change by change).
 * `brief`: the one change shows whole above, so only what each kind adds to it.
 */
function Consequences({ proposal, brief }: { proposal: ProposalView; brief: boolean }) {
  const { t } = useTranslation("questions");
  const list = proposal.consequences ?? [];
  if (list.length === 0) return null;
  const grants = list.flatMap((c) => (c.kind === "access" ? [grantOf(proposal.items[c.item]!, c.item)] : [])).filter((g) => g !== null);
  return (
    <PlainRefs value>
      <div data-consequences className="rounded-2xl bg-soft px-4 py-3 text-sm">
        <p className="font-semibold">{t("proposal.consequences.title")}</p>
        {!brief && <Overview proposal={proposal} grants={grants} />}
        <dl className="mt-3 flex flex-col gap-2">
          {KINDS.filter((kind) => list.some((c) => c.kind === kind)).map((kind) => (
            <div key={kind}>
              <dt className="text-muted">{t(`proposal.consequences.${kind}`)}</dt>
              {kind === "access" && grants.length > 0 && (
                <dd>
                  <Permissions grants={grants} items={proposal.items} names={proposal.names} />
                </dd>
              )}
              {list
                .filter((c) => c.kind === kind && !(kind === "access" && grantOf(proposal.items[c.item]!, c.item)))
                .map((c) => (
                  <dd key={c.item} className="min-w-0">
                    <Consequence kind={kind} item={proposal.items[c.item]!} proposal={proposal} brief={brief} />
                  </dd>
                ))}
            </div>
          ))}
        </dl>
      </div>
    </PlainRefs>
  );
}

/** What a change is about, by name: what it makes, or the thing it changes or deletes, as the item reads it. */
function subjectOf(item: Item, proposal: ProposalView): string | undefined {
  const input = (item.input ?? {}) as Record<string, unknown>;
  return (
    nameOf(item, proposal.names) ??
    labelOf(input.id, proposal.items, namesAt(proposal.names, item)) ??
    (typeof input.path === "string" ? input.path : undefined)
  );
}

/** The tables as the items name them (a name with its detail, a new one by what makes it), each in an element of its own. */
function TableList({ tables, items, names }: { tables: unknown[]; items: ProposalView["items"]; names: ProposalView["names"] }) {
  return (
    <List
      nodes={tables.map((table, i) => {
        // A new table by its name, unless another of that name is made too: then as everywhere on the card.
        const label = isItemRef(table) && !sharesName(items, table.$item, names) ? labelOf(table, items, names) : undefined;
        return <bdi key={i}>{label ?? <Id value={table} items={items} names={names} />}</bdi>;
      })}
    />
  );
}

/**
 * What approving does in a few sentences, each with its icon: the agents given access by what they may do, then a count for
 * every other kind. What an agent chose to call things is set in elements of their own (`<bdi>`), apart from the card's words.
 */
function Overview({ proposal, grants }: { proposal: ProposalView; grants: NonNullable<ReturnType<typeof grantOf>>[] }) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const list = proposal.consequences ?? [];
  const access = accessGroups(grants);
  // An access an agent's rights don't tell (a plugin's whole setup) is counted as any other kind is.
  const granted = (c: { item: number; kind: Kind }) => c.kind === "access" && proposal.items[c.item]!.tool.startsWith("agents_");
  const named = (labels: string[]) => (
    <List
      nodes={labels.map((label) => (
        <bdi>{label}</bdi>
      ))}
    />
  );
  const sentences = [
    ...access.groups.map(({ isNew, count, bundles, tables }) => {
      const where =
        tables === undefined ? null : (
          <Trans
            t={t}
            i18nKey="proposal.overview.inTables"
            components={[
              <span>
                {tables === "all" ? (
                  t("proposal.allTables")
                ) : tables.length ? (
                  <TableList tables={tables} items={proposal.items} names={proposal.names} />
                ) : (
                  t("proposal.noTable")
                )}
              </span>,
            ]}
          />
        );
      // Only data is worked on in the tables named: changing tables and fields, and making proposals, reach the whole workspace.
      const what = (
        <List
          nodes={bundles.map((b) =>
            b === "data" && where ? (
              <>
                {word("proposal.bundleWords.data", b)} {where}
              </>
            ) : (
              word(`proposal.bundleWords.${b}`, b)
            ),
          )}
        />
      );
      return {
        kind: "access" as const,
        node: <Trans t={t} i18nKey={`proposal.overview.${isNew ? "accessNew" : "accessChanged"}` as never} count={count} components={[<span>{what}</span>]} />,
      };
    }),
    ...(access.others ? [{ kind: "access" as const, node: t("proposal.overview.accessOther", { count: access.others }) }] : []),
    ...KINDS.filter((kind) => list.some((c) => c.kind === kind && !granted(c))).map((kind) => {
      const items = list.filter((c) => c.kind === kind && !granted(c)).map((c) => proposal.items[c.item]!);
      const what = t(`proposal.overview.${kind}`, { count: items.length });
      // Said with what it is about, when every change names it.
      const subjects = items.map((item) => subjectOf(item, proposal));
      return {
        kind,
        node: subjects.every((s) => s !== undefined) ? (
          <Trans t={t} i18nKey="proposal.overview.named" values={{ what }} components={[<span>{named(subjects)}</span>]} />
        ) : (
          t("proposal.overview.bare", { what })
        ),
      };
    }),
  ];
  return (
    <ul data-overview className="mt-1 flex flex-col gap-1">
      {sentences.map(({ kind, node }, i) => {
        const Icon = KIND_ICONS[kind];
        return (
          <li key={i} className="flex gap-3">
            <Icon aria-hidden className="size-5 shrink-0 text-accent" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{node}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** One change's consequence: what it does in a sentence, and what of it matters for this kind. */
function Consequence({ kind, item, proposal, brief }: { kind: Kind; item: Item; proposal: ProposalView; brief: boolean }) {
  const { t } = useTranslation("questions");
  const input = (item.input ?? {}) as Record<string, unknown>;
  // As in the item itself: a field under the name the items before it give it, its name now beside it.
  const at = { items: proposal.items, names: namesAt(proposal.names, item) };
  return (
    <>
      {brief ? null : SPENDING.has(item.tool) ? <SpendingLine item={item} /> : <Sentence item={item} {...at} orTitle />}
      {item.tool === "workflows_save" ? (
        <WorkflowEffects kind={kind} def={input.def as WorkflowDef} {...at} />
      ) : (
        kind === "running" && <Starts input={input} before={item.before} {...at} />
      )}
      {/* Third-party text becomes instructions: every Job of the agents given it asks before each change. */}
      {kind === "instructions" && (
        <p className="mt-1 font-medium">{t(item.tool === "plugins_install" ? "proposal.thirdParty.install" : "proposal.thirdParty.agent")}</p>
      )}
      {kind === "loss" && !brief && (
        <>
          <DeletionHolds item={item} />
          {IRREVERSIBLE.has(item.tool) && <p className="mt-1 font-medium text-danger">{t("proposal.undone")}</p>}
        </>
      )}
      {/* The rights its agents get, as the server reviewed them. */}
      {kind === "access" && item.tool === "plugins_install" && !brief && <PluginInstallItem input={item.input as never} shown={item.shown as never} />}
      {kind === "information" && item.tool.startsWith("agents_") && (
        <>
          {(asks(input.consultMode) || listed(input.consults)) && (
            <div className="mt-1">
              {asks(input.consultMode) && <ConsultMode value={input.consultMode} />}
              {listed(input.consults) && <Consults value={input.consults} {...at} />}
            </div>
          )}
          {(asks(input.escalateMode) || listed(input.escalations)) && (
            <div className="mt-1">
              {asks(input.escalateMode) && <ConsultMode value={input.escalateMode} people />}
              {listed(input.escalations) && (
                <Value name="escalations" value={input.escalations.map((e) => (e as { userId?: unknown } | null)?.userId ?? e)} {...at} isRef address={false} />
              )}
            </div>
          )}
        </>
      )}
      {kind === "information" && item.tool.startsWith("memory_") && <p className="mt-1">{t("proposal.workspaceLine")}</p>}
    </>
  );
}

const asks = (mode: unknown) => mode === "auto" || mode === "whitelist";
const listed = (list: unknown): list is unknown[] => Array.isArray(list) && list.length > 0;

/** When a trigger's Jobs start: its schedule, its poll or the change it waits for. */
function Starts({
  input,
  before,
  items,
  names,
}: {
  input: Record<string, unknown>;
  before?: Record<string, unknown>;
  items: ProposalView["items"];
  names: ProposalView["names"];
}) {
  const { t } = useTranslation("questions");
  const describeSchedule = useDescribeSchedule();
  const format = useFormat();
  // A trigger turned on starts again as it is set up now.
  const config = (input.config ?? before?.config) as
    | {
        kind?: string;
        cron?: string;
        timezone?: string;
        interval?: number;
        toolId?: unknown;
        action?: string;
        arguments?: unknown;
        tableId?: unknown;
        operations?: unknown;
        fields?: unknown;
      }
    | undefined;
  if (config?.kind === "schedule") return <p className="mt-1 font-medium">{describeSchedule(config.cron ?? "", config.timezone ?? "")}</p>;
  // What each poll sends, whole: it goes out on its own, every time.
  if (config?.kind === "poll")
    return (
      <>
        <p className="mt-1 font-medium">
          <Trans
            t={t}
            i18nKey="proposal.pollsEvery"
            values={{ minutes: format.number((config.interval ?? 300) / 60, { maximumFractionDigits: 2 }) }}
            components={[<Id value={config.toolId} items={items} names={names} />]}
          />
        </p>
        <p className="mt-1">{t("proposal.pollSends", { action: String(config.action ?? "") })}</p>
        <pre className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-hover p-2 font-mono text-[12.5px]">
          {JSON.stringify(config.arguments ?? {}, null, 2)}
        </pre>
      </>
    );
  if (config?.kind === "primitive")
    return (
      <p className="mt-1">
        <ChangeConfig config={config} items={items} names={names} />
      </p>
    );
  return input.enabled === true ? <p className="mt-1">{t("proposal.turnsOn")}</p> : null;
}

/** An id an item points at that names nothing of the person's: its group opens, so the warning shows. */
const namesForeign = (proposal: ProposalView, index: number) => {
  const item = proposal.items[index]!;
  const input = (item.input ?? {}) as Record<string, unknown>;
  // Every place an id is read by name: the item's refs, consulted agents, a parent table, a trigger's table, fields and tool.
  const consulted = Array.isArray(input.consults) ? input.consults.map((e) => (e as { agentId?: unknown } | null)?.agentId) : [];
  const parent = (input.parent as { tableId?: unknown } | null | undefined)?.tableId;
  const config = (input.config ?? {}) as { kind?: unknown; tableId?: unknown; fields?: unknown; toolId?: unknown };
  const watched = config.kind === "primitive" && config.tableId !== "job" ? [config.tableId, config.fields] : config.kind === "poll" ? [config.toolId] : [];
  return [...item.refs.map((key) => input[key]), ...consulted, parent, ...watched]
    .flat()
    .some((v) => typeof v === "string" && v !== "all" && !proposal.names[v]);
};

/** The items in the agent's groups, or all in one when it gave none; each group closed until opened. */
function Groups({ proposal }: { proposal: ProposalView }) {
  const groups = proposal.groups ?? [{ name: null, items: proposal.items.map((_, i) => i) }];
  return (
    <div data-groups className="flex min-w-0 flex-col gap-1">
      {groups.map((group, i) => (
        <Group key={i} proposal={proposal} name={group.name} items={group.items} />
      ))}
    </div>
  );
}

function Group({ proposal, name, items }: { proposal: ProposalView; name: string | null; items: number[] }) {
  const { t } = useTranslation("questions");
  const tool = name ? (proposal.items[items[0]!]?.tool ?? "") : "";
  const Icon = tool.startsWith("agents_") ? Bot : tool.startsWith("tables_") || tool.startsWith("fields_") ? Table2 : Layers;
  const foreign = items.some((i) => namesForeign(proposal, i));
  const [open, setOpen] = useState(foreign);
  // A refreshed proposal that now names something not the person's opens it again.
  const [wasForeign, setWasForeign] = useState(foreign);
  if (foreign !== wasForeign) {
    setWasForeign(foreign);
    if (foreign) setOpen(true);
  }
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <Collapsible.Trigger asChild>
        <Button type="button" variant="ghost" className="group h-auto w-full gap-3 text-left text-[0.9375rem] whitespace-normal data-[state=open]:bg-row">
          <Icon aria-hidden className="size-5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {name ?? t("proposal.reviewAll", { count: items.length })}
            {name && <span className="block text-sm font-normal text-muted">{t("proposal.groupCount", { count: items.length })}</span>}
          </span>
          <ChevronDown aria-hidden className="shrink-0 text-muted group-data-[state=open]:rotate-180" />
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content className="mt-1 mb-2">
        <ProposalItems proposal={proposal} only={items} label={name ?? undefined} />
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
