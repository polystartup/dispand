import { opensFrom, openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { extraOf, Opening } from "../access/KindNotes.tsx";
import { List } from "../questions/ProposalPermissions.tsx";

const ACCESS = ["private", "workspace"] as const;
export type Access = (typeof ACCESS)[number];
type SkillUsed = { packageId: string; name: string };

/** "Who has access" to an agent: Private or Workspace, each with what it means. */
export function AccessChoice({
  value,
  disabled = false,
  follows,
  onChange,
}: {
  value: Access;
  disabled?: boolean;
  /** A new agent's skills: Private says it still follows them. */
  follows?: SkillUsed[];
  onChange: (access: Access) => void;
}) {
  const { t } = useTranslation("agents");
  const id = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("access.label")}</legend>
      {ACCESS.map((access) => (
        <label key={access} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-access`}
            value={access}
            checked={value === access}
            disabled={disabled}
            onChange={() => onChange(access)}
            aria-labelledby={`${id}-${access}-word`}
            aria-describedby={`${id}-${access}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <span id={`${id}-${access}-word`}>{t(`access.${access}`)}</span>
            <span id={`${id}-${access}`} className="block text-[12px] text-faint">
              <span className="block">{t(`access.${access}Text`)}</span>
              {ownersAlone({ access }) && follows && (
                <span className="block">
                  <FollowsShared skills={follows} />
                </span>
              )}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Who has access to an agent there is: its line, with the dialog any item has behind Change, and what opening or narrowing it means. */
export function AgentAccess({ agent, onOpened }: { agent: { id: string; access: string; template?: string | null; plugin?: unknown }; onOpened: () => void }) {
  const { t } = useTranslation("agents");
  return (
    <ItemAccess
      item={{ kind: "agent", id: agent.id }}
      extraOf={extraOf}
      extra={{
        notes: (access, state, notes, close) =>
          opensFrom(state.access, access) ? (
            <Opening id={agent.id} to={access} told={notes?.opening} close={close} />
          ) : openToAll(state) && !openToAll({ access }) ? (
            <p>{t("access.narrow")}</p>
          ) : agent.plugin && !state.settings.includes("custom") ? (
            // Why it takes neither Private nor a list; its ways out are on its page: Make a private copy, and the plugin's well with Unlink for a template's.
            <p>{t(agent.template ? "access.plugin_unlink" : "access.plugin")}</p>
          ) : null,
        // Opened only: a private agent may consult private ones, and keeps them listed.
        ...(ownersAlone(agent) ? { onSaved: onOpened } : {}),
      }}
    />
  );
}

/** What a private agent still follows: the workspace's shared skills it uses, each a link, and its harness. */
function FollowsShared({ skills }: { skills: SkillUsed[] }) {
  const { t } = useTranslation("agents");
  return (
    <>
      {skills.length > 0 && (
        <>
          <Trans
            t={t}
            i18nKey="access.follows.skills"
            components={{
              skills: (
                <List
                  // In a new tab: what is typed in the agent's form stays.
                  nodes={skills.map((s) => (
                    <Link to="/settings/skills" search={{ skill: s.packageId }} target="_blank" className="underline">
                      {s.name}
                      <span className="sr-only">{t("access.follows.newTab")}</span>
                    </Link>
                  ))}
                />
              ),
            }}
          />{" "}
        </>
      )}
      {t("access.follows.harness")}
    </>
  );
}
