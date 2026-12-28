import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";

/**
 * A Job's calls whose answer was lost (`tool_effects`): each may or may not have happened, so it is said, with the tool,
 * the action and when, never what was sent. Nothing when there are none.
 */
export function RunUncertain({ calls = [] }: { calls?: RunSnapshot["uncertain"] }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  if (!calls.length) return null;
  return (
    <ul role="status" className="mt-3 space-y-1 rounded-xl bg-surface px-4 py-3 text-[14px] shadow-card">
      {calls.map((c) => (
        <li key={c.id}>
          {t(c.asked ? "uncertain.asked" : "uncertain.line", {
            id: c.id,
            action: c.action,
            tool: c.tool ?? t("uncertain.goneTool"),
            when: format.dateTime(c.at),
          })}
        </li>
      ))}
    </ul>
  );
}
