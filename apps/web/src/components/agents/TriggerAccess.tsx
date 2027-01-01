import { openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useText } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { Trigger } from "./TriggerList.tsx";

export type Access = "private" | "workspace";

/** The tools of private accounts a trigger uses: those its agent may use, and the one it polls; none for a chat. `polled`: the private one a poll of this tool reads, else null. `opened`: its agent is the workspace's. */
export function usePrivateTools(agentId: string, pollToolId?: string, chat = false) {
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const tools = useQuery(orpc.tools.list.queryOptions());
  const held = new Set([...(agent.data?.tools ?? []).map((t) => t.toolId), ...(pollToolId ? [pollToolId] : [])]);
  const own = (tools.data ?? []).filter((tool) => tool.signInMode === "private");
  return {
    used: chat ? [] : own.filter((tool) => held.has(tool.id)),
    polled: (id: string | undefined) => own.find((tool) => tool.id === id)?.id ?? null,
    opened: !!agent.data && openToAll(agent.data),
  };
}

export type PrivateTool = { id: string; serverName: string; mine?: { id?: string; status: string } | null };
/** The reader's accounts a page names of these tools: those connected. Its yes is for these alone, each by its sign-in: one made since isn't it. */
const connected = (used: PrivateTool[]) => used.filter((tool) => tool.mine?.id && tool.mine.status === "connected");
export const accountsShown = (used: PrivateTool[]) => connected(used).map((tool) => ({ tool: tool.id, signIn: tool.mine!.id! }));

export const ownerOf = (trigger: Trigger | undefined) => (trigger && "owner" in trigger ? trigger.owner : null);

/** Whether changing a trigger from `before` to `access` opens a private one to the workspace whose items and deliveries the Audit counted. */
export const opensItems = (before: { access?: unknown; config?: unknown } | undefined, access: unknown) =>
  !!before &&
  ownersAlone({ access: String(before.access) }) &&
  !ownersAlone({ access: String(access) }) &&
  ["poll", "webhook"].includes(String((before.config as { kind?: unknown } | undefined)?.kind));

/** What a change drops of a trigger (`drops`), with the table changes that wait on it and start Jobs of the workspace, and, as it opens one (`opens`, `opensItems`), that all it collected goes, whatever the counts, and what the Audit keeps: said before it is saved or approved. */
export function DropLines({ drops, opens }: { drops?: Trigger["drops"] | false; opens: boolean }) {
  const { t } = useTranslation("tools");
  return (
    <>
      {opens && <p>{t("own.access.dropsAll")}</p>}
      {drops && drops.waiting > 0 && <p>{t("own.access.dropsWaiting", { count: drops.waiting })}</p>}
      {drops && !!drops.changes && <p>{t("own.access.changesStart", { count: drops.changes })}</p>}
      {drops && drops.polls && <p>{t("own.access.dropsPolls")}</p>}
      {opens && <p>{t("own.access.auditKeeps")}</p>}
    </>
  );
}

/** The private accounts a trigger's Jobs use, by their tools' names (none: its person has none connected), and who reads what these bring back: the opening is for these alone. */
export function AccountsLine({ names, access }: { names: string[]; access: Access | "custom" }) {
  const { t } = useTranslation("tools");
  const format = useFormat();
  return <>{names.length ? t(`own.access.${access}Text`, { tool: format.list(names) }) : t(`own.access.${access}None`)}</>;
}

/** What saving the form drops of the trigger: once it opens a private one to the workspace, or makes it the saver's (as any save does once its owner left). */
export function Drops({ trigger, opening, takeOver }: { trigger: Trigger | undefined; opening: boolean; takeOver: boolean }) {
  if (!trigger) return null;
  const dropping = ownersAlone({ access: trigger.access ?? "" }) ? opening : takeOver || !ownerOf(trigger);
  return (
    <div role="status" className="text-[13px] text-muted empty:hidden">
      <DropLines drops={dropping && trigger.drops} opens={opening && opensItems(trigger, "workspace")} />
    </div>
  );
}

/** Whether the reader is whose Jobs it starts, who alone says who has access: a new trigger's maker. */
export const isYours = (trigger: Trigger | undefined) => !trigger || ownerOf(trigger)?.you === true;

/**
 * "Who has access", for a trigger that uses a private account or is private: Private (the default) or Workspace. Only the person whose account it
 * is, as its owner, can choose; anyone else reads whose it is. `value` is the choice shown; `trigger` absent: a new one (yours).
 */
export function TriggerAccess({
  used,
  usedBefore = [],
  saves = false,
  choose = true,
  trigger,
  value,
  onChange,
}: {
  /** The tools of the private accounts it uses. */
  used: PrivateTool[];
  /** Those the trigger uses as it is stored. */
  usedBefore?: PrivateTool[];
  /** Whether saving sends who has access, with the accounts it names: the trigger keeps no other. */
  saves?: boolean;
  /** False for one there is, whose access its dialog changes (`TriggerItemAccess`): only what its owner's accounts need is said. */
  choose?: boolean;
  trigger?: Trigger;
  value: Access;
  onChange: (access: Access) => void;
}) {
  const { t } = useTranslation("tools");
  const text = useText();
  const format = useFormat();
  const mine = connected(used);
  const names = mine.map((u) => u.serverName);
  const named = (tools: typeof used) => format.list(tools.map((u) => u.serverName));
  const id = useId();
  const owner = ownerOf(trigger);
  const yours = isYours(trigger);
  const allow = useMutation(orpc.triggers.allowAccount.mutationOptions());
  const line = useRef<HTMLDivElement>(null);
  // As the server has it once allowed, until the list, read again, gives a newer one.
  const [allowed, setAllowed] = useState<{ from: Trigger | undefined; now: Trigger }>();
  const now = allowed && allowed.from === trigger ? allowed.now : trigger;
  // Who can open it as saved: what Allow is for.
  const saved = now?.access ?? value;
  // One not connected is to connect first, and is asked for once it is.
  const lacks = used.filter((u) => now?.withoutAccount?.includes(u.id));
  const without = lacks.filter((u) => mine.includes(u));
  const unconnected = lacks.filter((u) => !mine.includes(u));
  // Allowed, but its sign-in stopped working: it isn't among those named, so saving who has access, or Allow, ends it.
  const dropped =
    now && yours && (saves || without.length > 0)
      ? used.filter((u) => u.mine?.status === "reauthorize" && usedBefore.some((b) => b.id === u.id) && !lacks.includes(u))
      : [];
  const options = [
    { key: "private" as const, hint: <AccountsLine names={names} access="private" /> },
    {
      key: "workspace" as const,
      hint: yours ? <AccountsLine names={names} access="workspace" /> : t("own.access.theirs", { person: owner?.name ?? t("own.access.someone") }),
    },
  ];
  return (
    <fieldset className="space-y-1">
      <legend className={choose ? "mb-1.5 text-[13px] font-medium text-muted" : "sr-only"}>{t("own.access.label")}</legend>
      {choose &&
        options.map((o) => (
          <label key={o.key} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
            <input
              aria-labelledby={`${id}-${o.key}-word`}
              type="radio"
              name={`${id}-access`}
              value={o.key}
              checked={value === o.key}
              disabled={!yours}
              onChange={() => onChange(o.key)}
              // A disabled option says why, and the one chosen says what it means.
              aria-describedby={!yours ? `${id}-workspace` : value === o.key ? `${id}-${o.key}` : undefined}
              className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
            />
            <span>
              <span id={`${id}-${o.key}-word`}>{t(`own.access.${o.key}`)}</span>
              {(!yours ? o.key === "workspace" : value === o.key) && (
                <span id={`${id}-${o.key}`} className="block text-[12px] text-faint">
                  {o.hint}
                </span>
              )}
            </span>
          </label>
        ))}
      {/* To its owner: what people here can do with their account when it is open to them, or that its Jobs don't use it yet. */}
      <div ref={line} tabIndex={-1} role="status" className="space-y-2 text-[13px] text-muted outline-none empty:hidden">
        {/* With no setting to pick, what saving does with the accounts it names is said all the same. */}
        {!choose && saves && mine.length > 0 && (
          <p>
            <AccountsLine names={names} access={value} />
          </p>
        )}
        {now?.information && <p>{text(now.information)}</p>}
        {unconnected.length > 0 && <p>{t("own.access.unconnected", { tool: named(unconnected) })}</p>}
        {dropped.length > 0 && <p>{t("own.access.dropsAccount", { tool: named(dropped) })}</p>}
        {/* A setting chosen here and not saved yet: its save allows the accounts, as it says; Allow is for the trigger as saved. */}
        {now && without.length > 0 && !(choose && value !== saved) && (
          <>
            {/* With no setting shown, what allowing means for who reads it is said here, before the button. */}
            {!choose && (
              <p>
                {/* As saved: allowing saves no setting the form holds. */}
                <AccountsLine names={without.map((u) => u.serverName)} access={ownersAlone({ access: saved }) ? "private" : "workspace"} />
              </p>
            )}
            {/* Open to the workspace, that colleagues may change what it reads with the account, with the settings shown or not. */}
            {openToAll({ access: saved }) && !now.information && <p>{t("own.access.workspaceChanges")}</p>}
            <p>{t("own.access.without", { tool: named(without) })}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-8 whitespace-normal"
              disabled={allow.isPending}
              // For every account it names, those the trigger is already allowed included: it is allowed no other.
              onClick={() =>
                allow.mutate(
                  { id: now.id, accounts: accountsShown(used), access: saved },
                  {
                    onSuccess: (made) => {
                      setAllowed({ from: trigger, now: made });
                      line.current?.focus();
                    },
                  },
                )
              }
            >
              {t("own.access.allow", { tool: named(mine) })}
            </Button>
          </>
        )}
      </div>
      {allow.error && (
        <p role="alert" className="text-[13px] text-danger">
          {allow.error.message}
        </p>
      )}
    </fieldset>
  );
}
