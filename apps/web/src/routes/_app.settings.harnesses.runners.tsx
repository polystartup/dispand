import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { harnessTabs, type Runner } from "../components/settings/HarnessSheet.tsx";
import { Empty, List, OutdatedRunners, StatusDot } from "../components/settings/parts.tsx";
import { DiskLow } from "../components/settings/RunnerDisk.tsx";
import { HeldBadge } from "../components/settings/HeldAccess.tsx";
import { cliSummary, RunnerSheet } from "../components/settings/RunnerSheet.tsx";
import { useSubscriptions } from "../components/settings/Subscriptions.tsx";
import { Tabs } from "../components/settings/Tabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { useResourceEditor } from "../lib/resource-editor.ts";
import { orpc } from "../lib/api.ts";

export const Route = createFileRoute("/_app/settings/harnesses/runners")({
  component: Runners,
  validateSearch: z.object({ runner: z.string().max(100).optional() }),
});

function Runners() {
  const { t } = useTranslation("harnesses");
  const { runner: selectedId } = Route.useSearch();
  // Status is the hub's live view of each runner: refreshed every 5 s.
  const runners = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 5000 }));
  const subscriptions = useSubscriptions();
  const navigate = Route.useNavigate();
  const { manual, open, close } = useResourceEditor<{ runner?: Runner }>(selectedId, () => {
    void navigate({ search: (prev) => ({ ...prev, runner: undefined }), replace: true });
  });
  const linked = runners.data?.find((row) => row.id === selectedId);
  const sheet = manual !== undefined ? manual : linked ? { runner: linked } : null;
  const add = (
    <Button onClick={() => open({})}>
      <Plus /> {t("runners.add")}
    </Button>
  );

  return (
    <>
      <Tabs tabs={harnessTabs.map((tab) => ({ ...tab, label: t(tab.label) }))} />
      <div className="flex items-start justify-between gap-4">
        <PageHeader title={t("runners.title")} subtitle={t("runners.subtitle")} />
        {runners.data && runners.data.length > 0 && add}
      </div>
      <p className="mb-4 max-w-2xl text-[13px] text-muted">{t("heldAccess.holds")}</p>

      {runners.error && !runners.data && (
        <p role="alert" className="text-[14px] text-danger">
          {t("runners.failed")}
        </p>
      )}
      <OutdatedRunners runners={runners.data ?? []} />
      {runners.data?.length === 0 && (
        <Empty title={t("runners.emptyTitle")} text={t("runners.emptyText")}>
          {add}
        </Empty>
      )}
      {runners.data && runners.data.length > 0 && (
        <List>
          {runners.data.map((r) => {
            const held = subscriptions.data?.filter((e) => e.runnerId === r.id) ?? [];
            return (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => open({ runner: r })}
                  className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition hover:bg-hover"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-medium">
                      {r.name}
                      <HeldBadge item={r} />
                      {r.runnerUpdate === "available" && <span className="ml-2 text-[12px] text-muted">{t("runners.updateAvailable")}</span>}
                      {r.runnerUpdate === "updating" && <span className="ml-2 text-[12px] text-muted">{t("runners.updating")}</span>}
                      {r.draining && <span className="ml-2 text-[12px] text-muted">{t("runners.stopping")}</span>}
                    </span>
                    <span className="block truncate text-[13px] text-muted">
                      {r.owner && <span>{t("runnerSheet.registeredBy", { name: r.owner.name })} · </span>}
                      {cliSummary(t, r)}
                      {held.length > 0 && <span> · {t("subscription.enrolledShort")}</span>}
                      {held.some((e) => e.signInNeeded) && <span className="ml-2 font-medium text-danger">{t("subscription.signInNeededShort")}</span>}
                    </span>
                    <DiskLow runner={r} />
                  </span>
                  <StatusDot status={r.status} />
                </button>
              </li>
            );
          })}
        </List>
      )}

      {sheet && (
        <RunnerSheet
          key={sheet.runner?.id ?? "new"}
          runner={sheet.runner ? (runners.data?.find((r) => r.id === sheet.runner?.id) ?? sheet.runner) : undefined}
          onClose={close}
        />
      )}
    </>
  );
}
