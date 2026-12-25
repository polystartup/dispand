import type { ScanState } from "@dispand/domain";
import { useQueries } from "@tanstack/react-query";
import { Octagon } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PluginInstallSheet } from "../settings/PluginInstallSheet.tsx";
import { liveScanQuery } from "../settings/PluginScan.tsx";
import type { ProposalView } from "./ProposalItems.tsx";

const scannedInstallItems = (proposal: ProposalView) =>
  (proposal.status === "asked" ? proposal.items : []).filter(
    (item) => item.tool === "plugins_install" && !item.used && (item.shown as { digest?: string } | undefined)?.digest,
  );
/** Whether a proposal installs a plugin the install scans: only then does Approve wait for anything. */
export const scannedInstalls = (proposal: ProposalView) => scannedInstallItems(proposal).length > 0;

export type ScanGate = { blocked: boolean; waiting: boolean };
export const NO_GATE: ScanGate = { blocked: false, waiting: false };

/** The scans of a proposal's installs, live, for the Approve row it wraps, with the note that says why it waits. */
export function ProposalScanGate({ proposal, children }: { proposal: ProposalView; children: (gate: ScanGate) => React.ReactNode }) {
  const gate = useProposalScans(proposal);
  return (
    <>
      <ProposalScanNote gate={gate} />
      {children(gate)}
    </>
  );
}

/**
 * What the scans of a proposal's installs not made yet allow: Approve waits while one isn't finished, and gives way to
 * the block when one found malware. `install`: the first install waiting, which a manager may make themselves.
 */
export function useProposalScans(proposal: ProposalView) {
  const installs = scannedInstallItems(proposal);
  const results = useQueries({ queries: installs.map((item) => liveScanQuery((item.shown as { digest: string }).digest)) });
  const scans = results.map((q) => q.data?.scan as ScanState | null | undefined);
  const blocked = scans.some((s) => s?.status === "scanned" && s.verdict === "malicious");
  // Plugin scans turned off since the proposal was made: nothing scans it, and the install goes through without one.
  const waitingAt = scans.findIndex((s, i) => results[i]!.data?.by !== null && s?.status !== "scanned");
  return { blocked, waiting: waitingAt >= 0, install: waitingAt >= 0 ? (installs[waitingAt]!.input as ProposedInstall) : null };
}

export type ProposedInstall = {
  marketplaceId: string;
  entryName: string;
  skills?: string[];
  setup?: { primitives?: string[]; agents?: { name: string; harnessId: string }[]; triggers?: string[] };
};

/**
 * Under a proposal that installs a plugin: while its scan isn't finished, why Approve is off and the way to install it now,
 * through the install sheet, where the unscanned warning is; malware, the block's words in place of Approve.
 */
function ProposalScanNote({ gate }: { gate: ReturnType<typeof useProposalScans> }) {
  const { t } = useTranslation(["questions", "plugins"]);
  const [myself, setMyself] = useState<ProposedInstall | null>(null);
  // The sheet stays open when the scan finishes meanwhile: it shows the new result itself.
  const sheet = myself && (
    <PluginInstallSheet
      marketplaceId={myself.marketplaceId}
      entryName={myself.entryName}
      picked={{ skills: myself.skills ?? [], setup: myself.setup ?? {} }}
      onClose={() => setMyself(null)}
    />
  );
  return (
    <>
      {gate.blocked ? (
        <p className="flex items-center gap-1.5 text-[13px] font-medium text-danger">
          <Octagon aria-hidden className="size-3.5 shrink-0" />
          {t("plugins:blocked.title")}. {t("plugins:blocked.nobody")}
        </p>
      ) : (
        gate.waiting && gate.install && <WaitNote onMyself={() => setMyself(gate.install)} />
      )}
      {sheet}
    </>
  );
}

function WaitNote({ onMyself }: { onMyself: () => void }) {
  const { t } = useTranslation(["questions", "plugins"]);
  return (
    <div className="space-y-2 text-[13px]">
      <p>{t("plugins:scan.choice.waitNative")}</p>
      <p className="text-muted">{t("proposal.yourself")}</p>
      <Button type="button" variant="outline" size="sm" onClick={onMyself}>
        {t("proposal.installMyself")}
      </Button>
    </div>
  );
}
