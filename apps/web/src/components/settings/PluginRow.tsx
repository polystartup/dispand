import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { NativeApproveSheet, type NativePreview } from "./PluginNative.tsx";
import { Trans, useTranslation } from "react-i18next";
import type { Text } from "@dispand/domain";
import { useFormat } from "../../lib/format.ts";
import { useText } from "../../lib/message.ts";
import { Button } from "@/components/ui/button";
import { refusal } from "../../lib/refusal.ts";
import { PluginRemoveSheet } from "./PluginRemoveSheet.tsx";
import { focusOnMount } from "./parts.tsx";
import { refreshPluginWork } from "./plugin-work.ts";
import { PluginSetupSheet } from "./PluginSetupSheet.tsx";
import { api, orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { needsReview, says } from "./PluginUpdate.tsx";
import { PluginUpdateSheet, type UpdatePreview } from "./PluginUpdateSheet.tsx";
import { AutoUpdate, installedMalware, Newer, RowScan } from "./PluginRowScan.tsx";
import { acceptedScan, asScan } from "./PluginScan.tsx";
import { FoundLine, History, type Found } from "./StemFound.tsx";

/**
 * Reads what updating would change: applied at once, for a manager, when nothing needs a look and its scan (if any) is finished with no
 * warning and Stem found nothing to say about that version, else handed to the update sheet. At `sha`, the latest scanned version offered in place of one found malicious:
 * always the sheet.
 */
async function lookThenUpdate(
  id: string,
  review: (preview: UpdatePreview & { at?: string }) => void,
  apply: (input: { id: string; reviewed: string; scan?: { scanId: string } }) => Promise<void>,
  manages: boolean,
  found: Found | null,
  sha?: string,
) {
  const preview = await api.plugins.updatePreview({ id, ...(sha ? { sha } : {}) });
  const scan = asScan(preview.scan);
  const quiet = !scan || (scan.status === "scanned" && (scan.verdict === "clean" || scan.verdict === "notes"));
  // What Stem found shows on the sheet only (`StemFound`): never applied past it.
  const stemSays = found?.sha === preview.sha && (found.status === "drafted" || found.status === "failed");
  if (sha) review({ ...preview, at: sha });
  else if (needsReview(preview) || !quiet || !manages || stemSays) review(preview);
  else await apply({ id, reviewed: preview.reviewed, ...acceptedScan(scan) });
}

type Plugin = Awaited<ReturnType<typeof api.plugins.list>>[number];

function PluginHeading({ plugin: p }: { plugin: Plugin }) {
  const { t } = useTranslation("plugins");
  return (
    <div className="min-w-0 flex-1 basis-60">
      <p className="truncate text-[15px] font-medium">{p.name}</p>
      <p className="text-[13px] text-muted">
        {p.sha === null ? (
          t("row.generated")
        ) : (
          <Trans t={t} i18nKey="row.from" values={{ marketplace: p.marketplace, sha: p.sha.slice(0, 7) }} components={[<span className="font-mono" />]} />
        )}
      </p>
    </div>
  );
}

/** Installed components are removed only through the explicit checklist; generated items stay. */
export function PluginRow({ plugin: p, selected }: { plugin: Plugin; selected?: boolean }) {
  const { t } = useTranslation("plugins");
  const { list } = useFormat();
  const text = useText();
  const queryClient = useQueryClient();
  const refresh = () => refreshPluginWork(queryClient);
  const update = useMutation(orpc.plugins.update.mutationOptions());
  // Approving a newer revision for native execution: what it runs is shown first.
  const [approving, setApproving] = useState<NativePreview | null>(null);
  const role = useWorkspaces().current?.role;
  const manages = role === "owner" || role === "manager";
  // An update that needs the owner's eyes: what it would change, shown before it is applied.
  const [reviewing, setReviewing] = useState<(UpdatePreview & { at?: string }) | null>(null);
  const [looking, setLooking] = useState(false);
  const updated = (result: { sha: string; failed?: { name: string; reason: Text }[] }) => {
    void refresh();
    // What an element's own checks refused is said, not hidden.
    const sha = result.sha.slice(0, 7);
    const item = (f: { name: string; reason: Text }) => t("row.failedItem", { name: f.name, reason: text(f.reason) });
    const done = result.failed?.length
      ? t("row.updatedExcept", { sha, failed: list(result.failed.map(item)) })
      : result.sha === p.sha
        ? t("row.upToDate")
        : t("row.updated", { sha });
    setNote([done]);
  };
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string[] | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  // What of the plugin's tables an update didn't apply (declined, or undone since): each with "Apply".
  const differences = useQuery(orpc.plugins.tableChanges.queryOptions({ input: { id: p.id }, enabled: p.tables.length > 0 }));
  const [applying, setApplying] = useState<string | null>(null);
  const busy = update.isPending || looking || applying !== null;
  const available = [
    ...p.available.skills.map((s) => t("row.availableSkill", { name: s.name })),
    ...p.available.mcpServers.map((s) => t("row.availableServer", { name: s.name })),
    ...p.available.agents.map((a) => t("row.availableAgent", { name: a.name })),
  ];

  const look = (sha?: string) =>
    void run(async () => {
      setLooking(true);
      try {
        await lookThenUpdate(p.id, setReviewing, async (input) => updated(await update.mutateAsync(input)), manages, p.found, sha);
      } finally {
        setLooking(false);
      }
    }, t("row.updateFailed"));

  async function run(action: () => Promise<unknown>, fallback: string) {
    setError(null);
    setNote(null);
    try {
      await action();
    } catch (e) {
      setError(refusal(e, fallback));
    }
  }

  return (
    <li
      ref={selected ? focusOnMount : undefined}
      tabIndex={selected ? -1 : undefined}
      className="space-y-2 px-5 py-4 focus:outline-2 focus:-outline-offset-2 focus:outline-accent"
      aria-label={p.name}
    >
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <PluginHeading plugin={p} />
        <div className="flex shrink-0 items-center gap-1">
          {(p.definitions.primitives.length > 0 ||
            p.definitions.agents.length > 0 ||
            p.available.mcpServers.some((s) => (s.type === "http" && s.settings.length === 0) || (s.type === "stdio" && s.entry))) && (
            <Button size="sm" variant="ghost" aria-label={t("row.setUpLabel", { name: p.name })} disabled={busy} onClick={() => setSettingUp(true)}>
              {t("row.setUp")}
            </Button>
          )}
          {p.sha !== null && (
            <Button size="sm" variant="ghost" aria-label={t("row.updateLabel", { name: p.name })} disabled={busy} onClick={() => look()}>
              {update.isPending || looking ? t("row.updating") : t("row.update")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="text-danger"
            aria-label={t("row.removeLabel", { name: p.name })}
            disabled={busy}
            onClick={() => setRemoving(true)}
          >
            {t("row.remove")}
          </Button>
        </div>
      </div>
      <RowScan plugin={p} manages={manages} onRemove={() => setRemoving(true)} onUpdateTo={look} />
      {p.sha !== null && <AutoUpdate plugin={p} manages={manages} onChanged={refresh} />}
      <Newer plugin={p} />
      <FoundLine found={p.found} />
      <History lines={p.history} />
      {p.sha !== null && (
        <p className="text-[13px]">
          <span className="text-muted">{t("row.skills")}</span>
          <span className="font-mono">{p.skills.map((s) => s.name).join(", ") || t("row.none")}</span>
        </p>
      )}
      {(
        [
          [t("row.tables"), p.tables],
          [t("row.fields"), p.fields],
        ] as const
      ).map(([label, named]) =>
        named.length > 0 ? (
          <p key={label} className="text-[13px]">
            <span className="text-muted">{label}</span>
            {named.map((n) => n.name).join(", ")}
          </p>
        ) : null,
      )}
      {p.tools.length > 0 && (
        <p className="text-[13px]">
          <span className="text-muted">{t("row.tools")}</span>
          {p.tools.map((tool) => tool.name).join(", ")}
        </p>
      )}
      {p.agents.length > 0 && (
        <p className="text-[13px]">
          <span className="text-muted">{t("row.agents")}</span>
          {p.agents.map((a) => a.name).join(", ")}
        </p>
      )}
      {p.triggers.length > 0 && (
        <p className="text-[13px]">
          <span className="text-muted">{t("row.triggers")}</span>
          {p.triggers.map((trigger) => trigger.name).join(", ")}
        </p>
      )}
      {(
        [
          [t("row.tableDefs"), p.definitions.primitives],
          [t("row.agentDefs"), p.definitions.agents],
          [t("row.triggerDefs"), p.definitions.triggers],
        ] as const
      ).map(([label, defs]) =>
        defs.length > 0 ? (
          <p key={label} className="text-[13px]">
            <span className="text-muted">{label}</span>
            {defs.map((d) => (d.setUp ? t("row.isSetUp", { name: d.name }) : d.name)).join(", ")}
          </p>
        ) : null,
      )}
      {available.length > 0 && (
        <p className="text-[13px]">
          <span className="text-muted">{t("row.available")}</span>
          {available.join(", ")}
        </p>
      )}
      {p.notImported.length > 0 && (
        <p className="text-[13px] text-faint">
          {t("row.neverImported", { count: p.notImported.length, components: list([...new Set(p.notImported.map((n) => n.component))]) })}
        </p>
      )}
      {differences.data?.map((table) => (
        <div key={table.tableId} className="space-y-1 text-[13px]">
          <p className="text-muted">{t("row.notApplied", { table: table.name })}</p>
          <ul className="space-y-1">
            {table.changes.map((c) => {
              const change = says(t, c);
              const blocked = c.stale ? text(c.stale) : c.waiting ? t("update.waits", { table: c.waiting }) : undefined;
              return (
                <li key={c.key} className="flex flex-wrap items-start gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-1">
                    {change}
                    {c.loses ? <span className="block text-danger">{t("row.applyLoses", { count: c.loses })}</span> : null}
                    {c.stops?.length ? (
                      <span className="block text-danger">
                        {t(c.kind === "retype" ? "row.applyMayStop" : "row.applyStops", { count: c.stops.length, workflows: list(c.stops) })}
                      </span>
                    ) : null}
                    {blocked && <span className="block text-muted">{blocked}</span>}
                  </span>
                  {!blocked && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("row.applyLabel", { table: table.name, change })}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          setApplying(c.key);
                          try {
                            const result = await api.plugins.applyTableChange({ id: p.id, tableId: table.tableId, key: c.key, reviewed: c.reviewed });
                            const item = (f: { name: string; reason: Text }) => t("row.failedItem", { name: f.name, reason: text(f.reason) });
                            setNote([
                              result.failed?.length
                                ? t("row.appliedExcept", { failed: list(result.failed.map(item)) })
                                : t("row.applied", { table: table.name }),
                            ]);
                          } finally {
                            // Refused as changed since, too: the row shows the changes as they are now.
                            void refresh();
                            setApplying(null);
                          }
                        }, t("row.applyFailed"))
                      }
                    >
                      {applying === c.key ? t("row.applying") : t("row.apply")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {p.nativeBehind && (
        // Its code moved past the revision a container runner mounts natively: a manager approves the new one. Set to update by
        // itself without a scanner, it says such moves never carry that code; malware in the installed version leaves nothing to approve.
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <p className="text-muted">{t(p.autoUpdate.by && !p.autoUpdate.scanned ? "row.nativeAfterAuto" : "row.nativeBehind")}</p>
          {manages && !installedMalware(p) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setLooking(true);
                  try {
                    setApproving(await api.plugins.nativePreview({ id: p.id }));
                  } finally {
                    setLooking(false);
                  }
                }, t("row.approveNativeFailed"))
              }
            >
              {looking ? t("row.approvingNative") : t("row.approveNative")}
            </Button>
          )}
        </div>
      )}
      {note && (
        <div role="status" className="space-y-1 text-[13px] text-muted">
          {note.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {removing && <PluginRemoveSheet id={p.id} name={p.name} onClose={() => setRemoving(false)} />}
      {settingUp && <PluginSetupSheet plugin={p} onClose={() => setSettingUp(false)} />}
      {approving && <NativeApproveSheet plugin={p} preview={approving} onClose={() => setApproving(null)} onApproved={() => void refresh()} />}
      {reviewing && (
        <PluginUpdateSheet
          id={p.id}
          name={p.name}
          description={p.description}
          preview={reviewing}
          found={p.found}
          onClose={() => setReviewing(null)}
          onUpdated={(result, applied) => {
            updated(result);
            // What the version adds is made from Set up, which shows what each would be allowed to do: opened once the row holds the new definitions.
            if (applied.additions.length) void refresh().then(() => setSettingUp(true));
          }}
        />
      )}
    </li>
  );
}
