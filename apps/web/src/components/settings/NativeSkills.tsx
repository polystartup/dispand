import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import type { Harness, Runner } from "./HarnessSheet.tsx";
import { Check, cliLabels, toggled } from "./parts.tsx";
import { CommunityNote } from "./PluginNative.tsx";
import { refusal } from "../../lib/refusal.ts";

type CliHarness = Extract<Harness, { type: "cli" }>;
type Resource = Parameters<typeof api.runners.workspacePlugin>[0]["resource"];
type Report = Awaited<ReturnType<typeof api.runners.workspacePlugin>>;
/**
 * A runner's plugin inventory, under oRPC's key so the writes' table in `lib/query-client.ts` reads it again. Its own
 * fetch ignores the abort signal: a runner reads its plugins one at a time, so a sheet closed mid-read lets the read
 * finish, and the next sheet reuses it rather than being refused as busy.
 */
const inventoryKey = (runnerId: string) => orpc.runners.plugins.key({ input: { runnerId } });
const inventoryOptions = (runnerId: string, enabled: boolean) => ({
  queryKey: orpc.runners.plugins.queryKey({ input: { runnerId, operation: { action: "list" as const } } }),
  queryFn: () => api.runners.plugins({ runnerId, operation: { action: "list" } }),
  enabled,
  retry: false,
  staleTime: 5000,
  // A read on window focus could overlap an install or removal batch on that runner and fail one plugin as busy.
  refetchOnWindowFocus: false,
});

/** One target per runner/harness kind: named harnesses can share the same native account. */
export function useNativeTargets(harnesses: Harness[], runners: Runner[], action: "add" | "remove" = "add") {
  const { t } = useTranslation("harnesses");
  const cli = harnesses.filter((h): h is CliHarness => h.type === "cli");
  const pairs = cli.filter((h, i) => cli.findIndex((other) => other.runnerId === h.runnerId && other.kind === h.kind) === i);
  const reports = useQueries({ queries: runners.map((r) => inventoryOptions(r.id, r.status === "online" && pairs.some((h) => h.runnerId === r.id))) });
  return pairs.map((harness) => {
    const index = runners.findIndex((r) => r.id === harness.runnerId);
    const runner = runners[index];
    const report = reports[index];
    const target = report?.data?.targets?.find((x) => x.harness === harness.kind);
    const enabled = !!(runner?.status === "online" && !report?.data?.error && target?.available && target[action]);
    const reason =
      runner?.status !== "online"
        ? t("native.offline")
        : report?.isPending
          ? t("native.readingCapabilities")
          : enabled
            ? t("native.whole")
            : t("native.unavailable");
    return {
      harness,
      runner,
      enabled,
      reason,
      loading: runner?.status === "online" && !!report?.isPending,
      error: !!(report?.error || report?.data?.error),
      bindings: report?.data?.packages?.filter((p) => p.harness === harness.kind) ?? [],
    };
  });
}

export function NativeTargetPicker({
  targets,
  selected,
  onChange,
}: {
  targets: ReturnType<typeof useNativeTargets>;
  selected: Set<string>;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation("harnesses");
  return (
    <fieldset className="space-y-2">
      <legend className="text-[13px] font-medium">{t("native.pairs")}</legend>
      {targets.length === 0 && <p className="text-[13px] text-muted">{t("native.noTargets")}</p>}
      {targets.map(({ harness: h, runner, enabled, reason }) => (
        <label key={`${h.runnerId}/${h.kind}`} className="flex items-start gap-2 text-[13px]">
          <input type="checkbox" className="mt-1" checked={selected.has(h.id)} disabled={!enabled} onChange={() => onChange(h.id)} />
          <span>
            {t("native.target", { runner: runner?.name ?? t("native.removedRunner"), cli: cliLabels[h.kind] })}
            <span className="block text-muted">{reason}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** A reviewed mutation is never automatically retried; per-target results remain visible. */
export function NativePluginAction({
  harnessId,
  resource,
  name,
  action,
  sourceKey,
  onDone,
}: {
  harnessId: string;
  resource: Resource;
  name: string;
  action: "add" | "remove";
  /** The native source the list showed: the install carries it, and is refused if it changed since. */
  sourceKey?: string;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation("harnesses");
  // The runner's tool names the change in its own words: those we know are translated, the rest shown as they came.
  const state = (word: string) => (i18n.exists(`harnesses:native.word.${word}`) ? t(`native.word.${word}` as never) : word.replaceAll("_", " "));
  const queryClient = useQueryClient();
  const preview = useQuery({
    queryKey: ["native-plugin-preview", harnessId, resource.kind, resource.id, action, sourceKey],
    queryFn: () => api.runners.workspacePlugin({ harnessIds: [harnessId], resource, action, dryRun: true, sourceKey }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const apply = useMutation({
    mutationFn: (revision: string) => api.runners.workspacePlugin({ harnessIds: [harnessId], resource, action, dryRun: false, revision, sourceKey }),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.runners.plugins.key() });
    },
    retry: false,
  });
  const result = apply.data;
  const error = apply.error ?? preview.error;
  return (
    <div className="space-y-3 rounded-xl border border-line p-4" role="region" aria-label={t(`native.actionLabel_${action}`, { name })}>
      <h3 className="text-[14px] font-medium">{t(`native.title_${action}`, { name })}</h3>
      <p className="text-[13px] text-muted">{resource.kind === "plugin" ? t("native.warning") : t("native.skillsOnly")}</p>
      {action === "remove" && <p className="text-[13px] text-muted">{t("native.removeNote")}</p>}
      {preview.isPending && <p className="text-[13px] text-muted">{t("native.preparing")}</p>}
      {preview.data?.changes && !apply.isSuccess && (
        <ul className="text-[13px]">
          {preview.data.changes.map((c, i) => (
            <li key={i}>{t("native.change", { target: c.harness ?? t("native.plugin"), change: state(c.action) })}</li>
          ))}
        </ul>
      )}
      {(preview.data?.blocked || result?.blocked) && (
        <p role="alert" className="text-[13px] text-danger">
          {t("native.blocked")}
        </p>
      )}
      {(preview.data?.error || result?.error || error) && (
        <p role="alert" className="text-[13px] text-danger">
          {result?.error ?? preview.data?.error ?? refusal(error, t("native.failed"))}
        </p>
      )}
      {result?.results && (
        <ul aria-label={t("native.results")} className="text-[13px]">
          {result.results.map((r, i) => (
            <li key={i}>{t("native.change", { target: r.harness ?? t("native.plugin"), change: state(r.status) })}</li>
          ))}
        </ul>
      )}
      {apply.isSuccess && !result?.error && !result?.blocked && (
        <p role="status" className="text-[13px]">
          {t("native.done")}
        </p>
      )}
      <div className="flex gap-2">
        {!apply.isSuccess && !apply.isError && (
          <Button
            type="button"
            disabled={!preview.data?.revision || preview.data.blocked || !!preview.data.error || apply.isPending}
            onClick={() => apply.mutate(preview.data!.revision!)}
          >
            {apply.isPending ? t("native.applying") : t(`native.apply_${action}`)}
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={apply.isPending} onClick={onDone}>
          {t("native.close")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Installs a workspace plugin natively on harnesses of one runner: previewed, then applied as previewed, with the native
 * source the person reviewed (a plugin updated since isn't installed). A failure is reported, never retried.
 */
export async function addNatively(harnessIds: string[], pluginId: string, sourceKey: string | undefined, failed: string): Promise<Report> {
  const request = { harnessIds, resource: { kind: "plugin" as const, id: pluginId }, action: "add" as const, sourceKey };
  let report: Report = {};
  try {
    report = await api.runners.workspacePlugin({ ...request, dryRun: true });
    if (report.revision && !report.blocked && !report.error)
      report = await api.runners.workspacePlugin({ ...request, dryRun: false, revision: report.revision });
  } catch (e) {
    report = { ...report, error: refusal(e, failed) };
  }
  return report;
}

/** Whether a native report installed it for that CLI. */
export const installedOn = (report: Report, kind: CliHarness["kind"]) =>
  report.results?.some((r) => r.harness === kind && (r.status === "installed" || r.status === "already_installed")) ?? false;

export type Progress = { id: string; name: string; status: "installing" | "installed" | "failed"; error?: string };

/** Native installs under way or done, one row each, with why one failed. */
export function NativeProgress({ rows }: { rows: Progress[] }) {
  const { t } = useTranslation("plugins");
  return (
    <ul aria-label={t("install.nativeList")} className="space-y-2 text-[13px]">
      {rows.map((row) => (
        <li key={row.id} className="rounded-lg border border-line p-3">
          <div className="flex items-center justify-between gap-3">
            <span>{row.name}</span>
            <span role="status" aria-label={t("install.rowStatus", { name: row.name, status: t(`install.status.${row.status}`) })}>
              {t(`install.status.${row.status}`)}
            </span>
          </div>
          {row.error && (
            <p role="alert" className="mt-1 text-danger">
              {row.error}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * The workspace's plugins not yet installed natively on a CLI harness, to install there in one confirm. Each is ticked when
 * it was installed with "Install the complete native plugin"; an unticked one stays installed without its native part. One
 * plugin after the other, as a runner runs one native operation at a time. `onNothing` is called once nothing can be
 * reviewed here: no plugin waits, or the harness can't take native plugins now (offline, not opted in, not its registrant).
 */
export function NativePluginReview({
  harness,
  runner,
  onDone,
  onNothing,
}: {
  harness: CliHarness;
  runner?: Runner;
  onDone: () => void;
  onNothing?: () => void;
}) {
  const { t } = useTranslation(["harnesses", "plugins"]);
  const queryClient = useQueryClient();
  const workspace = useQuery(orpc.runners.workspaceSkills.queryOptions());
  // Read for this review, not from the cache: a plugin installed since is offered.
  const candidates = workspace.isFetchedAfterMount
    ? (workspace.data ?? []).filter((item) => item.resource.kind === "plugin" && !!item.sourceKey && !item.unavailable && !item.community)
    : [];
  // The runner is asked only when a plugin could install natively.
  const [target] = useNativeTargets(candidates.length ? [harness] : [], runner ? [runner] : []);
  const ready = !!target && !target.loading;
  const waiting =
    ready && target.enabled ? candidates.filter((item) => !target.bindings.some((p) => p.name === item.nativeName || p.sourceKey === item.sourceKey)) : [];
  // The list as first shown, kept: a plugin updated while it is open installs the source it was listed with, or is refused as changed.
  const [shown, setShown] = useState<typeof waiting | null>(null);
  if (!shown && waiting.length) setShown(waiting);
  // Left out of the native install on this runner and CLI when it was installed: never ticked by default here.
  const declined = (item: (typeof candidates)[number]) => item.nativeDeclined.some((d) => d.runnerId === harness.runnerId && d.kind === harness.kind);
  const wanted = (item: (typeof candidates)[number]) => item.nativeWanted && !declined(item);
  // Flipped from what the plugin asked: ticked by default when it wants its native install here.
  const [flipped, setFlipped] = useState(() => new Set<string>());
  const [progress, setProgress] = useState<Progress[] | null>(null);
  const ticked = (shown ?? []).filter((item) => wanted(item) !== flipped.has(item.resource.id));
  const nothing = !shown && (workspace.isError || (workspace.isFetchedAfterMount && candidates.length === 0) || (ready && waiting.length === 0));
  const told = useRef(false);
  useEffect(() => {
    if (nothing && onNothing && !told.current) {
      told.current = true;
      onNothing();
    }
  }, [nothing, onNothing]);

  async function confirm() {
    setProgress(ticked.map((item) => ({ id: item.resource.id, name: item.name, status: "installing" })));
    for (const item of ticked) {
      const report = await addNatively([harness.id], item.resource.id, item.sourceKey ?? undefined, t("plugins:install.nativeFailed"));
      const installed = installedOn(report, harness.kind);
      const error = installed ? undefined : (report.error ?? t(report.blocked ? "plugins:install.nativeBlocked" : "plugins:install.nativeIncomplete"));
      setProgress((rows) => rows!.map((row) => (row.id === item.resource.id ? { ...row, status: installed ? "installed" : "failed", error } : row)));
    }
    await queryClient.invalidateQueries({ queryKey: inventoryKey(harness.runnerId) });
  }

  if (progress) {
    return (
      <div className="space-y-3">
        <NativeProgress rows={progress} />
        <Button type="button" disabled={progress.some((row) => row.status === "installing")} onClick={onDone}>
          {t("plugins:install.close")}
        </Button>
      </div>
    );
  }
  if (shown) {
    return (
      <div className="space-y-3">
        <p className="text-[13px] text-muted">{t("native.warning")}</p>
        <ul aria-label={t("native.waiting")} className="space-y-1">
          {shown.map((item) => (
            <li key={item.resource.id}>
              <Check
                checked={ticked.includes(item)}
                onChange={() => setFlipped((prev) => toggled(prev, item.resource.id))}
                label={item.name}
                detail={t(declined(item) ? "native.declined" : item.nativeWanted ? "native.wanted" : "native.notWanted")}
              />
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          <Button type="button" disabled={ticked.length === 0} onClick={() => void confirm()}>
            {t("native.installTicked", { count: ticked.length })}
          </Button>
          <Button type="button" variant="ghost" onClick={onDone}>
            {t("native.skip")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {!nothing ? (
        <p className="text-[13px] text-muted">{t("native.readingInventory")}</p>
      ) : workspace.isError ? (
        <p role="alert" className="text-[13px] text-danger">
          {t("native.readFailed")}
        </p>
      ) : (
        <p className="text-[13px] text-muted">{target && !target.enabled ? target.reason : t("native.nothingWaiting")}</p>
      )}
      <Button type="button" variant="ghost" onClick={onDone}>
        {t("native.close")}
      </Button>
    </div>
  );
}

export function NativeWorkspaceSkills({ harness, runner }: { harness: CliHarness; runner?: Runner }) {
  const { t } = useTranslation("harnesses");
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const workspace = useQuery({ ...orpc.runners.workspaceSkills.queryOptions(), enabled: expanded });
  const inventory = useQuery(inventoryOptions(harness.runnerId, expanded && runner?.status === "online"));
  const [action, setAction] = useState<{ resource: Resource; name: string; action: "add" | "remove"; sourceKey?: string } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const target = inventory.data?.targets?.find((x) => x.harness === harness.kind);
  const available = runner?.status === "online" && !inventory.error && !inventory.data?.error && target?.available;
  return (
    <details className="border-t border-line px-5 py-3" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer text-[13px] font-medium">{t("native.workspaceSkills", { name: harness.name })}</summary>
      <div className="mt-3 space-y-3">
        <p className="text-[13px] text-muted">{t("native.shared", { cli: cliLabels[harness.kind], runner: runner?.name ?? t("native.thisRunner") })}</p>
        <Button
          variant="ghost"
          size="sm"
          disabled={runner?.status !== "online" || inventory.isFetching || !!action || reviewing}
          onClick={() => {
            void queryClient.invalidateQueries({ queryKey: inventoryKey(harness.runnerId) });
          }}
        >
          {t("native.refresh")}
        </Button>
        <Button variant="ghost" size="sm" disabled={!available || !!action || reviewing} onClick={() => setReviewing(true)}>
          {t("native.review")}
        </Button>
        {reviewing && <NativePluginReview harness={harness} runner={runner} onDone={() => setReviewing(false)} />}
        {runner?.status !== "online" && <p className="text-[13px] text-muted">{t("native.runnerOffline")}</p>}
        {(inventory.error || inventory.data?.error || workspace.error) && (
          <p role="alert" className="text-[13px] text-danger">
            {inventory.data?.error ?? t("native.readFailed")}
          </p>
        )}
        {runner?.status === "online" && inventory.isPending && <p className="text-[13px] text-muted">{t("native.readingInventory")}</p>}
        {workspace.data?.length === 0 && <p className="text-[13px] text-muted">{t("native.noSkills")}</p>}
        <ul className="space-y-3">
          {workspace.data?.map((item) => {
            const bindings = inventory.data?.packages?.filter((p) => p.harness === harness.kind) ?? [];
            const binding =
              bindings.find((p) => !!item.sourceKey && p.sourceKey === item.sourceKey && p.installed && p.enabled === true && !p.pending) ??
              bindings.find((p) => p.name === item.nativeName) ??
              bindings.find((p) => !!item.sourceKey && p.sourceKey === item.sourceKey);
            const matching = binding && !!item.sourceKey && binding.sourceKey === item.sourceKey;
            const active = available && matching && binding.installed && binding.enabled === true && !binding.pending;
            const state = t(
              `native.state.${inventory.error || inventory.data?.error ? "unavailable" : !binding ? "none" : binding.pending ? "pending" : !matching ? "differs" : !binding.installed ? "missing" : binding.enabled !== true ? "disabled" : "available"}`,
            );
            return (
              <li key={`${item.resource.kind}/${item.resource.id}`} className="rounded-lg border border-line p-3 text-[13px]">
                <p className="font-medium">{item.resource.kind === "plugin" ? t("native.wholePlugin", { name: item.name }) : item.name}</p>
                <p className="text-muted">{item.skills.join(", ") || t("native.noImported")}</p>
                <p className="text-muted">{active ? state : t("native.fallback", { state })}</p>
                {item.unavailable && <p className="text-muted">{item.unavailable}</p>}
                {item.community && <CommunityNote kind={item.resource.kind} installed={!!binding} />}
                <div className="mt-2 flex gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!available || !target?.add || !!binding || !!item.unavailable || item.community || !!action || reviewing}
                    onClick={() => setAction({ resource: item.resource, name: item.name, action: "add", sourceKey: item.sourceKey })}
                  >
                    {t("native.install")}
                  </Button>
                  {binding && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!available || !target?.remove || !!action || reviewing}
                      onClick={() => setAction({ resource: item.resource, name: item.name, action: "remove" })}
                    >
                      {t("native.uninstall")}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {action && (
          <NativePluginAction
            harnessId={harness.id}
            {...action}
            onDone={() => {
              setAction(null);
              // A plugin or package that changed meanwhile is listed as it is now, to look at again.
              void queryClient.invalidateQueries({ queryKey: orpc.runners.workspaceSkills.key() });
            }}
          />
        )}
      </div>
    </details>
  );
}
