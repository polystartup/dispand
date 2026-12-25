import { visibleText } from "@dispand/domain/visible-text";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api } from "../../lib/api.ts";
import { type RemovalChoice, RemovalChoices, removalPlan } from "./PluginRemoval.tsx";
import { RunsNatively, useRun } from "./PluginNative.tsx";
import { ReleaseNotes, startingTicks, TableChanges, UpdatePlan } from "./PluginUpdate.tsx";
import { acceptedScan, asScan, asScanned, PluginScan, restartScanPolls, scanAllows, useLiveScan } from "./PluginScan.tsx";
import { scanChanged } from "./PluginInstallSheet.tsx";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { type Found, StemFound } from "./StemFound.tsx";

export type UpdatePreview = Awaited<ReturnType<typeof api.plugins.updatePreview>>;

/**
 * An update that needs its owner's eyes: what it changes, shown before anything is applied.
 * Confirming applies exactly what is shown here; Cancel leaves the plugin as it is. Mount it only while open.
 */
export function PluginUpdateSheet({
  id,
  name,
  description,
  preview: shownFirst,
  found,
  onClose,
  onUpdated,
}: {
  id: string;
  name: string;
  /** The plugin's description, quoted on the scan's card as its own words. */
  description?: string | null;
  /** `at`: the commit it was read at, when it is the latest scanned version a manager picked. */
  preview: UpdatePreview & { at?: string };
  /** What Stem found in this version, for a manager; null otherwise. */
  found?: Found | null;
  onClose: () => void;
  /** With the preview it applied, which a reread may have replaced. */
  onUpdated: (result: Awaited<ReturnType<typeof api.plugins.update>>, applied: UpdatePreview) => void;
}) {
  const { t } = useTranslation(["plugins", "messages"]);
  // Read again by Scan again, or when its scan finished under a press: the same plan with its scan now.
  const [preview, setPreview] = useState(shownFirst);
  const queryClient = useQueryClient();
  const live = useLiveScan(preview.digest, asScan(preview.scan));
  const scan = live.scan;
  const [take, setTake] = useState<string[]>([]);
  const [stem, setStem] = useState<string[]>([]);
  // What the new version drops: what is in use is kept unless the owner says otherwise, as at an uninstall.
  const [removing, setRemoving] = useState<Record<string, RemovalChoice>>({});
  const plan = removalPlan(preview.removals, removing);
  // Each table's changes, ticked as they start.
  const [ticked, setTicked] = useState(() => startingTicks(preview.tables));
  const reread = async (scanAgain: boolean, sha = preview.at) => {
    const next = await api.plugins.updatePreview({ id, scanAgain, ...(sha ? { sha } : {}) });
    if (next.reviewed !== preview.reviewed) {
      // Read again, the plan itself changed: choices made on the old one don't carry over.
      setTake([]);
      setStem([]);
      setRemoving({});
      setTicked(startingTicks(next.tables));
    }
    setPreview(sha ? { ...next, at: sha } : next);
    await restartScanPolls(queryClient);
  };
  const fieldsToStem = stem.filter((k) => !k.startsWith("table:")).length;
  const { busy, error, setError, run } = useRun(t("update.failed"));
  const workspace = useWorkspaces().current;
  const manages = workspace?.role === "owner" || workspace?.role === "manager";
  // Malware, or a member reading the scan: nothing to choose, only the scan and Close.
  const readOnly = !!scan && !!preview.digest && (!manages || (scan.status === "scanned" && scan.verdict === "malicious"));

  // The picked latest scanned version: the sheet names it, and the update is at that commit.
  const atCommit = preview.at ? { sha: preview.at } : {};
  const title = preview.at ? t("update.titleAt", { name: visibleText(name), sha: preview.at.slice(0, 7) }) : t("update.title", { name: visibleText(name) });
  const confirm = (unscanned = false) =>
    run(async () => {
      // A table handed to Stem sends no ticks: Stem picks its changes.
      const tables = Object.fromEntries(Object.entries(ticked).filter(([tableId]) => !stem.includes(`table:${tableId}`)));
      const scanned = unscanned ? { scan: "unscanned" as const } : acceptedScan(scan);
      try {
        onUpdated(await api.plugins.update({ id, ...atCommit, reviewed: preview.reviewed, ...scanned, take, choices: plan.choices, tables, stem }), preview);
        onClose();
      } catch (e) {
        if (!scanChanged(e)) throw e;
        // Its scan finished meanwhile: read again, and say so.
        await reread(false);
        setError(t("scan.finishedMeanwhile"));
      }
    });

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{title}</SheetTitle>
          <SheetDescription>{t("update.description")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-6 pb-6">
          <UpdateScan
            preview={preview}
            live={live}
            description={description}
            manages={manages}
            workspace={workspace?.name ?? ""}
            busy={busy}
            onScanAgain={() => void run(() => reread(true))}
            onUnscanned={() => void confirm(true)}
            onOffered={(sha) => void run(() => reread(false, sha))}
          />
          {readOnly ? (
            <Button type="button" variant="secondary" onClick={onClose}>
              {t("blocked.close")}
            </Button>
          ) : (
            <>
              {found && found.sha === preview.sha && <StemFound found={found} />}
              <ReleaseNotes notes={preview.releaseNotes} />
              <UpdatePlan
                conflicts={preview.conflicts}
                changes={preview.changes}
                names={preview.names}
                take={take}
                busy={busy}
                onTake={(key, taken) => setTake((prev) => (taken ? [...prev.filter((k) => k !== key), key] : prev.filter((k) => k !== key)))}
                additions={preview.additions}
                later={preview.later}
                stem={stem}
                onStem={(key, handed) => setStem((prev) => (handed ? [...prev.filter((k) => k !== key), key] : prev.filter((k) => k !== key)))}
              />
              {fieldsToStem > 0 && (
                <p className="text-[13px] text-muted">{t("update.stem", { count: fieldsToStem, assistant: t("messages:agent.assistant.name") })}</p>
              )}
              {preview.tables.length > 0 && (
                <section aria-labelledby="update-tables" className="space-y-2">
                  <h3 id="update-tables" className="text-[13px] font-medium text-muted">
                    {t("update.tables")}
                  </h3>
                  <TableChanges
                    tables={preview.tables}
                    ticked={ticked}
                    busy={busy}
                    onTick={(tableId, key) =>
                      setTicked((prev) => ({
                        ...prev,
                        [tableId]: (prev[tableId] ?? []).includes(key) ? prev[tableId]!.filter((k) => k !== key) : [...(prev[tableId] ?? []), key],
                      }))
                    }
                    stem={stem}
                    onStem={(tableId, handed) =>
                      setStem((prev) =>
                        handed ? [...prev.filter((k) => k !== `table:${tableId}`), `table:${tableId}`] : prev.filter((k) => k !== `table:${tableId}`),
                      )
                    }
                  />
                </section>
              )}
              {preview.removals.length > 0 && (
                <section aria-labelledby="update-removals" className="space-y-2">
                  <h3 id="update-removals" className="text-[13px] font-medium text-muted">
                    {t("update.removals")}
                  </h3>
                  <RemovalChoices plan={plan} busy={busy} onChange={(key, choice) => setRemoving((prev) => ({ ...prev, [key]: choice }))} />
                </section>
              )}
              {preview.runsNatively.changed && <RunsNatively before={preview.runsNatively.before} after={preview.runsNatively.after} />}
              {error && (
                <p role="alert" className="text-[13px] text-danger">
                  {error}
                </p>
              )}
              <div className="flex gap-2">
                <Button type="button" disabled={busy || !scanAllows(scan)} onClick={() => void confirm()}>
                  {busy ? t("update.updating") : t("update.submit")}
                </Button>
                <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                  {t("update.cancel")}
                </Button>
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The new version's scan, first on the sheet, with the update's choice while it runs. */
function UpdateScan({
  preview,
  live,
  description,
  manages,
  workspace,
  busy,
  onScanAgain,
  onUnscanned,
  onOffered,
}: {
  preview: UpdatePreview & { at?: string };
  live: ReturnType<typeof useLiveScan>;
  description?: string | null;
  manages: boolean;
  workspace: string;
  busy: boolean;
  onScanAgain: () => void;
  onUnscanned: () => void;
  onOffered: (sha: string) => void;
}) {
  const { t } = useTranslation("plugins");
  if (!live.scan || !preview.digest || !preview.by) return null;
  return (
    <>
      {!manages && <p className="text-[13px] text-muted">{t("member.update", { workspace })}</p>}
      {preview.at && live.scan.status !== "scanned" && <p className="text-[13px]">{t("scan.choice.relisted")}</p>}
      <PluginScan
        scan={live.scan}
        by={preview.by}
        digest={preview.digest}
        says={description}
        action="update"
        manages={manages}
        runsCode={preview.runsNatively.after.length > 0 || preview.runsNatively.code}
        unknown={live.unknown}
        busy={busy}
        offered={asScanned(preview.scannedVersion)}
        onScanAgain={onScanAgain}
        onUnscanned={onUnscanned}
        onOffered={() => preview.scannedVersion && onOffered(preview.scannedVersion.sha)}
      />
    </>
  );
}
