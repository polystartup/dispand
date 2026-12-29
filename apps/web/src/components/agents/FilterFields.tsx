import { FILTER_FIELD, MAX_FILTER_FIELD, MAX_FILTER_FIELDS, type TriggerConfig } from "@dispand/domain/triggers/model";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Textarea } from "@/components/ui/textarea";
import { FormField } from "../settings/parts.tsx";

const FIELD = "trigger-filter-fields";

/** The paths typed, one a line, once each: a space or a comma inside a line is the path's, which the check refuses. */
const pathsOf = (text: string): string[] => [
  ...new Set(
    text
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean),
  ),
];

export type FilterFieldList = ReturnType<typeof useFilterFields>;

/** A webhook or poll trigger's "Fields agents may filter on" as the sheet holds it until it saves, checked on blur and on Save. */
export function useFilterFields(config?: TriggerConfig) {
  const { t } = useTranslation("agents");
  const saved = config && (config.kind === "webhook" || config.kind === "poll") ? (config.filterFields ?? []) : [];
  const [text, setText] = useState(saved.join("\n"));
  const [error, setError] = useState<string>();
  return {
    text,
    error,
    type: (typed: string) => {
      setText(typed);
      setError(undefined);
    },
    check: () => {
      const paths = pathsOf(text);
      const bad = paths.find((p) => p.length > MAX_FILTER_FIELD || !FILTER_FIELD.test(p));
      const problem =
        bad !== undefined
          ? t("filterFields.problem", { name: bad.length > MAX_FILTER_FIELD ? `${bad.slice(0, MAX_FILTER_FIELD)}…` : bad })
          : paths.length > MAX_FILTER_FIELDS
            ? t("filterFields.count", { count: MAX_FILTER_FIELDS })
            : undefined;
      setError(problem);
      return problem;
    },
    focus: () => document.getElementById(FIELD)?.focus(),
    /** Its part of the config: none when the list is empty. */
    config: () => (text.trim() ? { filterFields: pathsOf(text) } : {}),
  };
}

/** The fields of the trigger's items a Job's wait on it may filter on, one path per line. Listing one lets an agent learn its value. */
export function FilterFields({ fields }: { fields: FilterFieldList }) {
  const { t } = useTranslation("agents");
  return (
    <FormField label={t("filterFields.label")} htmlFor={FIELD} hint={t("filterFields.hint")} error={fields.error}>
      <Textarea
        id={FIELD}
        rows={2}
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        className="min-h-16 font-mono"
        placeholder={t("filterFields.placeholder")}
        value={fields.text}
        onChange={(e) => fields.type(e.target.value)}
        onBlur={fields.check}
      />
    </FormField>
  );
}
