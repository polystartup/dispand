import { useQuery } from "@tanstack/react-query";
import { openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { Link } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { extraOf } from "../access/KindNotes.tsx";

/**
 * Who has access to a skill: Workspace, or Private to its owner. A plugin's skill, the built-in one and one Stem carries stay the
 * workspace's, each saying why; narrowing one, the dialog names the agents that will stop for others (`preview.using`).
 */
export function SkillAccess({ pkg }: { pkg: { packageId: string; builtIn: boolean; plugin?: unknown } }) {
  const { t } = useTranslation("skills");
  return (
    <ItemAccess
      item={{ kind: "skill", id: pkg.packageId }}
      extraOf={extraOf}
      extra={{
        notes: (access, state, _notes, close) =>
          openToAll(state) && ownersAlone({ access }) ? (
            <p>{t("access.narrow")}</p>
          ) : state.settings.includes("private") ? null : pkg.builtIn ? (
            <p>{t("access.builtIn")}</p>
          ) : pkg.plugin ? (
            <p>{t("access.plugin")}</p>
          ) : (
            <OnStem close={close} />
          ),
      }}
    />
  );
}

/** A skill Stem carries stays the workspace's: the way to Stem's skills, to take it off first. */
function OnStem({ close }: { close: () => void }) {
  const { t } = useTranslation("skills");
  const stem = useQuery(orpc.agents.assistant.queryOptions());
  const id = stem.data?.agentId;
  return (
    <p>
      <Trans
        t={t}
        i18nKey="access.onStem"
        components={{ stem: id ? <Link to="/settings/agents/$id" params={{ id }} hash="agent-skills" onClick={close} className="underline" /> : <span /> }}
      />
    </p>
  );
}
