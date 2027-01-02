import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc, type api } from "../../lib/api.ts";

// What becomes of what a person owns as their access ends: the question a removal asks, read from the counts of what they own
// (`workspace.ownedBy`, `organization.ownedBy`): never names. Handed to someone who stays, or, for whoever oversees private items,
// their Private items deleted and the rest the remover's, a Custom one with its list. Their items stay as they are only when the counts
// couldn't be read, or, for the Private and Custom ones, when the remover doesn't oversee them: a private page left stays its owner's
// to open, closed to everyone else, never "stopped"; a Custom one stays open to its list.

/** `workspaces`: for a removal from the organization, how many workspaces the counts cover, as the server read them. */
export type Owned = Awaited<ReturnType<typeof api.workspace.ownedBy>> & { workspaces?: number };
export type Items = { to: string } | { deletePrivate: true };
type Choice = { kind: "to"; to: string } | { kind: "delete" };
export type Candidate = { userId: string; name: string; email: string };
type Kind =
  | "agents"
  | "triggers"
  | "workflows"
  | "schedules"
  | "pages"
  | "privateAgents"
  | "privateTriggers"
  | "privateWorkflows"
  | "privatePages"
  | "listAgents"
  | "listTriggers"
  | "listWorkflows"
  | "listPages"
  | "runners"
  | "harnesses";
type ByAccess = { workspace: number; private: number; custom: number };

const sum = (n: ByAccess, all: boolean) => n.workspace + (all ? n.private + n.custom : 0);

/** The question's state, as its dialog is open: the counts, the choice, and what the removal sends. */
export function useHandOver(
  query: Pick<UseQueryOptions<Owned, Error, Owned, readonly unknown[]>, "queryKey" | "queryFn">,
  open: boolean,
  /** The remover removes themselves: deleting gives the rest to them, which can't be. */
  self = false,
) {
  const owned = useQuery({ ...query, enabled: open, gcTime: 0, retry: false });
  const [choice, setChoice] = useState<Choice>({ kind: "to", to: "" });
  // Only a fresh, successful read asks: a failed refresh, or one still running as the dialog opens again, keeps no old choice.
  const data = owned.isSuccess && !owned.isFetching ? owned.data : undefined;
  const handed = data
    ? sum(data.agents, data.oversees) + sum(data.triggers, data.oversees) + sum(data.workflows, data.oversees) + data.schedules + sum(data.pages, data.oversees)
    : 0;
  const deletes = data?.oversees && !self ? data.agents.private + data.triggers.private + data.workflows.private + data.pages.private : 0;
  // Something to hand over or delete: else there is no choice to make.
  const asks = handed + deletes > 0;
  const to = choice.kind === "to" ? choice.to : "";
  const items: Items | undefined = !asks ? undefined : choice.kind === "delete" && deletes ? { deletePrivate: true } : to ? { to } : undefined;
  return {
    owned,
    data,
    /** The second choice is offered: delete the private items, the remover taking the rest. */
    deletes: deletes > 0,
    choice: deletes ? choice : ({ kind: "to", to: choice.kind === "to" ? choice.to : "" } as Choice),
    setChoice,
    items,
    /** Nobody chosen yet: the removal waits for a person. */
    missing: asks && !items,
    /** The counts not read yet: the removal waits for them, unless they failed. */
    loading: open && !data && !owned.isError,
    reset: () => setChoice({ kind: "to", to: "" }),
  };
}

/** The list of what one count holds, in words: "3 agents, 5 triggers and 1 schedule". */
function useCounts() {
  const { t, i18n } = useTranslation("settings");
  // No comma before "and", as the rest of the English copy.
  const list = new Intl.ListFormat(i18n.language.startsWith("en") ? "en-GB" : i18n.language, { type: "conjunction" });
  return (parts: [key: Kind, count: number][]) => list.format(parts.filter(([, n]) => n > 0).map(([key, count]) => t(`handOver.${key}`, { count })));
}

/** What the person owns, by kind: what is handed over (the Private and Custom ones too, for whoever oversees them), the Private ones and the Custom ones. */
function kindsOf(o: Owned) {
  const shown: [Kind, number][] = [
    ["agents", sum(o.agents, o.oversees)],
    ["triggers", sum(o.triggers, o.oversees)],
    ["workflows", sum(o.workflows, o.oversees)],
    ["schedules", o.schedules],
    ["pages", sum(o.pages, o.oversees)],
  ];
  const privates: [Kind, number][] = [
    ["privateAgents", o.agents.private],
    ["privateTriggers", o.triggers.private],
    ["privateWorkflows", o.workflows.private],
    ["privatePages", o.pages.private],
  ];
  const lists: [Kind, number][] = [
    ["listAgents", o.agents.custom],
    ["listTriggers", o.triggers.custom],
    ["listWorkflows", o.workflows.custom],
    ["listPages", o.pages.custom],
  ];
  return { shown, privates, lists };
}

/** The counts not read yet: loading, or failed with a retry. */
function Pending({ owned, name, readOnly }: { owned: ReturnType<typeof useHandOver>["owned"]; name: string; readOnly?: boolean }) {
  const { t } = useTranslation("settings");
  if (owned.isError)
    return (
      <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 rounded-2xl bg-soft px-4 py-3 text-sm">
        <span className="flex-1">{t(readOnly ? "handOver.loadFailed" : "handOver.loadFailedRemoved", { name })}</span>
        <Button size="sm" variant="outline" onClick={() => void owned.refetch()}>
          {t("handOver.retry")}
        </Button>
      </div>
    );
  return (
    <p role="status" className="mt-4 text-sm text-muted">
      {t("handOver.loading", { name })}
    </p>
  );
}

/**
 * Their Private runners and keys, in words: never handed over, as they serve their owner's own work alone; deleted with a removal
 * (`endPrivateServing`), kept and paused when made Read-only. `say`: the sentence, given their total and their list.
 */
function heldNote(o: Owned, say: (count: number, items: string) => string, counts: ReturnType<typeof useCounts>) {
  const count = o.runners + o.harnesses;
  return (
    count > 0 && {
      key: "held",
      text: say(
        count,
        counts([
          ["runners", o.runners],
          ["harnesses", o.harnesses],
        ]),
      ),
    }
  );
}

/** How a removed person's Private runners and harnesses end: the runners unpaired, the keys deleted, either or both. */
export function heldEnds(o: Pick<Owned, "runners" | "harnesses">, t: TFunction<"settings">) {
  const runners = o.runners > 0 ? t("handOver.unpaired", { count: o.runners }) : "";
  const keys = o.harnesses > 0 ? t(runners ? "handOver.keysAlso" : "handOver.keys", { count: o.harnesses }) : "";
  return runners && keys ? t("handOver.both", { runners, keys }) : runners || keys;
}

/** The question, under a removal's effect line. Nothing when the person owns nothing. */
export function HandOver({
  state,
  name,
  candidates,
  youId,
  organization,
  readOnly,
}: {
  state: ReturnType<typeof useHandOver>;
  name: string;
  /** Who may take them: people who keep a role other than Read-only in every workspace concerned, never the person removed. Read as the question shows. */
  candidates: () => Candidate[];
  youId?: string;
  /** A removal from the organization: the counts say how many workspaces. */
  organization?: boolean;
  /** Made Read-only, not removed: their Private runners and keys are kept, serving nothing until the role comes back. */
  readOnly?: boolean;
}) {
  const { t } = useTranslation("settings");
  const counts = useCounts();
  const { owned, data, choice, setChoice, deletes } = state;
  if (!data) return <Pending owned={owned} name={name} readOnly={readOnly} />;
  const [o, all] = [data, data.oversees];
  const { shown, privates, lists } = kindsOf(o);
  const hasPrivate = privates.some(([, n]) => n > 0);
  const hasLists = lists.some(([, n]) => n > 0);
  const handed = shown.some(([, n]) => n > 0);
  // What waits for the new owner's accounts: of what is handed over, after a deletion the Custom ones too.
  const waiting = o.waiting.workspace + (all ? o.waiting.custom + (choice.kind === "to" ? o.waiting.private : 0) : 0);
  const notes = [
    !all &&
      o.agents.private + o.triggers.private + o.workflows.private > 0 && {
        key: "left",
        text: t("handOver.privateLeft", { name, items: counts(privates.slice(0, 3)) }),
      },
    !all && o.pages.private > 0 && { key: "leftPages", text: t("handOver.privateLeftPages", { name, items: counts(privates.slice(3)) }) },
    !all && hasLists && { key: "leftLists", text: t("handOver.listsLeft", { name, items: counts(lists) }) },
    handed && waiting > 0 && { key: "waiting", text: t(choice.kind === "delete" ? "handOver.waitingYou" : "handOver.waiting", { name, count: waiting }) },
    o.conversations > 0 && { key: "conversations", text: t("handOver.conversations", { name, count: o.conversations }) },
    heldNote(
      o,
      (count, items) => (readOnly ? t("handOver.heldPaused", { name, count, items }) : t("handOver.heldDeleted", { name, count, items, how: heldEnds(o, t) })),
      counts,
    ),
  ].filter((n): n is { key: string; text: string } => Boolean(n));
  if (!handed && !notes.length) return null;
  const ordered = candidates().sort((a, b) => Number(b.userId === youId) - Number(a.userId === youId));
  const toHelp = [t("handOver.toHelp"), all && hasPrivate && t("handOver.toHelpPrivate"), all && hasLists && t("handOver.toHelpLists")]
    .filter(Boolean)
    .join(" ");
  const picker = (
    <select
      id="hand-over-to"
      aria-label={t("handOver.to")}
      aria-describedby={deletes ? undefined : "hand-over-to-help"}
      className="mt-2 h-11 w-full max-w-80 rounded-md border border-input bg-surface px-3 text-sm"
      value={choice.kind === "to" ? choice.to : ""}
      onChange={(e) => setChoice({ kind: "to", to: e.target.value })}
    >
      <option value="" disabled>
        {t("handOver.choose")}
      </option>
      {ordered.map((c) => (
        <option key={c.userId} value={c.userId}>
          {/* Each with its email: a name alone, even one that reads "You", could be anyone's. */}
          {`${c.userId === youId ? t("handOver.you", { name: c.name }) : c.name} · ${c.email}`}
        </option>
      ))}
    </select>
  );
  return (
    <>
      {handed && (
        <>
          <div className="mt-4 rounded-2xl bg-stripe px-4 py-3">
            <h3 className="text-[13px] font-semibold">
              {organization ? t("handOver.ownsOrganization", { name, count: o.workspaces ?? 1 }) : t("handOver.owns", { name })}
            </h3>
            <p className="text-sm">
              {counts(shown)}.{all && (hasPrivate || hasLists) ? ` ${t("handOver.including", { items: counts([...privates, ...lists]) })}` : ""}
            </p>
          </div>
          {!deletes && (
            // A single choice: no radio, just who takes them.
            <div className="mt-4">
              <label htmlFor="hand-over-to" className="block text-[13px] font-semibold">
                {t("handOver.to")}
              </label>
              <p id="hand-over-to-help" className="text-[13px] text-muted">
                {toHelp}
              </p>
              {picker}
            </div>
          )}
          {deletes && (
            <fieldset className="mt-4">
              <legend className="mb-1 text-[13px] font-semibold">{t("handOver.legend")}</legend>
              <label className={`flex min-h-11 cursor-pointer gap-3 rounded-xl px-3 py-2 ${choice.kind === "to" ? "bg-stripe" : ""}`}>
                <input
                  type="radio"
                  name="hand-over"
                  className="mt-1 size-5 accent-[var(--accent)]"
                  checked={choice.kind === "to"}
                  onChange={() => setChoice({ kind: "to", to: "" })}
                  aria-describedby="hand-over-to-help"
                />
                <span className="flex-1">
                  <span className="block font-semibold">{t("handOver.to")}</span>
                  <span id="hand-over-to-help" className="block text-[13px] text-muted">
                    {toHelp}
                  </span>
                  {choice.kind === "to" && picker}
                </span>
              </label>
              {
                <label className={`flex min-h-11 cursor-pointer gap-3 rounded-xl px-3 py-2 ${choice.kind === "delete" ? "bg-stripe" : ""}`}>
                  <input
                    type="radio"
                    name="hand-over"
                    className="mt-1 size-5 accent-[var(--accent)]"
                    checked={choice.kind === "delete"}
                    onChange={() => setChoice({ kind: "delete" })}
                    aria-describedby="hand-over-delete-help"
                  />
                  <span className="flex-1">
                    <span className="block font-semibold">{t("handOver.delete")}</span>
                    <span id="hand-over-delete-help" className="block text-[13px] text-muted">
                      {t("handOver.deleteHelp", { items: counts(privates), count: privates.reduce((n, [, c]) => n + c, 0) })}
                      {hasLists && ` ${t("handOver.deleteHelpLists", { items: counts(lists), count: lists.reduce((n, [, c]) => n + c, 0) })}`}
                    </span>
                  </span>
                </label>
              }
            </fieldset>
          )}
        </>
      )}
      {notes.length > 0 && (
        <div className="mt-4 space-y-1.5 rounded-2xl bg-soft px-4 py-3 text-sm">
          {notes.map((n) => (
            <p key={n.key}>{n.text}</p>
          ))}
        </div>
      )}
    </>
  );
}

/** What a removal left with the person, by reason (`leftOf` on the server). */
export type Left = {
  private: { agents: number; triggers: number; workflows: number; pages: number };
  custom: { agents: number; triggers: number; pages: number; workflows: number };
  restricted: { agents: number; triggers: number; workflows: number; schedules: number; pages: number };
};

/** What a removal's outcome adds: what stayed with the person, by reason and kind, never which. */
export function useLeftSaid() {
  const { t } = useTranslation("settings");
  const counts = useCounts();
  return (name: string, left?: Left) => {
    if (!left) return "";
    const { private: p, custom: c, restricted: r } = left;
    const closed = counts([
      ["privateAgents", p.agents],
      ["privateTriggers", p.triggers],
      ["privateWorkflows", p.workflows],
    ]);
    const closedPages = counts([["privatePages", p.pages]]);
    const listed = counts([
      ["listAgents", c.agents],
      ["listTriggers", c.triggers],
      ["listWorkflows", c.workflows],
      ["listPages", c.pages],
    ]);
    const held = counts([
      ["agents", r.agents],
      ["triggers", r.triggers],
      ["workflows", r.workflows],
      ["schedules", r.schedules],
      ["pages", r.pages],
    ]);
    return [
      closed && t("handOver.left", { name, items: closed }),
      closedPages && t("handOver.leftPages", { name, items: closedPages }),
      listed && t("handOver.leftLists", { name, items: listed }),
      held && t("handOver.leftRestricted", { name, items: held, count: r.agents + r.triggers + r.workflows + r.schedules + r.pages }),
    ]
      .filter(Boolean)
      .join(" ");
  };
}

/** For a dialog that asks nothing of what the person owns: never fetched. */
export const NO_QUERY = { queryKey: ["no-hand-over"], queryFn: (): Promise<Owned> => Promise.reject(new Error("unused")) };

export const ownedInWorkspace = (scope: { organizationId: string; workspaceId: string }, userId: string) =>
  orpc.workspace.ownedBy.queryOptions({ input: { ...scope, userId } });
export const ownedInOrganization = (userId: string) => orpc.organization.ownedBy.queryOptions({ input: { userId } });
