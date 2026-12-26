import type { LimitAsked, LimitRule } from "@dispand/domain/agents/limits";
import { useTranslation } from "react-i18next";
import { useFormat } from "./format.ts";

/** A limit's rule in words, and why a call was asked about: from the rule a person set, never from what the agent wrote. */
export function useLimitWords() {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const values = ({ argument, value }: LimitRule) => ({
    argument,
    value: typeof value === "number" ? format.number(value, { maximumFractionDigits: 20 }) : Array.isArray(value) ? format.listOr(value) : value,
  });
  return {
    rule: (rule: LimitRule) => t(`limits.rule.${rule.operator}`, values(rule)),
    asked: (asked: LimitAsked) => {
      if (!("rule" in asked)) return t(`limits.asked.${asked.why}`);
      const { rule, why } = asked;
      if (why === "fails") return t(`limits.asked.fails.${rule.operator}`, values(rule));
      if (why === "type") return t(typeof rule.value === "number" ? "limits.asked.notNumber" : "limits.asked.notText", values(rule));
      return t(`limits.asked.${why}`, values(rule));
    },
  };
}
