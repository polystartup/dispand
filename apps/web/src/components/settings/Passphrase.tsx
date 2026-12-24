import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { suggestPassphrase } from "../../lib/passphrase.ts";

export const MIN_PASSPHRASE = 12;
export type Passphrase = { first: string; again: string };
/** Why a passphrase can't be used yet; null once it can. */
export const passphraseProblem = ({ first, again }: Passphrase): "short" | "differ" | null =>
  first.length < MIN_PASSPHRASE ? "short" : first !== again ? "differ" : null;

/** The passphrase a file is encrypted with, typed twice or suggested, with what its loss means. `problem` is said once asked for. */
export function PassphraseFields({
  value,
  onChange,
  problem,
  disabled,
}: {
  value: Passphrase;
  onChange: (next: Passphrase) => void;
  problem: "short" | "differ" | null;
  disabled: boolean;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const [shown, setShown] = useState({ first: false, again: false });
  const [suggested, setSuggested] = useState("");
  const [copied, setCopied] = useState<"copied" | "failed">();
  const field = (which: "first" | "again") => (
    <div className="space-y-1.5">
      <label htmlFor={`${id}-${which}`} className="block text-[13px] font-medium text-muted">
        {t(`exportCopy.passphrase.${which}`)}
      </label>
      <div className="flex gap-2">
        <Input
          id={`${id}-${which}`}
          type={shown[which] ? "text" : "password"}
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          value={value[which]}
          disabled={disabled}
          aria-invalid={problem === (which === "first" ? "short" : "differ") || undefined}
          aria-describedby={which === "first" ? `${id}-lost${problem === "short" ? ` ${id}-problem` : ""}` : problem === "differ" ? `${id}-problem` : undefined}
          onChange={(e) => onChange({ ...value, [which]: e.target.value })}
        />
        <Button
          type="button"
          variant="outline"
          className="shrink-0"
          aria-label={t(`exportCopy.passphrase.${shown[which] ? "hide" : "show"}Named`, { field: t(`exportCopy.passphrase.${which}`) })}
          onClick={() => setShown({ ...shown, [which]: !shown[which] })}
        >
          {t(`exportCopy.passphrase.${shown[which] ? "hide" : "show"}`)}
        </Button>
      </div>
    </div>
  );
  const [first, again] = [field("first"), field("again")];
  return (
    <div className="space-y-3">
      {first}
      {again}
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-[13px] text-danger">
          {t(`exportCopy.passphrase.${problem}`, { count: MIN_PASSPHRASE })}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          variant="outline"
          className="w-full sm:w-auto"
          disabled={disabled}
          onClick={() => {
            const words = suggestPassphrase();
            onChange({ first: words, again: words });
            setSuggested(words);
            setCopied(undefined);
            setShown({ first: true, again: true });
          }}
        >
          {t("exportCopy.passphrase.suggest")}
        </Button>
        {suggested !== "" && value.first === suggested && (
          <Button
            type="button"
            variant="outline"
            className="w-full sm:w-auto"
            onClick={() =>
              void navigator.clipboard.writeText(suggested).then(
                () => setCopied("copied"),
                () => setCopied("failed"),
              )
            }
          >
            {t("exportCopy.passphrase.copy")}
          </Button>
        )}
      </div>
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {copied && t(`exportCopy.passphrase.${copied}`)}
      </p>
      <p id={`${id}-lost`} className="text-[14px]">
        {t("exportCopy.passphrase.lost")}
      </p>
    </div>
  );
}
