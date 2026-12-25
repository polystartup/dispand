import type { ScanState } from "@dispand/domain";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, Octagon } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useId, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Report, useScanSummary } from "./PluginScan.tsx";

type Plugin = Awaited<ReturnType<typeof api.plugins.list>>[number];
type Scanned = Extract<ScanState, { status: "scanned" }>;
type ScanBy = { name: string; contact: string };

/** Whether the installed version's scan found malware: the row's block, and no native approval. */
export const installedMalware = (p: Plugin) => "scan" in p && p.scan?.status === "scanned" && p.scan.verdict === "malicious";

function ReportDisclosure({ scan, by }: { scan: Scanned; by: ScanBy }) {
  const { t } = useTranslation("plugins");
  return (
    <Collapsible.Root>
      <Collapsible.Trigger className="group inline-flex items-center gap-1 text-[13px] text-accent">
        {t("row.report")}
        <ChevronDown size={14} aria-hidden className="transition-transform group-data-[state=open]:rotate-180" />
      </Collapsible.Trigger>
      <Collapsible.Content className="pt-2">
        <Report scan={scan} by={by} />
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

/** Malware in the installed version: before every other line, what still works, and what a manager can do. */
function MalwareBlock({
  scan,
  by,
  withheld,
  newer,
  manages,
  onRemove,
  onUpdateTo,
}: {
  scan: Scanned;
  by?: ScanBy;
  withheld?: boolean;
  /** A newer version with a finished scan and no malware, offered in its place. */
  newer: string | null;
  manages: boolean;
  onRemove: () => void;
  onUpdateTo: (sha: string) => void;
}) {
  const { t } = useTranslation("plugins");
  const { list } = useFormat();
  const id = useId();
  // Mid-sentence: "found malware: reads passwords, keys or tokens".
  const lower = (s: string) => s.charAt(0).toLocaleLowerCase() + s.slice(1);
  const kinds = list([...new Set(scan.report.findings.filter((f) => f.severity === "malicious").map((f) => lower(t(`scan.kind.${f.kind}`))))]);
  return (
    <section aria-labelledby={id} className="space-y-2 text-[13px]">
      <h3 id={id} className="flex items-center gap-1.5 font-medium text-danger">
        <Octagon size={14} aria-hidden className="shrink-0" />
        {t("row.malware.title")}
      </h3>
      <p>{t(withheld ? "row.malware.textNative" : "row.malware.text", { kinds })}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {manages ? (
          <>
            <Button size="sm" variant="outline" className="text-danger" onClick={onRemove}>
              {t("row.remove")}
            </Button>
            {newer && (
              <Button size="sm" variant="outline" onClick={() => onUpdateTo(newer)}>
                <Trans t={t} i18nKey="row.malware.update" values={{ sha: newer.slice(0, 7) }} components={[<span className="font-mono" />]} />
              </Button>
            )}
          </>
        ) : (
          <p className="text-muted">{t("row.malware.told")}</p>
        )}
        {by && <ReportDisclosure scan={scan} by={by} />}
      </div>
    </section>
  );
}

/** Its native code is held back from new sessions though the installed version itself isn't the malware: what works, what to do. */
function Withheld({ plugin: p, manages }: { plugin: Plugin; manages: boolean }) {
  const { t } = useTranslation("plugins");
  return (
    <div className="space-y-1 text-[13px]">
      <p className="flex items-center gap-1.5 font-medium text-danger">
        <Octagon size={14} aria-hidden className="shrink-0" />
        {t("native.withheld")}
      </p>
      <p>{t("row.withheld.works")}</p>
      <p className="text-muted">{manages ? t(p.nativeBehind ? "row.withheld.approve" : "row.withheld.act") : t("row.malware.told")}</p>
    </div>
  );
}

/**
 * The installed version's scan on its row, only where the install scans plugins: the malware block, else the scan line
 * with its report, or why there is none; the native code withheld from new sessions; a version that can't be scanned again.
 */
export function RowScan({
  plugin: p,
  manages,
  onRemove,
  onUpdateTo,
}: {
  plugin: Plugin;
  manages: boolean;
  onRemove: () => void;
  onUpdateTo: (sha: string) => void;
}) {
  const { t } = useTranslation("plugins");
  const format = useFormat();
  const summary = useScanSummary();
  if (!("scan" in p) || p.scan === undefined) return null;
  const scan = p.scan;
  if (scan?.status === "scanned" && scan.verdict === "malicious")
    return (
      <MalwareBlock
        scan={scan}
        by={p.scannedBy}
        withheld={p.nativeWithheld}
        newer={p.availableSha !== p.sha ? p.availableSha : null}
        manages={manages}
        onRemove={onRemove}
        onUpdateTo={onUpdateTo}
      />
    );
  return (
    <>
      {scan?.status === "scanned" ? (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[13px]">
          <p className="text-muted">
            {t("row.scanned", { date: format.date(scan.scannedAt, { day: "numeric", month: "short" }), summary: summary(scan.report.findings) })}
          </p>
          {p.scannedBy && <ReportDisclosure scan={scan} by={p.scannedBy} />}
        </div>
      ) : (
        <p className="text-[13px] text-muted">
          {t(
            !scan ? "row.beforeScans" : scan.status === "failed" ? "row.unscannedFailed" : scan.status === "limited" ? "row.unscannedLimited" : "row.unscanned",
          )}
        </p>
      )}
      {scan?.rescan === "moved" && <p className="text-[13px] text-faint">{t("row.rescanMoved")}</p>}
      {p.nativeWithheld && <Withheld plugin={p} manages={manages} />}
    </>
  );
}

/** Why the switch can't be turned on, in place of its sentence. */
const UNAVAILABLE = { site: "auto.site", needsScan: "auto.needsScan", stopped: "auto.stopped" } as const;

/**
 * Update by itself: a manager's switch, described by what turning it on accepts (without a scanner, plainly that nobody
 * checks those versions); a member reads only that it is on.
 */
export function AutoUpdate({ plugin: p, manages, onChanged }: { plugin: Plugin; manages: boolean; onChanged: () => Promise<unknown> }) {
  const { t } = useTranslation("plugins");
  const id = useId();
  const set = useMutation(orpc.plugins.setAutoUpdate.mutationOptions());
  const [failed, setFailed] = useState(false);
  const auto = p.autoUpdate;
  const unavailable = auto.unavailable ? UNAVAILABLE[auto.unavailable as keyof typeof UNAVAILABLE] : null;
  if (!manages) return auto.by && !unavailable ? <p className="text-[13px] text-muted">{t("auto.on")}</p> : null;
  // The saved setting, even while it can't move (no finished scan, malware): a manager may always turn it off.
  const on = !!auto.by;
  return (
    <div className="space-y-1 text-[13px]">
      <label className="flex items-center gap-2 font-medium">
        <Switch
          aria-describedby={id}
          checked={on}
          disabled={(!!unavailable && !on) || set.isPending}
          className="size-4 accent-[var(--color-accent)]"
          onChange={(e) => {
            setFailed(false);
            set.mutate({ id: p.id, on: e.target.checked }, { onSuccess: () => void onChanged(), onError: () => setFailed(true) });
          }}
        />
        {t("auto.label")}
      </label>
      <p id={id} className="text-muted">
        {unavailable ? t(unavailable) : t(auto.scanned ? "auto.text" : "auto.textNoScan")}
      </p>
      {on && auto.by?.name && <p className="text-muted">{t("auto.by", { name: auto.by.name })}</p>}
      {failed && (
        <p role="alert" className="text-danger">
          {t("auto.failed")}
        </p>
      )}
    </div>
  );
}

/** The newer version on offer, when there is one. */
export function Newer({ plugin: p }: { plugin: Plugin }) {
  const { t } = useTranslation("plugins");
  if (!p.availableSha || p.availableSha === p.sha) return null;
  return (
    <p className="text-[13px] text-muted">
      <Trans t={t} i18nKey="row.newer" values={{ sha: p.availableSha.slice(0, 7) }} components={[<span className="font-mono" />]} />
    </p>
  );
}
