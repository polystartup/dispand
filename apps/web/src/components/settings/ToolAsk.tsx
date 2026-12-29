import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import { type ActionLimits, ToolLimits } from "./ToolLimits.tsx";

export type AskAction = {
  name: string;
  description: string;
  readOnly: boolean;
  permission: "run" | "ask" | "off";
  /** It asks before every call whatever is set (Dispand's queue_merge): no Ask switch, no "run when". */
  alwaysAsks?: true;
  last30Days: Counts;
  /** None where the server doesn't make the call itself: a runner's tool. */ limits?: ActionLimits | null;
};
type Counts = { asked: number; allowed: number; declined: number; people: number; ran: number | null };

/** Each action is enabled separately; enabling it starts with Ask rather than a silent grant. */
export function ToolAsk({
  tool,
  actions,
  onChange,
  busy = false,
  limited,
}: {
  tool: string;
  actions: AskAction[];
  onChange: (action: string, permission: AskAction["permission"]) => void;
  busy?: boolean;
  /** Whose limits are set here, and on which tool. */ limited?: { agentId: string; toolId: string };
}) {
  const { t } = useTranslation("agents");
  const id = useId();
  /** What the action's permission led to in 30 days, or what an earlier one did; none when its calls aren't known. */
  const used = ({ permission, last30Days: { asked, allowed, declined, people, ran } }: AskAction) => {
    if (ran && (permission === "run" || !asked)) return t("toolAsk.ran", { count: ran });
    if (asked) {
      const context = people === 0 ? "nobody" : people === 1 ? "single" : "many";
      return t("toolAsk.asked", { context, count: asked, allowed, declined, people });
    }
    return ran === null ? null : t("toolAsk.unused");
  };
  if (actions.length === 0) return <p className="text-[12px] text-faint">{t("toolAsk.none")}</p>;
  const asking = actions.filter((a) => a.permission === "ask").length;
  const off = actions.filter((a) => a.permission === "off").length;
  return (
    <details className="text-[13px]">
      <summary className="cursor-pointer text-muted">
        {t(off > 0 ? "toolAsk.summaryOff" : "toolAsk.summary", {
          context: actions.length === 1 ? "single" : "many",
          actions: actions.length,
          count: asking,
          off,
        })}
      </summary>
      <div role="group" aria-label={t("toolAsk.group", { tool })} className="mt-2 space-y-2">
        {actions.map((a, i) => {
          const line = used(a);
          return (
            <div key={a.name}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <label className="flex min-w-0 items-start gap-2">
                  <input
                    type="checkbox"
                    aria-label={t("toolAsk.enable", { tool, action: a.name })}
                    aria-describedby={line ? `${id}-${i}` : undefined}
                    disabled={busy}
                    checked={a.permission !== "off"}
                    onChange={(e) => onChange(a.name, e.target.checked ? "ask" : "off")}
                    className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
                  />
                  <span className="min-w-0">
                    <code className="break-all font-mono text-[12.5px]">{a.name}</code>
                    {a.readOnly && <span className="ml-2 text-[12px] text-faint">{t("toolAsk.readOnly")}</span>}
                    {a.description && <span className="block truncate text-[12px] text-faint">{a.description}</span>}
                  </span>
                </label>
                {a.permission !== "off" && a.alwaysAsks && <span className="shrink-0 text-[12px] text-muted">{t("toolAsk.alwaysAsks")}</span>}
                {a.permission !== "off" && !a.alwaysAsks && (
                  <label className="flex shrink-0 items-center gap-2 text-[12px] text-muted">
                    {t("toolAsk.ask")}
                    <Switch
                      aria-label={t("toolAsk.askLabel", { tool, action: a.name })}
                      disabled={busy}
                      checked={a.permission === "ask"}
                      onChange={(e) => onChange(a.name, e.target.checked ? "ask" : "run")}
                      className="size-4 accent-[var(--color-accent)]"
                    />
                  </label>
                )}
              </div>
              {/* Dispand's publish_branch (`git/actions.ts`): set to run, nobody sees a push's commits before they land. */}
              {a.name === "publish_branch" && a.permission === "run" && <p className="mt-0.5 pl-6 text-[12px] text-danger">{t("toolAsk.publishRuns")}</p>}
              {line && (
                <p id={`${id}-${i}`} className="mt-0.5 pl-6 text-[12px] text-faint">
                  {line}
                </p>
              )}
              {limited && a.limits && a.permission !== "off" && (
                <ToolLimits {...limited} action={a.name} permission={a.permission} limits={a.limits} alwaysAsks={a.alwaysAsks === true} />
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[12px] text-faint">{t("toolAsk.note")}</p>
    </details>
  );
}
