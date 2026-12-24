import { useId } from "react";
import { useTranslation } from "react-i18next";

export type SignInMode = "each" | "shared";

/** The catalog's mail and calendar entries sign each person in by default; every other tool, one account for the workspace. */
const EACH_BY_DEFAULT = ["gmail", "microsoft-mail", "microsoft-calendar"];
export const defaultSignInMode = (catalogId?: string | null): SignInMode => (catalogId && EACH_BY_DEFAULT.includes(catalogId) ? "each" : "shared");

const MODES = ["each", "shared"] as const;

/** "Who signs in", asked before Connect on a tool that signs in with OAuth. Native radios: the arrow keys move between them. */
export function WhoSignsIn({ value, onChange }: { value: SignInMode; onChange: (mode: SignInMode) => void }) {
  const { t } = useTranslation("tools");
  const id = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("own.who.legend")}</legend>
      {MODES.map((mode) => (
        <label key={mode} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-who`}
            value={mode}
            checked={value === mode}
            onChange={() => onChange(mode)}
            aria-describedby={`${id}-${mode}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            {t(`own.who.${mode}`)}
            <span id={`${id}-${mode}`} className="block text-[12px] text-faint">
              {t(`own.who.${mode}Text`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
