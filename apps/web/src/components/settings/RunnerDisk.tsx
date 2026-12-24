import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import type { Runner } from "./HarnessSheet.tsx";
import { usePlanText } from "./PlanLimits.tsx";

const CLEANUP_DOCS = "https://github.com/polystartup/dispand/blob/main/docs/user/runners/config.md#keeprunsdays";

const UNITS = ["kilobyte", "megabyte", "gigabyte", "terabyte"];

/** Bytes in decimal units, as disks are sold, with one decimal under 10: "1.8 GB", "1,8 Go". */
function useDiskSize() {
  const { number } = useFormat();
  return (bytes: number) => {
    const power = Math.max(
      0,
      UNITS.findLastIndex((_, i) => bytes >= 1000 ** (i + 1)),
    );
    const size = bytes / 1000 ** (power + 1);
    // 9.95 and up rounds to 10.
    const digits = size > 0 && size < 9.95 ? 1 : 0;
    return number(size, { style: "unit", unit: UNITS[power], minimumFractionDigits: digits, maximumFractionDigits: digits });
  };
}

/** Under 10 % free. */
const almostFull = (disk: NonNullable<Runner["disk"]>) => disk.freeBytes * 10 < disk.totalBytes;

/** In a runner's row, on a line under its CLIs that is never cut off: its disk is almost full. Nothing otherwise. */
export function DiskLow({ runner: { disk } }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  const size = useDiskSize();
  if (!disk || !almostFull(disk)) return null;
  return <span className="block text-[13px] font-medium text-danger">{t("disk.low", { free: size(disk.freeBytes) })}</span>;
}

/** The runner's disk as it last reported it, and whether it cleans up its old run folders. */
export function RunnerDisk({ runner: { disk, status } }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  const size = useDiskSize();
  const { relative, now } = usePlanText();
  return (
    <section aria-labelledby="runner-disk" className="space-y-2 text-[14px]">
      <h3 id="runner-disk" className="text-[13px] font-medium text-muted">
        {t("disk.title")}
      </h3>
      {disk ? (
        <>
          <p className={almostFull(disk) ? "text-danger" : undefined}>{t("disk.free", { free: size(disk.freeBytes), total: size(disk.totalBytes) })}</p>
          {almostFull(disk) && <p>{t("disk.mayFail")}</p>}
          <p>{disk.runsBytes === null ? t("disk.runsNotMeasured") : t("disk.runs", { size: size(disk.runsBytes) })}</p>
          <p className="text-muted">
            {disk.keepRunsDays ? (
              t("disk.cleanup", { count: disk.keepRunsDays })
            ) : (
              <Trans
                t={t}
                i18nKey="disk.cleanupOff"
                components={{
                  // eslint-disable-next-line jsx-a11y/anchor-has-content -- Trans fills it
                  docs: <a href={CLEANUP_DOCS} target="_blank" rel="noreferrer" className="underline" />,
                }}
              />
            )}
          </p>
          {status !== "online" && <p className="text-muted">{t("disk.reported", { when: relative(Date.parse(disk.reportedAt) - now) })}</p>}
        </>
      ) : (
        <p className="text-muted">{t("disk.notReported")}</p>
      )}
    </section>
  );
}
