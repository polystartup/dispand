import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cliLabels } from "../settings/parts.tsx";
import { type CliKind, usePlanText } from "../settings/PlanLimits.tsx";
import { cell, SpendingTable } from "./Table.tsx";

const KINDS: CliKind[] = ["claude-code", "codex"];

/**
 * Under Subscription usage: each runner's own (shared) CLI plan, as its runner last reported it, with the harnesses
 * that use it. Absent until a runner reports one: a key login has none. A person's own plans are on Your usage.
 */
export function PlanLimits() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const text = usePlanText();
  const runners = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 60_000 }));
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const plans = (runners.data ?? []).flatMap((runner) =>
    KINDS.flatMap((kind) => {
      const report = runner.planLimits[kind];
      return report && (report.windows.length > 0 || text.reached(report)) ? [{ runner, kind, report }] : [];
    }),
  );
  if (plans.length === 0) return null;
  return (
    <div className="mt-6">
      <h3 id="spending-plan-limits" className="text-[15px] font-medium">
        {t("planLimits.title")}
      </h3>
      <p className="mb-3 text-[14px] text-muted">{t("planLimits.text")}</p>
      <div className="space-y-5">
        {plans.map(({ runner, kind, report }) => {
          const id = `plan-${runner.id}-${kind}`;
          const users = (harnesses.data ?? []).filter((h) => h.type === "cli" && h.runnerId === runner.id && h.kind === kind).map((h) => h.name);
          return (
            <div key={id}>
              <h4 id={id} className="text-[14px] font-medium">
                {t("planLimits.account", { cli: cliLabels[kind], runner: runner.name })}
              </h4>
              <p className="text-[13px] text-muted">
                {users.length > 0 && `${t("planLimits.usedBy", { names: format.list(users) })} · `}
                {text.reported(report)}
              </p>
              {text.reached(report) && <p className="text-[13px] text-danger">{t("planLimits.reached")}</p>}
              {report.windows.length > 0 && (
                <SpendingTable labelledBy={id} head={[t("planLimits.window"), t("planLimits.used"), t("planLimits.resets")]}>
                  {report.windows.map((w) => {
                    const shown = text.window(w);
                    return (
                      <tr key={`${w.minutes}:${w.model ?? ""}`}>
                        <th scope="row" className={`${cell} font-normal`}>
                          {shown.name}
                        </th>
                        <td className={cell}>{shown.percent ?? <span className="text-muted">{shown.text}</span>}</td>
                        <td className={cell}>{(shown.percent !== undefined && text.resets(w)) ?? "—"}</td>
                      </tr>
                    );
                  })}
                </SpendingTable>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
