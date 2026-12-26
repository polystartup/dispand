import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { type Group, type Plot, plot, ROW } from "./plot.ts";

/** The one series' colour: a light and a dark step, each checked for contrast on the app's surface. */
const SERIES = "light-dark(#257de0, #338ced)";

/** The element's size, once the browser has measured it. */
function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      setSize({ width, height });
    });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return { ref, size };
}

// As numbers: figures beyond about 15 significant digits may be ordered wrongly, while every figure shown stays exact.
const largest = (groups: Group[]) => groups.reduce((best, g, i) => ((g.value ?? -Infinity) > (groups[best]!.value ?? -Infinity) ? i : best), 0);

type Picked = { key: string | null; tip: boolean };

type Props = {
  /** What the chart shows, in words: its name, read on focus. */
  label: string;
  groups: Group[];
  line: boolean;
  dated: boolean;
  whole: boolean;
};

/**
 * One figure per group as bars, or as a line over time, drawn to the size of its box, with the read-out
 * of one group under it: the largest at rest, else the one pointed at, tapped or reached with the keys.
 * One Tab stop, a slider over the drawing. Names and figures are text, whole in the read-out.
 */
export function SummaryChart({ label, groups, line, dated, whole }: Props) {
  const { t } = useTranslation("dashboard");
  const { number } = useFormat();
  const { ref, size } = useSize();
  const [focused, setFocused] = useState(false);
  // By their keys: a refresh may move them. The pointer's goes when it leaves, and the one the keys reached shows again.
  const [reached, setReached] = useState<Picked | null>(null);
  const [pointed, setPointed] = useState<Picked | null>(null);
  const picked = pointed ?? reached;
  const found = picked ? groups.findIndex((g) => g.key === picked.key) : -1;
  const at = found < 0 ? largest(groups) : found;
  const read = t("chart.readout", { group: groups[at]!.name, value: groups[at]!.text });
  const drawing =
    size.width > 0 ? plot({ ...size, groups, line, dated, whole, tickText: (n) => number(n, { notation: "compact", maximumSignificantDigits: 3 }) }) : null;

  // A row the keys reach comes into view.
  const scrollTo = (i: number) => {
    if (drawing?.lying) ref.current!.scrollTo({ top: i * ROW - size.height / 2 });
  };
  const go = (i: number) => {
    setReached({ key: groups[i]!.key, tip: true });
    setPointed(null);
    scrollTo(i);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const last = groups.length - 1;
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    go(Math.max(0, Math.min(to, last)));
  };
  return (
    <>
      <div ref={ref} className="min-h-32 flex-1 overflow-x-hidden overflow-y-auto">
        {drawing && (
          <div className="relative" style={{ width: drawing.width, height: drawing.height }}>
            <input
              type="range"
              min={0}
              max={groups.length - 1}
              value={at}
              aria-label={label}
              aria-valuetext={read}
              onChange={(e) => go(Number(e.target.value))}
              onKeyDown={onKeyDown}
              onFocus={() => {
                setFocused(true);
                scrollTo(at);
              }}
              onBlur={() => {
                setFocused(false);
                setReached(null);
                setPointed(null);
              }}
              className="pointer-events-none absolute inset-0 size-full opacity-0"
            />
            <Drawing
              drawing={drawing}
              at={at}
              focused={focused}
              pointed={picked !== null}
              onPick={(i, tip) => setPointed({ key: groups[i]!.key, tip })}
              onLeave={() => setPointed(null)}
            />
            {(focused || picked?.tip) && <Tooltip drawing={drawing} at={at} text={read} />}
          </div>
        )}
      </div>
      <p aria-live="polite" data-slot="chart-readout" className="shrink-0 rounded-xl bg-stripe px-3 py-2 text-[13px] text-fg [overflow-wrap:anywhere]">
        {read}
      </p>
    </>
  );
}

type DrawingProps = {
  drawing: Plot;
  at: number;
  focused: boolean;
  pointed: boolean;
  onPick: (i: number, tip: boolean) => void;
  onLeave: () => void;
};

/** The marks, their axes and the group being read. The nearest mark answers the pointer, wherever it is in the plot. */
function Drawing({ drawing, at, focused, pointed, onPick, onLeave }: DrawingProps) {
  const { width, height, lying, start, end, zero, ticks, marks, labels, line } = drawing;
  const pick = (e: PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    const place = lying ? e.clientY - box.top : e.clientX - box.left;
    const away = marks.map((m) => Math.abs((lying ? m.y : m.x) - place));
    onPick(away.indexOf(Math.min(...away)), e.pointerType !== "touch");
  };
  const mark = marks[at]!;
  // A line across the plot at `v` along the value axis.
  const across = (v: number) => (lying ? { x1: v, x2: v, y1: start, y2: end } : { x1: start, x2: end, y1: v, y2: v });
  return (
    <div
      aria-hidden
      data-slot="chart-plot"
      className="absolute inset-0 touch-pan-y text-[12px] text-muted"
      onPointerMove={pick}
      onPointerDown={pick}
      // A tap stays read once the finger is up.
      onPointerLeave={(e) => e.pointerType !== "touch" && onLeave()}
    >
      <svg width={width} height={height} className="block">
        {ticks.map(({ text, at: v }) => (
          <g key={v}>
            <line {...across(v)} className="stroke-line" strokeWidth="1" />
            <text
              data-slot="chart-tick"
              x={lying ? v : start - 6}
              y={lying ? 14 : v}
              dy={lying ? undefined : "0.35em"}
              textAnchor={lying ? "middle" : "end"}
              className="fill-muted tabular-nums"
            >
              {text}
            </text>
          </g>
        ))}
        <line {...across(zero)} className="stroke-muted" strokeWidth="1" />
        {line !== undefined && (focused || pointed) && (
          <line data-slot="chart-crosshair" x1={mark.x} x2={mark.x} y1={0} y2={height - 24} className="stroke-muted" strokeDasharray="3 3" strokeWidth="1" />
        )}
        {line && <path data-slot="chart-line" d={line} fill="none" stroke={SERIES} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
        {marks.map(({ x, y, bar, dot }, i) => {
          if (bar) return <path key={i} data-slot="chart-bar" d={bar} fill={SERIES} className="forced-colors:stroke-[CanvasText]" />;
          if (dot !== "always" && !(dot && i === at)) return null;
          return <circle key={i} data-slot="chart-point" cx={x} cy={y} r="5" fill={SERIES} className="stroke-surface" strokeWidth="2" />;
        })}
        {focused && <rect data-slot="chart-focus" {...mark.focus} rx="6" fill="none" className="stroke-accent" strokeWidth="2" />}
      </svg>
      {labels.map(({ text, left, top, width: room }, i) => (
        <span
          key={i}
          data-slot="chart-label"
          className={`absolute truncate ${lying ? "leading-7" : "pt-1.5 text-center leading-4"}`}
          style={{ left, top, width: room }}
        >
          {text}
        </span>
      ))}
    </div>
  );
}

/** The group being read, above its mark or on a lying bar's row, on the side that has room. */
function Tooltip({ drawing: { width, marks, lying }, at, text }: { drawing: Plot; at: number; text: string }) {
  const { x, y } = marks[at]!;
  return (
    <p
      aria-hidden
      data-slot="chart-tooltip"
      className="pointer-events-none absolute max-w-1/2 truncate rounded-lg border border-line bg-surface px-2 py-1 text-[12px] text-fg shadow-card"
      style={{ top: lying ? y - 14 : Math.max(0, y - 34), ...(x < width / 2 ? { left: x + 8 } : { right: width - x + 8 }) }}
    >
      {text}
    </p>
  );
}
