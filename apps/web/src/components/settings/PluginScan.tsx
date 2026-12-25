import type { NotChecked, ScanArea, ScanFinding, ScanKind, ScanReport, ScanState } from "@dispand/domain";
import { visibleText } from "@dispand/domain/visible-text";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { ChevronDown, Circle, Dot, Loader2, Octagon, TriangleAlert } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

/** Who scans, as the install names them, and where a scan thought wrong is reported. */
export type ScanBy = { name: string; contact: string };

/** What a sheet does once the scan allows it: its words in the choice and the warning. */
export type ScanAction = "install" | "update" | "native";

/** Every kind the scan looks for, by area, in the order the card lists them; `changed` only against an installed version. */
const AREAS: [ScanArea, ScanKind[]][] = [
  ["runs", ["fetched", "obfuscated", "destructive", "persists"]],
  ["reads", ["credentials", "otherTools", "conversation"]],
  ["sends", ["unexplained", "tracker"]],
  ["tells", ["hide", "skipApproval", "leak", "offDescription", "aimedAtScan", "invisible"]],
  ["packages", ["vulnerable", "maliciousPackage", "unpinned"]],
  ["changed", ["newHost", "newRun", "newRead"]],
];
const WORST = { malicious: 0, warning: 1, note: 2 } as const;
// Possible malware no second check confirmed: a warning, whatever it came with, and the first one.
const UNCONFIRMED: ScanKind = "unconfirmedMalware";
const rank = (f: ScanFinding) => (f.kind === UNCONFIRMED ? 0.5 : WORST[f.severity]);
const SHOWN_NOTES = 3;
const POLL_MS = 5000;
const SLOW_MS = 10 * 60 * 1000;

/** A preview's scan as a person reads it (a Job's view, without quoted lines, never reaches a page). */
export const asScan = (scan: unknown) => scan as ScanState | undefined;

/** A preview's offered version, as a person reads it. */
export const asScanned = (version: { sha: string; scan: unknown } | undefined) => version && { sha: version.sha, scan: version.scan as ScanState };

/** Whether a write may go on with this scan as shown: none asked (no scans here), or a finished one that isn't malware. */
export const scanAllows = (scan: ScanState | undefined) => !scan || (scan.status === "scanned" && scan.verdict !== "malicious");

/** What a write says it accepted: the scan shown, when there is a finished one. */
export const acceptedScan = (scan: ScanState | undefined) => (scan?.status === "scanned" ? { scan: { scanId: scan.scanId } } : {});

/** A digest's scan, read again while it is pending: a proposal's card and its Approve follow it (Scan again restarts it). */
export const liveScanQuery = (digest: string) => ({
  ...orpc.plugins.scanOf.queryOptions({ input: { digest } }),
  refetchInterval: (query: { state: { data?: { scan: unknown; by: unknown } } }) => {
    const scan = query.state.data?.scan as ScanState | null | undefined;
    if (query.state.data?.by === null) return false;
    return !scan || scan.status === "pending" ? POLL_MS : false;
  },
});

/** A proposed install's scan, live, with its quotes (people read them; the Job's copy has none), and who scans. */
export function useProposedScan(digest: string | undefined) {
  const live = useQuery({ ...liveScanQuery(digest ?? ""), enabled: !!digest });
  return { scan: live.data?.scan as ScanState | null | undefined, by: live.data?.by ?? null };
}

/** After Scan again: what the polls kept of the last scan, a failure say, gives way to the new one. */
export const restartScanPolls = (queryClient: QueryClient) => queryClient.resetQueries({ queryKey: orpc.plugins.scanOf.key() });

/**
 * The scan of a digest as it is now: the preview's, then read again every 5 seconds while it is pending, until it is
 * finished, failed or past a limit. `unknown`: the last read failed (the state shown is the last known).
 */
export function useLiveScan(digest: string | undefined, initial: ScanState | undefined) {
  const pending = initial?.status === "pending";
  const live = useQuery({
    ...orpc.plugins.scanOf.queryOptions({ input: { digest: digest ?? "" } }),
    enabled: !!digest && pending,
    refetchInterval: (query) => (!query.state.data?.scan || query.state.data.scan.status === "pending" ? POLL_MS : false),
    retry: false,
  });
  const read = live.data?.scan as ScanState | null | undefined;
  return { scan: pending && read ? read : initial, unknown: pending && live.isError };
}

/** "1 warning · 2 notes", or "nothing found in what we looked for". */
export function useScanSummary() {
  const { t } = useTranslation("plugins");
  return (findings: ScanFinding[]) => {
    // Possible malware no second check confirmed counts as a warning, as the report shows it.
    const warnings = findings.filter((f) => f.severity !== "note" || f.kind === UNCONFIRMED).length;
    const notes = findings.length - warnings;
    const parts = [...(warnings ? [t("scan.summary.warnings", { count: warnings })] : []), ...(notes ? [t("scan.summary.notes", { count: notes })] : [])];
    return parts.length ? parts.join(" · ") : t("scan.summary.nothing");
  };
}

/**
 * The scan block of a plugin's sheet: the report of a finished scan, the block of one found malicious, or, while there
 * is none, what is happening and the ways on (Scan again, and for a manager's own install or update, the unscanned
 * choice). It says nothing of its own about safety: what wasn't found is never shown as a pass.
 */
export function PluginScan({
  scan,
  by,
  digest,
  says,
  action,
  manages,
  runsCode,
  unknown = false,
  busy = false,
  ready = true,
  offered,
  onScanAgain,
  onUnscanned,
  onOffered,
}: Readonly<{
  scan: ScanState;
  by: ScanBy;
  digest: string;
  /** The plugin's own description, quoted as its words. */
  says?: string | null;
  action: ScanAction;
  manages: boolean;
  /** Whether it brings code that runs (hooks, servers, native files), for the unscanned warning's words. */
  runsCode: boolean;
  unknown?: boolean;
  busy?: boolean;
  /** Whether the form around it could be sent as it stands: going on without a scan sends it too. */
  ready?: boolean;
  /** An earlier version with a finished scan, which a preview offers while this one's isn't finished. */
  offered?: { sha: string; scan: ScanState };
  onScanAgain?: () => void;
  onUnscanned?: () => void;
  /** Reads the offered version, as a new preview. */
  onOffered?: () => void;
}>) {
  const { t } = useTranslation("plugins");
  const summary = useScanSummary();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Focus was in the choice or the warning, which go when the scan finishes: it moves to the report's heading.
  const choiceHadFocus = useRef(false);
  const [announced, setAnnounced] = useState<string | null>(null);
  const was = useRef(scan.status);
  useEffect(() => {
    if (was.current === "pending" && scan.status !== "pending") {
      setAnnounced(
        scan.status === "scanned"
          ? scan.verdict === "malicious"
            ? t("scan.done.blocked")
            : t("scan.done.summary", { summary: summary(scan.report.findings) })
          : t("scan.done.failed"),
      );
      if (scan.status === "scanned" && choiceHadFocus.current) headingRef.current?.focus();
    }
    was.current = scan.status;
  }, [scan, summary, t]);
  return (
    <div className="space-y-3">
      <p role="status" className="sr-only">
        {announced}
      </p>
      {scan.status === "scanned" ? (
        scan.verdict === "malicious" ? (
          <Blocked scan={scan} by={by} digest={digest} says={says} headingRef={headingRef} />
        ) : (
          <Report scan={scan} by={by} says={says} headingRef={headingRef} />
        )
      ) : (
        <div
          onFocusCapture={() => (choiceHadFocus.current = true)}
          onBlurCapture={(e) => (choiceHadFocus.current = e.relatedTarget === null || e.currentTarget.contains(e.relatedTarget))}
        >
          <Waiting
            key={digest}
            status={scan.status}
            action={action}
            manages={manages}
            runsCode={runsCode}
            by={by}
            busy={busy}
            ready={ready}
            offered={offered?.scan.status === "scanned" && onOffered ? { sha: offered.sha, scan: offered.scan } : undefined}
            onScanAgain={onScanAgain}
            onUnscanned={onUnscanned}
            onOffered={onOffered}
          />
        </div>
      )}
      {unknown && <p className="text-[13px] text-muted">{t("scan.unknown")}</p>}
    </div>
  );
}

type Scanned = Extract<ScanState, { status: "scanned" }>;

function ScanLine({ scan, by }: { scan: Scanned; by: ScanBy }) {
  const { t } = useTranslation("plugins");
  const format = useFormat();
  return (
    <p className="text-[12px] text-faint">
      {t("scan.by", { name: by.name, date: format.date(scan.scannedAt, { day: "numeric", month: "short" }), version: scan.scanner })}
    </p>
  );
}

function Severity({ severity }: { severity: ScanFinding["severity"] }) {
  const { t } = useTranslation("plugins");
  const [Icon, tone] = severity === "malicious" ? [Octagon, "text-danger"] : severity === "warning" ? [TriangleAlert, "text-warning"] : [Dot, "text-muted"];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 font-medium ${tone}`}>
      <Icon size={14} aria-hidden />
      {t(`scan.severity.${severity}`)}
    </span>
  );
}

function Finding({ finding }: { finding: ScanFinding }) {
  const { t } = useTranslation("plugins");
  return (
    <li className="space-y-1 text-[13px]">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <Severity severity={finding.severity} />
        <span className={finding.kind === UNCONFIRMED ? "font-medium" : undefined}>{t(`scan.kind.${finding.kind}`)}</span>
      </p>
      {finding.kind === UNCONFIRMED && <p>{t("scan.unconfirmedMalware")}</p>}
      <p className="text-muted">{t("scan.line", { file: visibleText(finding.file), line: finding.line })}</p>
      <code className="block rounded-lg bg-hover px-2 py-1 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">
        {visibleText(finding.quote)}
      </code>
    </li>
  );
}

function Disclosure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Collapsible.Root>
      <Collapsible.Trigger asChild>
        <Button type="button" variant="ghost" className="group h-auto min-h-11 w-full justify-between px-1 text-left text-[13px] whitespace-normal sm:min-h-0">
          <span className="min-w-0">{label}</span>
          <ChevronDown aria-hidden className="shrink-0 group-data-[state=open]:rotate-180" />
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content>{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

/** What the plugin says it does and what our code read of it. */
function Facts({ report, says }: { report: ScanReport; says?: string | null }) {
  const { t } = useTranslation("plugins");
  const { list } = useFormat();
  const { facts } = report;
  const runs = [...(facts.hooks ? [t("scan.hooks", { count: facts.hooks })] : []), ...(facts.servers ? [t("scan.servers", { count: facts.servers })] : [])];
  const lines = [
    ...(runs.length ? [t("scan.facts.runs", { list: list(runs) })] : []),
    ...(facts.contacts.length ? [t("scan.facts.contacts", { list: list(facts.contacts.map(visibleText)) })] : []),
    ...(facts.reads.length ? [t("scan.facts.reads", { list: list(facts.reads.map(visibleText)) })] : []),
    ...(facts.installs.length ? [t("scan.facts.installs", { list: list(facts.installs.map(visibleText)) })] : []),
    ...(facts.scripts.length ? [t("scan.facts.scripts", { list: list(facts.scripts.map(visibleText)) })] : []),
  ];
  return (
    <div className="space-y-1 rounded-xl bg-soft p-3 text-[13px]">
      <p className="font-medium">{t("scan.says")}</p>
      <p className="[overflow-wrap:anywhere]">{says ? `“${visibleText(says)}”` : <span className="text-muted">{t("scan.saysNone")}</span>}</p>
      {(lines.length ? lines : [t("scan.facts.nothing")]).map((line) => (
        <p key={line} className="text-muted [overflow-wrap:anywhere]">
          {line}
        </p>
      ))}
    </div>
  );
}

const unchecked = (n: NotChecked) => n.reason !== "remote";

function NotCheckedList({ items }: { items: NotChecked[] }) {
  const { t } = useTranslation("plugins");
  const binary = items.filter((n) => n.reason === "binary").length;
  if (!items.length) return null;
  return (
    <>
      <h4 className="text-[13px] font-medium">{t("scan.notChecked")}</h4>
      <ul className="space-y-0.5 text-[13px] text-muted [overflow-wrap:anywhere]">
        {binary > 0 && <li>{t("scan.binary", { count: binary })}</li>}
        {items.map((n) =>
          n.reason === "remote" ? (
            <li key={`host:${n.host}`}>{t("scan.remote", { host: visibleText(n.host) })}</li>
          ) : n.reason === "binary" ? null : (
            <li key={`path:${n.path}`}>{t(n.reason === "tooLarge" ? "scan.tooLarge" : "scan.notRead", { path: visibleText(n.path) })}</li>
          ),
        )}
      </ul>
    </>
  );
}

/** A finished scan's report: partly scanned, what it says it does, what was found, what wasn't, what couldn't be checked, the limit. */
export function Report({ scan, by, says, headingRef }: { scan: Scanned; by: ScanBy; says?: string | null; headingRef?: React.Ref<HTMLHeadingElement> }) {
  const { t } = useTranslation("plugins");
  const id = useId();
  const { report } = scan;
  const findings = report.findings.map((f): ScanFinding => (f.kind === UNCONFIRMED ? { ...f, severity: "warning" } : f)).sort((a, b) => rank(a) - rank(b));
  const notes = findings.filter((f) => f.severity === "note");
  const shown = [...findings.filter((f) => f.severity !== "note"), ...notes.slice(0, SHOWN_NOTES)];
  const found = new Set(findings.map((f) => f.kind));
  const notFound = AREAS.map(([area, kinds]) => [area, kinds.filter((k) => report.lookedFor.includes(k) && !found.has(k))] as const).filter(
    ([, kinds]) => kinds.length,
  );
  const count = notFound.reduce((n, [, kinds]) => n + kinds.length, 0);
  const partial = report.notChecked.filter(unchecked).length;
  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-3">
      {report.partial && <p className="text-[13px] font-medium">{t("scan.partial", { count: partial })}</p>}
      <Facts report={report} says={says} />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        {/* Nothing found: the heading still labels the report, for screen readers only. */}
        <h3
          id={`${id}-heading`}
          ref={headingRef}
          tabIndex={-1}
          className={`text-[13px] font-medium text-muted focus:outline-none ${findings.length ? "" : "sr-only"}`}
        >
          {t("scan.found")}
        </h3>
        <ScanLine scan={scan} by={by} />
      </div>
      {findings.length > 0 && (
        <ul className="space-y-3">
          {shown.map((f, i) => (
            <Finding key={i} finding={f} />
          ))}
        </ul>
      )}
      {notes.length > SHOWN_NOTES && (
        <Disclosure label={t("scan.moreNotes", { count: notes.length - SHOWN_NOTES })}>
          <ul className="space-y-3 pt-2">
            {notes.slice(SHOWN_NOTES).map((f, i) => (
              <Finding key={i} finding={f} />
            ))}
          </ul>
        </Disclosure>
      )}
      {count > 0 && (
        <Disclosure label={t(findings.length ? "scan.notFoundOther" : "scan.notFoundAll", { count })}>
          <ul className="space-y-1 pt-1 text-[13px] text-muted">
            {notFound.map(([area, kinds]) => (
              <li key={area} className="flex gap-2">
                <Circle size={12} aria-hidden className="mt-1 shrink-0" />
                <span>
                  <span className="font-medium">{t(`scan.area.${area}`)}</span> · {kinds.map((k) => t(`scan.kind.${k}`)).join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      <NotCheckedList items={report.notChecked} />
      <p className="text-[12px] text-muted">{t("scan.limit")}</p>
    </section>
  );
}

/** A version found malicious: no way to install it, what was found, and what the person can do. */
function Blocked({
  scan,
  by,
  digest,
  says,
  headingRef,
}: {
  scan: Scanned;
  by: ScanBy;
  digest: string;
  says?: string | null;
  headingRef: React.Ref<HTMLHeadingElement>;
}) {
  const { t } = useTranslation("plugins");
  const id = useId();
  return (
    <section aria-labelledby={`${id}-blocked`} className="space-y-3 text-[13px]">
      <h3 id={`${id}-blocked`} ref={headingRef} tabIndex={-1} className="flex items-center gap-1.5 text-[15px] font-medium text-danger focus:outline-none">
        <Octagon size={16} aria-hidden />
        {t("blocked.title")}
      </h3>
      <p>{t("blocked.found", { name: by.name })}</p>
      <ul className="space-y-3">
        {scan.report.findings
          .filter((f) => f.severity === "malicious")
          .map((f, i) => (
            <Finding key={i} finding={f} />
          ))}
      </ul>
      <p>{t("blocked.nobody")}</p>
      <h4 className="font-medium">{t("blocked.whatTitle")}</h4>
      <ul className="list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
        <li>{t("blocked.elsewhere")}</li>
        <li>{t("blocked.author")}</li>
        <li>
          <Trans
            t={t}
            i18nKey="blocked.mistake"
            values={{ contact: by.contact, digest }}
            components={[
              <a className="text-accent underline" href={`mailto:${by.contact}`}>
                {by.contact}
              </a>,
            ]}
          />
        </li>
      </ul>
      <Disclosure label={t("blocked.whole")}>
        <div className="pt-2">
          <Report scan={scan} by={by} says={says} />
        </div>
      </Disclosure>
    </section>
  );
}

/** No finished scan yet: what is happening, Scan again after a failure or a limit, and the ways on. */
function Waiting({
  status,
  action,
  manages,
  runsCode,
  by,
  busy,
  ready,
  offered,
  onScanAgain,
  onUnscanned,
  onOffered,
}: {
  status: "pending" | "failed" | "limited";
  action: ScanAction;
  manages: boolean;
  runsCode: boolean;
  by: ScanBy;
  busy: boolean;
  ready: boolean;
  offered?: { sha: string; scan: Scanned };
  onScanAgain?: () => void;
  onUnscanned?: () => void;
  onOffered?: () => void;
}) {
  const { t } = useTranslation("plugins");
  const format = useFormat();
  const summary = useScanSummary();
  const id = useId();
  const [opened] = useState(() => Date.now());
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (status !== "pending") return;
    const timer = setTimeout(() => setSlow(true), Math.max(0, SLOW_MS - (Date.now() - opened)));
    return () => clearTimeout(timer);
  }, [status, opened]);
  const [warning, setWarning] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  const warningRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (warning) warningRef.current?.focus();
  }, [warning]);
  const update = action === "update";
  return (
    <section aria-labelledby={`${id}-state`} className="space-y-3 text-[13px]">
      <div className="space-y-1">
        <h3 id={`${id}-state`} className="flex items-center gap-1.5 font-medium">
          {status === "pending" && <Loader2 size={14} aria-hidden className="motion-safe:animate-spin" />}
          {t(status === "pending" ? "scan.pending.title" : status === "failed" ? "scan.failed.title" : "scan.limited.title")}
        </h3>
        {status === "pending" && <p className="text-muted">{t(slow ? "scan.pending.slow" : "scan.pending.text")}</p>}
        {status === "limited" && <p className="text-muted">{t("scan.limited.text")}</p>}
        {status !== "pending" && manages && onScanAgain && (
          <Button type="button" variant="secondary" size="sm" className="min-h-11 w-full sm:min-h-0 sm:w-auto" disabled={busy} onClick={onScanAgain}>
            {t("scan.failed.again")}
          </Button>
        )}
      </div>
      {manages && (
        <div className="space-y-2">
          <h4 className="font-medium">{t("scan.choice.title")}</h4>
          {action !== "native" && offered && onOffered && (
            <div className="space-y-1">
              <Button type="button" variant="secondary" className="min-h-11 w-full whitespace-normal sm:min-h-0 sm:w-auto" disabled={busy} onClick={onOffered}>
                {t(update ? "scan.choice.scannedUpdate" : "scan.choice.scanned")}
              </Button>
              <p className="font-mono text-[12px] text-muted">
                {t("scan.choice.scannedDetail", {
                  sha: offered.sha.slice(0, 7),
                  date: format.date(offered.scan.scannedAt, { day: "numeric", month: "short" }),
                  summary: summary(offered.scan.report.findings),
                })}
              </p>
              <p className="text-muted">{t("scan.choice.scannedNote")}</p>
            </div>
          )}
          {status === "pending" && (
            <p className="text-muted">
              {t(
                action === "native"
                  ? "scan.choice.waitNative"
                  : offered
                    ? update
                      ? "scan.choice.waitUpdate"
                      : "scan.choice.wait"
                    : update
                      ? "scan.choice.waitUpdateOnly"
                      : "scan.choice.waitOnly",
              )}
            </p>
          )}
          {action !== "native" && onUnscanned && (
            <>
              <Button
                ref={openerRef}
                type="button"
                variant="ghost"
                className="min-h-11 w-full whitespace-normal sm:min-h-0 sm:w-auto"
                aria-expanded={warning}
                aria-controls={`${id}-warning`}
                disabled={busy}
                onClick={() => setWarning((open) => !open)}
              >
                {t(update ? "scan.choice.unscannedUpdate" : "scan.choice.unscanned")}
              </Button>
              {warning && (
                <div id={`${id}-warning`} className="space-y-2 rounded-xl bg-soft p-3">
                  <h4 ref={warningRef} tabIndex={-1} className="font-medium focus:outline-none">
                    {t(update ? "unscanned.titleUpdate" : "unscanned.title")}
                  </h4>
                  <p id={`${id}-warning-text`}>{t(runsCode ? "unscanned.native" : "unscanned.skills", { name: by.name })}</p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                    <Button
                      type="button"
                      variant="secondary"
                      className="min-h-11 sm:min-h-0"
                      onClick={() => {
                        setWarning(false);
                        openerRef.current?.focus();
                      }}
                    >
                      {t("unscanned.back")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      className="min-h-11 whitespace-normal sm:min-h-0"
                      aria-describedby={`${id}-warning-text`}
                      disabled={busy || !ready}
                      onClick={onUnscanned}
                    >
                      {t(update ? "unscanned.submitUpdate" : "unscanned.submit")}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
