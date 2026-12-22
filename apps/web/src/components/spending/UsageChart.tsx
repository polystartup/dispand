import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { type Day, dayDate } from "./days.ts";

/**
 * The series colours, in a fixed order, each a light and a dark step (checked for colour-blind
 * separation on the app's light and dark surfaces). A series keeps its slot whatever is filtered
 * out; past three, the rest fold into the last.
 */
const SLOTS = ["light-dark(#257de0, #338ced)", "light-dark(#f47230, #e76624)", "light-dark(#00b894, #00a888)"];
export const MAX_SERIES = SLOTS.length;

export type Series = { key: string; label: string; slot: number };

const WIDTH = 640;
const HEIGHT = 160;
const AXIS = 18;

/**
 * Use by day as stacked bars, one colour per series with its legend, and a "Day" slider under it
 * (arrow keys move it; pointing at a bar moves it too) that reads out the day's values. Days the
 * workspace no longer keeps are hatched and read "Not kept", never 0. The table beside it carries
 * the same values for screen readers and print.
 */
export function UsageChart({
  label,
  days,
  series,
  value,
  keptFrom,
  format: formatValue,
}: {
  label: string;
  days: Day[];
  series: Series[];
  value: (day: Day, key: string) => number;
  /** The first day still kept; null: none is. */
  keptFrom: Day | null;
  format: (n: number) => string;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const id = useId();
  const [picked, setPicked] = useState<number | null>(null);
  const at = Math.min(picked ?? days.length - 1, days.length - 1);
  const kept = (d: Day) => keptFrom !== null && d >= keptFrom;
  const total = (d: Day) => series.reduce((n, s) => n + value(d, s.key), 0);
  const max = Math.max(1, ...days.filter(kept).map(total));
  const step = WIDTH / Math.max(days.length, 1);
  const bar = Math.max(1, step - 2);
  const scale = (n: number) => (n / max) * (HEIGHT - AXIS);
  const short = (d: Day) => format.date(dayDate(d), { month: "short", day: "numeric", timeZone: "UTC" });
  const day = days[at];
  if (!day) return null;
  return (
    <div>
      <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]" aria-label={t("chart.legend")}>
        {series.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block size-2.5 rounded-sm" style={{ background: SLOTS[s.slot] }} />
            {s.label}
          </li>
        ))}
      </ul>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={label}
        className="block h-40 w-full touch-none"
        preserveAspectRatio="none"
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setPicked(Math.max(0, Math.min(days.length - 1, Math.floor(((e.clientX - box.left) / box.width) * days.length))));
        }}
      >
        <defs>
          <pattern id={`${id}-hatch`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="currentColor" strokeWidth="1.5" className="text-faint" />
          </pattern>
        </defs>
        <line x1="0" x2={WIDTH} y1={HEIGHT - AXIS} y2={HEIGHT - AXIS} className="stroke-line" strokeWidth="1" />
        {days.map((d, i) => {
          const x = i * step + 1;
          if (!kept(d)) return <rect key={d} x={x} y={0} width={bar} height={HEIGHT - AXIS} fill={`url(#${id}-hatch)`} opacity={0.5} />;
          let y = HEIGHT - AXIS;
          return (
            <g key={d} opacity={i === at ? 1 : 0.85}>
              {series.map((s) => {
                const h = scale(value(d, s.key));
                if (h <= 0) return null;
                y -= h;
                // A 2px gap between stacked segments, in the surface's colour.
                return <rect key={s.key} x={x} y={y} width={bar} height={Math.max(0, h - 2)} rx={Math.min(2, bar / 2)} style={{ fill: SLOTS[s.slot] }} />;
              })}
            </g>
          );
        })}
        <line x1={at * step + step / 2} x2={at * step + step / 2} y1="0" y2={HEIGHT - AXIS} className="stroke-muted" strokeDasharray="3 3" strokeWidth="1" />
        <text x="0" y={HEIGHT - 4} className="fill-muted text-[11px]">
          {short(days[0]!)}
        </text>
        <text x={WIDTH} y={HEIGHT - 4} textAnchor="end" className="fill-muted text-[11px]">
          {short(days[days.length - 1]!)}
        </text>
      </svg>
      <label htmlFor={`${id}-day`} className="sr-only">
        {t("chart.day")}
      </label>
      <input
        id={`${id}-day`}
        type="range"
        min={0}
        max={days.length - 1}
        value={at}
        aria-valuetext={short(day)}
        onChange={(e) => setPicked(Number(e.target.value))}
        className="mt-1 block min-h-11 w-full accent-[var(--accent)]"
      />
      <p aria-live="polite" data-slot="chart-readout" className="flex flex-wrap gap-x-4 gap-y-1 rounded-xl bg-stripe px-3 py-2 text-[13px]">
        <span className="font-medium">{short(day)}</span>
        {kept(day) ? (
          <>
            {series.map((s) => (
              <span key={s.key}>
                {s.label} {formatValue(value(day, s.key))}
              </span>
            ))}
            <span className="font-medium">{t("chart.total", { value: formatValue(total(day)) })}</span>
          </>
        ) : (
          <span>{t("chart.notKept")}</span>
        )}
      </p>
    </div>
  );
}
