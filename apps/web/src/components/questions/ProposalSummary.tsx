import { openToAll } from "@dispand/domain/access/settings";
import type { WorkflowDef } from "@dispand/domain/workflows/model";
import {
  Bot,
  ChevronDown,
  Clock,
  Coins,
  Ellipsis,
  Layers,
  type LucideIcon,
  Play,
  ScrollText,
  Send,
  ShieldCheck,
  Table2,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { lineDiff } from "../../lib/line-diff.ts";
import { LineDiff } from "./LineDiff.tsx";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { Button } from "../ui/button.tsx";
import { AccountsLine, DropLines } from "../agents/TriggerAccess.tsx";
import { useDescribeSchedule } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { pageOf, PageProposal } from "./PageProposal.tsx";
import { PluginInstallItem } from "./PluginInstallItem.tsx";
import { WorkflowEffects } from "./WorkflowEffects.tsx";
import { accessGroups, grantOf, labelOf, List, Permissions, TableName, tellsAccess } from "./ProposalPermissions.tsx";
import {
  ChangeConfig,
  ConsultMode,
  Consults,
  forManagers,
  Id,
  IRREVERSIBLE,
  ItemAccounts,
  ItemDrops,
  Losses,
  madeOff,
  ManagersOnlyItem,
  nameOf,
  opensTrigger,
  namesAt,
  namesForeign,
  NamesOnly,
  PlainRefs,
  ProposalItems,
  originalOf,
  shownProposal,
  type ProposalView,
  Sentence,
  SPENDING,
  SpendingLine,
  useWord,
  Value,
} from "./ProposalItems.tsx";
import { ProposalNotes } from "./ProposalNotes.tsx";
import { type TablePreview, tablePreviews, TableStructure } from "./ProposalTables.tsx";

type Item = ProposalView["items"][number];
type Kind = NonNullable<ProposalView["consequences"]>[number]["kind"];
/** The order the closed card states them in. */
const KINDS: Kind[] = ["access", "instructions", "information", "running", "costs", "loss", "unclassified"];
/** The kinds whose detail waits folded under the overview. */
const FOLDED = new Set<Kind>(["access", "information", "running"]);

/**
 * A proposal as its card shows it before a decision: the outcome and the difference approving
 * makes (the agent's words), the items (one change whole, more in groups that only help reading,
 * its schedules apart), then what approving does (the server's, from the items).
 */
export function ProposalSummary({ proposal: askedProposal }: { proposal: ProposalView }) {
  const proposal = shownProposal(askedProposal);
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
      <ProposalNotes proposal={proposal} />
      {proposal.notes ? <NotesFix proposal={proposal} notes={proposal.notes} /> : single && <ProposalItems proposal={proposal} />}
      <div data-proposal-review className="grid grid-cols-1 gap-3 empty:hidden">
        {!single && !proposal.notes && <Groups proposal={proposal} />}
        {!single && <Schedules proposal={proposal} />}
        <Consequences proposal={proposal} brief={single} />
        {!single && <PrivateAccounts proposal={proposal} />}
        {!single && proposal.plugin && (
          <p className="text-[13px] text-muted [overflow-wrap:anywhere]">
            <Trans t={t} i18nKey="proposal.recorded" values={{ plugin: proposal.plugin }} components={[<span className="font-medium text-fg" />]} />
          </p>
        )}
      </div>
      {proposal.outcome && (
        <p className="text-sm text-muted">
          {t(proposal.notes ? (single ? "proposal.notes.coversOne" : "proposal.notes.covers") : single ? "proposal.coversOne" : "proposal.covers")}
        </p>
      )}
    </>
  );
}

/**
 * A fix Stem drafted after reading a plugin author's notes: said as such, since those notes are a stranger's words; when
 * the version is installed, that the edited items may not work as before until approved. Then each change in words, the
 * text it was drafted against and after, marked by whether the plugin's files changed what it answers or only its notes say so; and
 * per item changed since it was drafted, what changed and that approving refuses that item alone. The full definition
 * stays below, folded, opened when an item changed.
 */
function NotesFix({ proposal, notes }: { proposal: ProposalView; notes: NonNullable<ProposalView["notes"]> }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const named = (id: string) => proposal.names[id]?.name ?? t("proposal.notes.unnamed");
  const items = [...new Set(notes.edits.map((e) => named(e.id)))];
  const fieldOf = (field: string, step?: string) =>
    field.startsWith("step:")
      ? t("proposal.notes.step", { step: step ?? field.slice("step:".length) })
      : field === "instructions"
        ? t("proposal.notes.instructions")
        : field;
  // Per item changed since the fix was drafted: what changed, and that this item alone is refused.
  const stale = [...new Set(notes.changed.map((c) => c.id))].map((id) => ({
    id,
    fields: format.list(
      notes.changed
        .filter((c) => c.id === id)
        .map((c) => (c.field === "gone" ? t("proposal.notes.gone") : c.field === "order" ? t("proposal.notes.order") : fieldOf(c.field, c.step))),
    ),
  }));
  return (
    <>
      <div className="flex flex-col gap-2 text-sm">
        <p className="text-muted">{t("proposal.notes.source", { plugin: notes.plugin ?? "", version: notes.version ?? "" })}</p>
        {notes.installedAt && (
          <p>
            {t("proposal.notes.after", {
              plugin: notes.plugin ?? "",
              version: notes.version ?? "",
              date: format.date(notes.installedAt),
              items: items.join(", "),
            })}
          </p>
        )}
      </div>
      <ol aria-label={t("proposal.notes.changes")} className="flex flex-col gap-3">
        {notes.edits.map((e) => (
          <li key={`${e.id}|${e.field}`} className="flex flex-col gap-2 rounded-2xl bg-row p-3 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{named(e.id)}</span>
              <span className="text-muted">{fieldOf(e.field, e.step)}</span>
              <span className={e.mark === "files" ? "rounded-full bg-soft px-2 py-0.5 text-xs" : "rounded-full bg-warning/10 px-2 py-0.5 text-xs text-warning"}>
                {t(e.mark === "files" ? "proposal.notes.files" : "proposal.notes.onlyNotes")}
              </span>
            </p>
            {/* Too long to compare cheaply: both whole. */}
            <LineDiff
              lines={
                lineDiff(e.before, e.after) ?? [
                  { kind: "del", line: e.before },
                  { kind: "add", line: e.after },
                ]
              }
            />
          </li>
        ))}
      </ol>
      {stale.map((x) => (
        <p key={x.id} className="text-[13px] font-medium text-danger">
          {t("proposal.notes.changed", { item: named(x.id), fields: x.fields })}
        </p>
      ))}
      <Fold Icon={Layers} title={t("proposal.notes.full")} detail={t("proposal.notes.fullDetail")} foreign={stale.length > 0}>
        <ProposalItems proposal={proposal} />
      </Fold>
    </>
  );
}

/** The private accounts the changes open private triggers to, each by its trigger: in view, as approving allows them, though nobody else reads what they bring back. */
function PrivateAccounts({ proposal }: { proposal: ProposalView }) {
  const opening = proposal.items.filter((item) => item.accounts && !openToAll({ access: String((item.input as { access?: unknown }).access) }));
  if (opening.length === 0) return null;
  return (
    <PlainRefs value>
      <div className="flex flex-col gap-2 rounded-2xl bg-soft px-4 py-3 text-sm">
        {opening.map((item, i) => (
          <div key={i}>
            <Sentence item={item} items={proposal.items} names={namesAt(proposal.names, item)} orTitle />
            <ItemAccounts item={item} />
          </div>
        ))}
      </div>
    </PlainRefs>
  );
}

/** The icon of what each kind of consequence says on the overview. */
const KIND_ICONS = { access: ShieldCheck, instructions: ScrollText, information: Send, running: Play, costs: Coins, loss: Trash2, unclassified: Ellipsis };

/**
 * What approving does, last before the decision: an overview in a few sentences, what is lost, costs or acts on its own in
 * full, then the detail of the rest, folded.
 * `brief`: the one change shows whole above, so only what each kind adds to it.
 */
function Consequences({ proposal, brief }: { proposal: ProposalView; brief: boolean }) {
  const { t } = useTranslation("questions");
  // Alone, a change whose start `Starts` has nothing to say of (an enabled webhook's config edited, its events as they were) shows no empty heading.
  const list = (proposal.consequences ?? []).filter(
    (c) => !(brief && c.kind === "running" && proposal.items[c.item]!.tool !== "workflows_save" && !startsSays(proposal.items[c.item]!)),
  );
  if (list.length === 0) return null;
  // What can't be taken back or acts with nobody asked stays in view, as the private accounts a trigger is opened with, what opening it deletes and what the Audit keeps of it, and the table changes that then start Jobs; the rest is told by the overview and folded.
  const open = (c: (typeof list)[number]) =>
    brief ||
    !FOLDED.has(c.kind) ||
    proposal.items[c.item]!.tool === "workflows_save" ||
    (c.kind === "information" &&
      (!!proposal.items[c.item]!.accounts ||
        changesFilters(proposal.items[c.item]!) ||
        opensTrigger(proposal.items[c.item]!, proposal) ||
        !!proposal.items[c.item]!.privateDrops?.changes));
  // The Schedules section above says when these start.
  const folded = list.filter((c) => !open(c) && !(c.kind === "running" && isSchedule(proposal.items[c.item]!)));
  const grants = list.flatMap((c) => (c.kind === "access" ? [grantOf(proposal.items[c.item]!, c.item)] : [])).filter((g) => g !== null);
  return (
    <PlainRefs value>
      <NamesOnly value={proposal.notes != null}>
        <div data-consequences className="rounded-2xl bg-soft px-4 py-3 text-sm">
          <p className="font-semibold">{t("proposal.consequences.title")}</p>
          {!brief && <Overview proposal={proposal} grants={grants} />}
          <Kinds list={list.filter(open)} proposal={proposal} brief={brief} />
          {folded.length > 0 && (
            <details className="group mt-1">
              <summary className="flex cursor-pointer items-center gap-2 font-medium hover:underline">
                {t("proposal.consequences.details")}
                <ChevronDown aria-hidden className="size-4 shrink-0 text-muted group-open:rotate-180" />
              </summary>
              <Kinds list={folded} proposal={proposal} brief={brief} />
            </details>
          )}
        </div>
      </NamesOnly>
    </PlainRefs>
  );
}

/** Consequences by kind, in the card's order: the rights grouped by what they give, the rest change by change. */
function Kinds({ list, proposal, brief }: { list: NonNullable<ProposalView["consequences"]>; proposal: ProposalView; brief: boolean }) {
  const { t } = useTranslation("questions");
  if (list.length === 0) return null;
  const grants = list.flatMap((c) => (c.kind === "access" ? [grantOf(proposal.items[c.item]!, c.item)] : [])).filter((g) => g !== null);
  return (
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
      nodes={tables.map((table, i) => (
        <TableName key={i} table={table} items={items} names={names} />
      ))}
    />
  );
}

/**
 * What approving does in a few sentences, each with its icon: the agents given access by what they may do, then a count for
 * every other kind. What an agent chose to call things is set in elements of their own (`<bdi>`), apart from the card's words.
 */
/** What an agent update sets that is about its rights; anything else changes the agent itself. */
const RIGHTS = new Set(["id", "bundles", "dataTables", "selfLearning"]);

function Overview({ proposal, grants }: { proposal: ProposalView; grants: NonNullable<ReturnType<typeof grantOf>>[] }) {
  const { t } = useTranslation("questions");
  const word = useWord();
  const list = proposal.consequences ?? [];
  const access = accessGroups(grants);
  // An access an agent's rights don't tell (a plugin's whole setup) is counted as any other kind is.
  const grantFor = (c: { item: number; kind: Kind }) => (c.kind === "access" ? grantOf(proposal.items[c.item]!, c.item) : null);
  const granted = (c: { item: number; kind: Kind }) => grantFor(c) !== null;
  // An agent changed without new rights (its instructions, its harness, alongside rights taken away) still gets its own line.
  const retuned = list.filter((c) => {
    const item = proposal.items[c.item]!;
    if (c.kind !== "access" || !item.tool.startsWith("agents_")) return false;
    const grant = grantFor(c);
    return grant === null || (item.tool === "agents_update" && !tellsAccess(grant) && Object.keys(item.input as object).some((k) => !RIGHTS.has(k)));
  });
  const plain = (c: { item: number; kind: Kind }) => granted(c) || retuned.includes(c);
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
    ...(retuned.length
      ? [
          {
            kind: "access" as const,
            node: (() => {
              // One line per agent, however many of its items change it.
              const agents = [...new Map(retuned.map((c) => [(proposal.items[c.item]!.input as { id?: string }).id ?? c.item, c])).values()];
              const subjects = agents.map((c) => subjectOf(proposal.items[c.item]!, proposal));
              const what = t("proposal.overview.agentChanged", { count: agents.length });
              return subjects.every((s) => s !== undefined) ? (
                <Trans t={t} i18nKey="proposal.overview.named" values={{ what }} components={[<span>{named(subjects)}</span>]} />
              ) : (
                t("proposal.overview.bare", { what })
              );
            })(),
          },
        ]
      : []),
    ...KINDS.filter((kind) => list.some((c) => c.kind === kind && !plain(c))).map((kind) => {
      const items = list.filter((c) => c.kind === kind && !plain(c)).map((c) => proposal.items[c.item]!);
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

/** Whether the server says something is lost by the item now. */
const loses = (item: Item, { items, consequences }: ProposalView) => !!consequences?.some((c) => c.kind === "loss" && items[c.item] === item);

/** One change's consequence: what it does in a sentence, and what of it matters for this kind. */
/** A plugin install's input and what the server read, as they came: `PluginInstallItem` matches its agents by name, then writes them out. */
const asCame = (item: Item, proposal: ProposalView) => {
  const { input, shown } = originalOf(proposal).items[proposal.items.indexOf(item)] ?? item;
  return { input: input as never, shown: shown as never };
};

function Consequence({ kind, item, proposal, brief }: { kind: Kind; item: Item; proposal: ProposalView; brief: boolean }) {
  const { t } = useTranslation("questions");
  const input = (item.input ?? {}) as Record<string, unknown>;
  // As in the item itself: a field under the name the items before it give it, its name now beside it.
  const at = { items: proposal.items, names: namesAt(proposal.names, item) };
  if (item.managersOnly) return brief ? null : <ManagersOnlyItem />;
  return (
    <>
      {brief ? null : SPENDING.has(item.tool) ? <SpendingLine item={item} /> : <Sentence item={item} {...at} orTitle />}
      {item.tool === "workflows_save" ? (
        <WorkflowEffects kind={kind} def={input.def as WorkflowDef} {...at} />
      ) : (
        kind === "running" && <Starts input={input} before={item.before} {...at} />
      )}
      {kind === "information" && item.tool.startsWith("triggers_") && <FilterFieldsChange input={input} before={item.before} />}
      {/* Third-party text becomes instructions: every Job of the agents given it asks before each change. */}
      {kind === "instructions" && (
        <p className="mt-1 font-medium">{t(item.tool === "plugins_install" ? "proposal.thirdParty.install" : "proposal.thirdParty.agent")}</p>
      )}
      {kind === "loss" && !brief && (
        <>
          <Losses item={item} />
          <ItemDrops item={item} />
          <div className="mt-1 font-medium empty:hidden">
            <DropLines drops={item.privateDrops} opens={opensTrigger(item, proposal)} />
          </div>
          {IRREVERSIBLE.has(item.tool) && <p className="mt-1 font-medium text-danger">{t("proposal.undone")}</p>}
        </>
      )}
      {kind === "information" && !brief && (
        <div className="mt-1 empty:hidden">
          {item.accounts && (
            <p className="font-medium">
              <AccountsLine names={item.accounts.map((a) => a.name)} access="workspace" />
            </p>
          )}
          {/* What goes is told with the loss, when something does. A trigger with table changes has nothing else that waits. */}
          <DropLines drops={!!item.privateDrops?.changes && item.privateDrops} opens={opensTrigger(item, proposal) && !loses(item, proposal)} />
        </div>
      )}
      {/* The rights its agents get, as the server reviewed them. */}
      {kind === "access" && item.tool === "plugins_install" && !brief && <PluginInstallItem {...asCame(item, proposal)} />}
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

/** The only events a webhook trigger's config names; none: every event. */
function eventsOf(config: unknown): string[] {
  const { kind, events } = (config ?? {}) as { kind?: unknown; events?: unknown };
  return kind === "webhook" && Array.isArray(events) ? events.filter((e) => typeof e === "string") : [];
}

/** The fields of a webhook or poll trigger's items agents may filter their waits on; none: no field. */
function filterFieldsOf(config: unknown): string[] {
  const { kind, filterFields } = (config ?? {}) as { kind?: unknown; filterFields?: unknown };
  return (kind === "webhook" || kind === "poll") && Array.isArray(filterFields) ? filterFields.filter((f) => typeof f === "string") : [];
}

/** Whether a trigger change changes the fields agents may filter on. */
function changesFilters(item: { tool: string; input: unknown; before?: Record<string, unknown> }): boolean {
  const config = (item.input as { config?: unknown } | null)?.config;
  if (!item.tool.startsWith("triggers_") || config === undefined) return false;
  return (
    filterFieldsOf(config)
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .join() !==
    filterFieldsOf(item.before?.config)
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .join()
  );
}

/** The fields agents may filter on, as made or as changed: listing one is the consent, since an agent can learn its value by trying values. */
function FilterFieldsChange({ input, before }: { input: Record<string, unknown>; before?: Record<string, unknown> }) {
  const { t } = useTranslation("questions");
  if (input.config === undefined) return null;
  const fields = filterFieldsOf(input.config);
  const were = filterFieldsOf(before?.config);
  if (fields.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join() === were.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join()) return null;
  const added = fields.filter((field) => !were.includes(field));
  const removed = were.filter((field) => !fields.includes(field));
  const consent = added.length > 0 && (
    <p className="mt-1 flex gap-2 text-warning [overflow-wrap:anywhere]">
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      {t("proposal.filterFields.consent")}
    </p>
  );
  // Its waits on a field taken off end at their next check.
  const ends = removed.length > 0 && <p className="mt-1 font-medium">{t("proposal.filterFields.ends")}</p>;
  const named = (label: string, list: string[]) =>
    list.length > 0 && (
      <p className="mt-1 [overflow-wrap:anywhere]">
        <span className="font-medium">{label}</span> <span className="font-mono text-[12.5px]">{list.join(", ")}</span>
      </p>
    );
  // A change names what it adds and what it takes off; a new trigger, what it lists.
  if (before)
    return (
      <>
        <p className="mt-1 font-medium">{t(fields.length ? "proposal.filterFields.changed" : "proposal.filterFields.none")}</p>
        {named(t("proposal.filterFields.added"), added)}
        {named(t("proposal.filterFields.removed"), removed)}
        {consent}
        {ends}
      </>
    );
  return (
    <>
      <p className="mt-1 font-medium">{t("proposal.filterFields.only")}</p>
      <ul className="mt-1 font-mono text-[12.5px]">
        {fields.map((field) => (
          <li key={field} className="break-all">
            {field}
          </li>
        ))}
      </ul>
      {consent}
    </>
  );
}

/** Whether `Starts` shows anything for the change: as it decides, without drawing it. */
function startsSays({ input, before }: Pick<Item, "input" | "before">): boolean {
  const given = (input ?? {}) as Record<string, unknown>;
  const kind = ((given.config ?? before?.config) as { kind?: string } | undefined)?.kind;
  if (kind === "schedule" || kind === "poll" || kind === "primitive") return true;
  if (
    kind === "webhook" &&
    (!before ||
      eventsOf(given.config ?? before.config)
        .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .join() !==
        eventsOf(before.config)
          .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .join())
  )
    return true;
  return given.enabled === true;
}

/** When a trigger's Jobs start: its schedule, its poll, the change it waits for or the events it is sent. */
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
  const events = eventsOf(config);
  const were = eventsOf(before?.config);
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
  // Which events start a Job, unless a change leaves them as they are.
  if (
    config?.kind === "webhook" &&
    (!before || events.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join() !== were.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join())
  )
    return events.length > 0 ? (
      <>
        <p className="mt-1 font-medium">{t("proposal.events.only")}</p>
        <ul className="mt-1 font-mono text-[12.5px]">
          {events.map((name) => (
            <li key={name} className="break-all">
              {name}
            </li>
          ))}
        </ul>
      </>
    ) : (
      <>
        <p className="mt-1 font-medium">{t("proposal.events.every")}</p>
        {were.length > 0 && (
          <p className="mt-1 flex gap-2 text-warning [overflow-wrap:anywhere]">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            {t("proposal.events.before", { events: were.join(", ") })}
          </p>
        )}
      </>
    );
  return input.enabled === true ? <p className="mt-1">{t("proposal.turnsOn")}</p> : null;
}

/** A trigger set on a schedule: made on one, moved to one, or changed while on one. */
function isSchedule(item: Item): boolean {
  if (item.tool !== "triggers_create" && item.tool !== "triggers_update") return false;
  const config = ((item.input as { config?: unknown } | null)?.config ?? item.before?.config) as { kind?: unknown } | undefined;
  return config?.kind === "schedule";
}

/** The items in the agent's groups, or all in one when it gave none, each group closed until opened. Schedules have a section of their own. */
function Groups({ proposal }: { proposal: ProposalView }) {
  const previews = tablePreviews(proposal);
  const drawn = new Set(previews.flatMap((p) => p.items));
  const groups = (proposal.groups ?? [{ name: null, items: proposal.items.map((_, i) => i) }])
    .map(({ name, items }) => ({
      name,
      // A table changed from several groups is drawn once, whole, in the group of its first change.
      tables: previews.filter((p) => items.includes(p.items[0]!)),
      rest: items.filter((i) => !drawn.has(i) && !isSchedule(proposal.items[i]!)),
    }))
    .filter((group) => group.tables.length + group.rest.length > 0);
  if (groups.length === 0) return null;
  return (
    <div data-groups className="flex min-w-0 flex-col gap-1">
      {groups.map((group, i) => (
        <Group key={i} proposal={proposal} {...group} />
      ))}
    </div>
  );
}

function Group({ proposal, name, tables, rest }: { proposal: ProposalView; name: string | null; tables: TablePreview[]; rest: number[] }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const agents = rest.filter((i) => proposal.items[i]!.tool === "agents_create").length;
  const counts = {
    newTables: tables.filter((table) => table.isNew).length,
    changedTables: tables.filter((table) => !table.isNew).length,
    newAgents: agents,
    otherChanges: rest.length - agents,
  };
  const holds = format.list(
    (Object.keys(counts) as (keyof typeof counts)[]).filter((key) => counts[key] > 0).map((key) => t(`proposal.groupHolds.${key}`, { count: counts[key] })),
  );
  return (
    <Fold
      Icon={tables.length ? Table2 : agents ? Bot : Layers}
      title={name ?? t("proposal.reviewAll", { count: rest.length + tables.reduce((sum, table) => sum + table.items.length, 0) })}
      detail={holds}
      foreign={rest.some((i) => namesForeign(proposal, i))}
    >
      {tables.map((table) => (
        <TableStructure key={table.key} table={table} proposal={proposal} />
      ))}
      {rest.length > 0 && <ProposalItems proposal={proposal} only={rest} label={name ?? undefined} />}
    </Fold>
  );
}

/** The triggers that start Jobs on a schedule, each by its time; opened, the change whole. */
function Schedules({ proposal }: { proposal: ProposalView }) {
  const { t } = useTranslation("questions");
  const describe = useDescribeSchedule();
  const schedules = proposal.items.flatMap((item, i) => (isSchedule(item) ? [{ item, i }] : []));
  if (schedules.length === 0) return null;
  return (
    <section data-schedules className="flex min-w-0 flex-col gap-1">
      <h3 className="mt-3 font-heading text-base font-semibold tracking-tight">{t("proposal.schedules.title")}</h3>
      {schedules.map(({ item, i }) => {
        const input = (item.input ?? {}) as Record<string, unknown>;
        const { cron, timezone } = (input.config ?? item.before?.config ?? {}) as { cron?: string; timezone?: string };
        const off = item.tool === "triggers_create" ? madeOff(item) : (input.enabled ?? item.before?.enabled) === false;
        const name = nameOf(item, proposal.names);
        return (
          <Fold
            key={i}
            Icon={Clock}
            title={describe(cron ?? "", timezone ?? "")}
            detail={
              <>
                {item.tool === "triggers_create" ? (
                  <>
                    {name && <bdi>{name}</bdi>}
                    {name && " · "}
                    <PlainRefs value>
                      <Id value={input.agentId} items={proposal.items} names={proposal.names} />
                    </PlainRefs>
                  </>
                ) : (
                  <>
                    <Id value={input.id} items={proposal.items} names={proposal.names} /> · {t("proposal.schedules.changed")}
                  </>
                )}
                {off && ` · ${t("proposal.schedules.off")}`}
              </>
            }
            foreign={namesForeign(proposal, i)}
          >
            <ProposalItems proposal={proposal} only={[i]} label={name} />
          </Fold>
        );
      })}
    </section>
  );
}

/** A closed row that opens on what it holds; open from the start when that names something not the person's. */
function Fold({ Icon, title, detail, foreign, children }: { Icon: LucideIcon; title: string; detail: ReactNode; foreign: boolean; children: ReactNode }) {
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
            {title}
            <span className="block text-sm font-normal text-muted">{detail}</span>
          </span>
          <ChevronDown aria-hidden className="shrink-0 text-muted group-data-[state=open]:rotate-180" />
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content className="mt-1 mb-2">{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}
