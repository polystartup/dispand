import { byList, opensFrom, ownersAlone } from "@dispand/domain/access/settings";
import { Link } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { AccountsLine, DropLines, isYours, ownerOf, type PrivateTool } from "../agents/TriggerAccess.tsx";
import type { Trigger } from "../agents/TriggerList.tsx";
import { ItemAccess } from "./ItemAccess.tsx";
import type { Access, AccessNotes, Extra, ExtraOf } from "./types.ts";

// What each kind says in "Who has access" as a setting is chosen: read from its check alone (`AccessNotes`), the same in its
// own dialog and in the other item's a refusal opens, whose save writes both.

/** The notes of each kind: an agent's opening, all a trigger's save means, and what a workflow's change opens or stops. */
export const extraOf: ExtraOf = (item) =>
  item.kind === "agent"
    ? { notes: (access, state, notes, close) => opensFrom(state.access, access) && <Opening id={item.id} to={access} told={notes?.opening} close={close} /> }
    : item.kind === "trigger"
      ? { notes: (access, state, notes) => notes && <TriggerLines notes={notes} access={access} changes={access !== state.access} /> }
      : item.kind === "workflow"
        ? { notes: (access, state) => access !== state.access && <WorkflowLine access={access} /> }
        : undefined;

/** What a workflow's change means: who lists, runs and changes it, and its runs; those it already started stay readable. */
function WorkflowLine({ access }: { access: Access }) {
  const { t } = useTranslation("workflows");
  return <p>{t(ownersAlone({ access }) ? "access.narrow" : byList({ access }) ? "access.custom" : "access.open")}</p>;
}

/** What opening a private agent does: what the workspace will see, and, once checked, its memory, to clear first. */
export function Opening({ id, to, told, close }: { id: string; to: string; told: AccessNotes["opening"] | undefined; close: () => void }) {
  const custom = to === "custom";
  const { t } = useTranslation("agents");
  return (
    <>
      <p>{t(custom ? "access.open.textCustom" : "access.open.text")}</p>
      {told?.triggers && <p>{t("access.open.triggers")}</p>}
      {told?.memory && (
        <p>
          <Trans
            t={t}
            i18nKey={custom ? "access.open.memoryCustom" : "access.open.memory"}
            components={{ look: <Link to="/settings/agents/$id" params={{ id }} search={{ tab: "memory" }} onClick={close} className="underline" /> }}
          />
        </p>
      )}
    </>
  );
}

/** A plugin's trigger: why the dialog offers it no list, said under whatever its check says. */
const fromPlugin = (why: string): Extra => ({
  notes: (access, state, notes) => (
    <>
      {notes && <TriggerLines notes={notes} access={access} changes={access !== state.access} />}
      <p>{why}</p>
    </>
  ),
});

/** What saving a trigger's access says: to its owner, the accounts it opens and the sign-ins that stopped working; opening a private one, what goes. */
function TriggerLines({ notes, access, changes }: { notes: AccessNotes; access: Access; changes: boolean }) {
  const { t } = useTranslation("tools");
  const format = useFormat();
  const { accounts, dropped = [] } = notes;
  return (
    <>
      {accounts && (
        <p>
          <AccountsLine names={accounts.map((a) => a.name)} access={ownersAlone({ access }) ? "private" : byList({ access }) ? "custom" : "workspace"} />
        </p>
      )}
      {changes && dropped.length > 0 && <p>{t("own.access.dropsAccount", { tool: format.list(dropped) })}</p>}
      {(notes.drops || notes.opensItems) && <DropLines drops={notes.drops ?? false} opens={!!notes.opensItems} />}
    </>
  );
}

/** Who has access to a trigger there is: its line, with the dialog any item has behind Change; to anyone but its owner, why only they change it. */
export function TriggerItemAccess({ trigger, used }: { trigger: Trigger; used: PrivateTool[] }) {
  const { t } = useTranslation("tools");
  return (
    <div className="space-y-1">
      <ItemAccess item={{ kind: "trigger", id: trigger.id }} extraOf={extraOf} extra={trigger.plugin ? fromPlugin(t("own.access.plugin")) : undefined} />
      {!isYours(trigger) && used.length > 0 && (
        <p className="text-[13px] text-muted">{t("own.access.theirs", { person: ownerOf(trigger)?.name ?? t("own.access.someone") })}</p>
      )}
    </div>
  );
}
