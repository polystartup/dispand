import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { FilesLimitSetting } from "../components/settings/FilesLimitSetting.tsx";
import { StrictPermissions } from "../components/settings/StrictPermissions.tsx";
import { HarnessLimits } from "../components/settings/HarnessLimits.tsx";
import { PlanLimitsLine } from "../components/settings/PlanLimits.tsx";
import { cliFault, cliVersion, HarnessSheet, harnessTabs, type Harness } from "../components/settings/HarnessSheet.tsx";
import { Empty, List, NextStep, OutdatedRunners, StatusDot } from "../components/settings/parts.tsx";
import { HeldBadge } from "../components/settings/HeldAccess.tsx";
import { Tabs } from "../components/settings/Tabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { useResourceEditor } from "../lib/resource-editor.ts";
import { orpc } from "../lib/api.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { useCan } from "../lib/can.ts";

export const Route = createFileRoute("/_app/settings/harnesses/")({
  component: Harnesses,
  validateSearch: z.object({ harness: z.string().max(100).optional() }),
});

function Harnesses() {
  const { t } = useTranslation("harnesses");
  const { harness: selectedId } = Route.useSearch();
  const { current } = useWorkspaces();
  const manages = useCan("harnesses");
  // Anyone who works here adds their own Private one; Read-only people add none.
  const adds = !!current && current.role !== "reader";
  const settings = useCan("settings");
  // Status is the hub's live view of each runner: refreshed every 5 s.
  const harnesses = useQuery(orpc.harnesses.list.queryOptions({ refetchInterval: 5000 }));
  const runners = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 5000 }));
  const navigate = Route.useNavigate();
  const { manual, open, close } = useResourceEditor<{ harness?: Harness }>(selectedId, () => {
    void navigate({ search: (prev) => ({ ...prev, harness: undefined }), replace: true });
  });
  const linked = harnesses.data?.find((row) => row.id === selectedId);
  const sheet = manual !== undefined ? manual : linked && runners.data ? { harness: linked } : null;
  const [created, setCreated] = useState<Harness | null>(null);

  const loaded = harnesses.data && runners.data;
  const byRunner = new Map(runners.data?.map((r) => [r.id, r]));

  const createdOn = created?.type === "cli" ? byRunner.get(created.runnerId) : undefined;
  const fault = created?.type === "cli" && createdOn ? cliFault(t, created.kind, createdOn) : undefined;

  return (
    <>
      <Tabs tabs={harnessTabs.map((tab) => ({ ...tab, label: t(tab.label) }))} />
      <div className="flex items-start justify-between gap-4">
        <PageHeader title={t("list.title")} subtitle={t("list.subtitle")} />
        {adds && loaded && harnesses.data.length > 0 && (
          <Button onClick={() => open({})}>
            <Plus /> {t("list.new")}
          </Button>
        )}
      </div>
      <p className="mb-4 max-w-2xl text-[13px] text-muted">{t("heldAccess.keyHolds")}</p>

      {created && (
        <NextStep title={t(fault ? "list.saved" : "list.ready", { name: created.name })}>
          {fault && <p className="basis-full text-[14px] text-muted [overflow-wrap:anywhere]">{fault}</p>}
          <Button asChild>
            <Link to="/settings/agents/new" search={{ harness: created.id }}>
              {t("list.createAgent")}
            </Link>
          </Button>
        </NextStep>
      )}

      {(harnesses.error || runners.error) && !loaded && (
        <p role="alert" className="text-[14px] text-danger">
          {harnesses.error ? t("list.harnessesFailed") : t("list.runnersFailed")}
        </p>
      )}
      <OutdatedRunners runners={runners.data ?? []} />
      {loaded && harnesses.data.length === 0 && (
        <Empty title={t("list.emptyTitle")} text={t("list.emptyText")}>
          {adds && (
            <Button onClick={() => open({})}>
              <Plus /> {t("list.new")}
            </Button>
          )}
        </Empty>
      )}
      {loaded && harnesses.data.length > 0 && (
        <List>
          {harnesses.data.map((h) => {
            if (h.type === "cloud") {
              return (
                <li key={h.id}>
                  <button
                    type="button"
                    onClick={() => open({ harness: h })}
                    className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition hover:bg-hover"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[15px] font-medium">
                        {h.name}
                        <HeldBadge item={h} />
                      </span>
                      <span className="block truncate text-[13px] text-muted">
                        {h.owner && <span>{t("list.addedBy", { name: h.owner.name })} · </span>}
                        {t("list.cloud", { provider: t(`provider.${h.kind}`), model: h.model })}
                      </span>
                    </span>
                  </button>
                </li>
              );
            }
            const runner = byRunner.get(h.runnerId);
            return (
              <li key={h.id}>
                <button
                  type="button"
                  onClick={() => open({ harness: h })}
                  className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition hover:bg-hover"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-medium">
                      {h.name}
                      <HeldBadge item={h} />
                    </span>
                    <span className="block truncate text-[13px] text-muted">
                      {h.owner && <span>{t("list.addedBy", { name: h.owner.name })} · </span>}
                      {t("list.cli", {
                        cli: cliVersion(t, h.kind, runner),
                        runner: runner?.name ?? t("list.removedRunner"),
                        permission: t(`permission.${h.permissionMode}`),
                      })}
                    </span>
                  </span>
                  {/* Paused serves nothing, whatever its runner says. */}
                  <StatusDot status={h.paused ? "offline" : (runner?.status ?? "offline")} />
                </button>
                <PlanLimitsLine runner={runner} kind={h.kind} />
              </li>
            );
          })}
        </List>
      )}

      {loaded && harnesses.data.length > 0 && <HarnessLimits manages={manages} />}
      {loaded && harnesses.data.length > 0 && <FilesLimitSetting owns={current?.role === "owner"} />}
      {loaded && harnesses.data.length > 0 && <StrictPermissions manages={settings} />}

      {sheet && (
        <HarnessSheet
          key={sheet.harness?.id ?? "new"}
          harness={sheet.harness}
          runners={runners.data ?? []}
          onClose={close}
          onSaved={(saved, isNew) => {
            close();
            setCreated(isNew ? saved : null);
          }}
        />
      )}
    </>
  );
}
