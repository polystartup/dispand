import { useId } from "react";
import { useTranslation } from "react-i18next";

export type HeldAccess = "private" | "workspace";

const ACCESSES: readonly HeldAccess[] = ["private", "workspace"];

/**
 * Who a new runner or model key serves, as it is added: its owner's own work alone (Private), or anyone's in the workspace.
 * Only who holds the kind's permission (`shares`) may give it to the workspace; anyone else adds a Private one, told so.
 * Changed later in its "Who has access" dialog.
 */
export function HeldAccessChoice({
  kind,
  value,
  onChange,
  shares,
  workspace,
}: {
  kind: "runner" | "harness";
  value: HeldAccess;
  onChange: (access: HeldAccess) => void;
  shares: boolean;
  workspace: string;
}) {
  const { t } = useTranslation("harnesses");
  const id = useId();
  if (!shares) return <p className="text-[13px] text-muted">{t(`heldAccess.${kind}.privateOnly`)}</p>;
  return (
    <fieldset>
      <legend className="mb-1.5 text-[14px] font-medium">{t("heldAccess.question")}</legend>
      {ACCESSES.map((access) => (
        <label key={access} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-access`}
            value={access}
            checked={value === access}
            onChange={() => onChange(access)}
            aria-describedby={`${id}-${access}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            {t(`heldAccess.${access}`, { workspace })}
            <span id={`${id}-${access}`} className="block text-[12px] text-faint">
              {t(`heldAccess.${kind}.${access}Detail`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Its access in a list's words: Private or Workspace, and paused while its owner is Read-only. */
export function HeldBadge({ item }: { item: { access: string; paused?: boolean } }) {
  const { t } = useTranslation("harnesses");
  return (
    <span className="ml-2 text-[12px] text-muted">
      {t(item.access === "private" ? "heldAccess.badgePrivate" : "heldAccess.badgeWorkspace")}
      {item.paused && <span className="ml-2 font-medium text-danger">{t("heldAccess.paused")}</span>}
    </span>
  );
}
