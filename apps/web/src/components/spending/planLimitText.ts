import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { usePlanText } from "../settings/PlanLimits.tsx";

/** A person's limit per window of their own subscription, by CLI then window key (`spending.mine`'s `caps`). */
export type OwnCaps = Record<string, Record<string, number>>;

/** The words of a hold at someone's own plan limit: their subscription's name, the window by its key (`300`, `10080:Opus`), the share, and the reset in the reader's zone. */
export function usePlanLimitText() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const text = usePlanText();
  return {
    subscription: (harness: string) => t(`mine.limit.cli.${harness === "codex" ? "codex" : "claude-code"}`),
    window: (key: string) => {
      const [minutes, ...model] = key.split(":");
      return text.name({ minutes: Number(minutes), model: model.length ? model.join(":") : undefined } as never);
    },
    percent: (n: number) => format.number(n / 100, { style: "percent", maximumFractionDigits: 0 }),
    time: (iso: string) => format.dateTime(Date.parse(iso), { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }),
  };
}
