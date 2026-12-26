import { scaleBand, scaleLinear } from "d3-scale";

/** One group of a chart: its name whole and as the axis says it, and its figure as text, with a number to draw it by (null: none). */
export type Group = { key: string | null; name: string; short: string; text: string; value: number | null };

type Size = { width: number; height: number };
type Rect = Size & { x: number; y: number };
/** `dot`: a point of a line, drawn always or only while it is read. */
type Mark = { x: number; y: number; bar?: string; dot?: "always" | "read"; focus: Rect };
type Label = { text: string; left: number; top: number; width: number };
type Tick = { text: string; at: number };

export type Plot = Size & {
  /** Bars that lie down, one per row: the value goes from left to right. */
  lying: boolean;
  /** Where the value axis starts, across the bars. */
  start: number;
  /** Where the bars stop, across them. */
  end: number;
  /** Where zero is, along the value axis. */
  zero: number;
  ticks: Tick[];
  marks: Mark[];
  labels: Label[];
  line?: string;
};

type Input = Size & {
  groups: Group[];
  /** Drawn as a line over time; else bars. */
  line: boolean;
  /** The groups are dates: they stand on any width, and their labels thin out. */
  dated: boolean;
  /** The figures are counts: no tick between two whole numbers. */
  whole: boolean;
  tickText: (value: number) => string;
};

/** A row of lying bars. */
export const ROW = 28;
/** A 28rem widget, less its sides: categories lie down in a narrower one. */
const NARROW = 408;
/** The least room a category's name takes under its bar; with less, categories lie down too. */
const NAME = 40;
const THICKEST = 24;
/** The line of tick or date labels. */
const AXIS = 24;
/** The place of the empty group beside a line. */
const APART = 60;

/** Points nearer than this would hide the line. */
const CROWDED = 12;

/** About how wide 12px text is. */
const widthOf = (texts: string[]) => Math.max(0, ...texts.map((text) => text.length)) * 6.8 + 6;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

/** The values' scale, from zero, on 3 to `most` round ticks. */
function valueScale(values: number[], whole: boolean, most: number) {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const at = (n: number) => {
    const scale = scaleLinear()
      .domain(low === high ? [0, 1] : [low, high])
      .nice(n);
    return { scale, ticks: scale.ticks(n) };
  };
  const { scale, ticks } = [4, 3].map(at).find((s) => s.ticks.length <= most) ?? at(2);
  return { scale, ticks: whole ? ticks.filter(Number.isInteger) : ticks };
}

/** A bar from the baseline, its far end rounded. */
function barPath(lying: boolean, from: number, to: number, across: number, thick: number): string {
  const r = Math.min(4, thick / 2, Math.abs(to - from));
  const shoulder = to - Math.sign(to - from) * r;
  const side = across + thick;
  if (lying) return `M${from},${across}H${shoulder}Q${to},${across} ${to},${across + r}V${side - r}Q${to},${side} ${shoulder},${side}H${from}Z`;
  return `M${across},${from}V${shoulder}Q${across},${to} ${across + r},${to}H${side - r}Q${side},${to} ${side},${shoulder}V${from}Z`;
}

/** Which of the labels at `places` to show: the first, the last and every Nth in between, none nearer than `gap`. */
function thinned(places: number[], gap: number): number[] {
  const last = places.length - 1;
  const apart = (a: number, b: number) => places[b]! - places[a]! >= gap;
  for (let n = 1; n < last; n++) {
    const kept = places.flatMap((_, i) => (i % n === 0 && (i === 0 || apart(i, last)) ? [i] : []));
    if (kept.every((i, k) => k === 0 || apart(kept[k - 1]!, i))) return [...kept, last];
  }
  return last > 0 ? [0, last] : [0];
}

/** Dates under their marks, as many as fit side by side, none past `left` or `right`. */
function dateLabels(groups: Group[], places: number[], left: number, right: number, top: number): Label[] {
  if (groups.length === 0) return [];
  const widths = groups.map((g) => widthOf([g.short]));
  const lefts = places.map((x, i) => clamp(x - widths[i]! / 2, left, Math.max(left, right - widths[i]!)));
  return thinned(lefts, Math.max(...widths)).map((i) => ({ text: groups[i]!.short, left: lefts[i]!, top, width: widths[i]! }));
}

/** Bars across `start` to `end`, each in its band, and how thick they are: 2px apart at least. */
function bands(groups: Group[], start: number, end: number) {
  const band = scaleBand<number>()
    .domain(groups.map((_, i) => i))
    .range([start, end]);
  const step = band.step();
  return { step, thick: clamp(step - 2, 1, THICKEST), centers: groups.map((_, i) => band(i)! + step / 2) };
}

function lyingBars({ groups, width, whole, tickText }: Input): Plot {
  const height = AXIS + groups.length * ROW;
  const name = Math.min(width * 0.4, widthOf(groups.map((g) => g.short)) + 8);
  const values = groups.map((g) => g.value ?? 0);
  // Five ticks where their labels fit side by side.
  const [five, four] = [valueScale(values, whole, 5), valueScale(values, whole, 4)];
  const { scale, ticks } = five.ticks.length * widthOf(five.ticks.map(tickText)) < width - name ? five : four;
  const texts = ticks.map(tickText);
  scale.range([name, width - widthOf(texts) / 2]);
  const { thick, centers } = bands(groups, AXIS, height);
  return {
    ...{ width, height, lying: true, start: AXIS, end: height, zero: scale(0) },
    ticks: ticks.map((n, i) => ({ text: texts[i]!, at: scale(n) })),
    marks: groups.map(({ value }, i) => {
      const x = scale(value ?? 0);
      const y = centers[i]! - thick / 2;
      return {
        ...{ x, y: centers[i]! },
        ...(value !== null && { bar: barPath(true, scale(0), x, y, thick) }),
        focus: { x: Math.min(x, scale(0)) - 3, y: y - 2, width: Math.abs(x - scale(0)) + 6, height: thick + 4 },
      };
    }),
    labels: groups.map((g, i) => ({ text: g.short, left: 0, top: AXIS + i * ROW, width: name - 8 })),
  };
}

function standing({ groups, width, height, line, dated, whole, tickText }: Input): Plot {
  const { scale, ticks } = valueScale(
    groups.map((g) => g.value ?? 0),
    whole,
    5,
  );
  const texts = ticks.map(tickText);
  const start = widthOf(texts) + 4;
  const bottom = height - AXIS;
  scale.range([bottom, 8]);
  const zero = scale(0);
  const plot = { ...{ width, height, lying: false, start, end: width, zero }, ticks: ticks.map((n, i) => ({ text: texts[i]!, at: scale(n) })) };

  if (line) {
    const dates = groups.filter((g) => g.key !== null);
    const right = dates.length < groups.length ? width - APART : width;
    const days = dates.map((g) => Date.parse(g.key!));
    const time = scaleLinear()
      .domain([days[0] ?? 0, days.at(-1) ?? 0])
      .range([start + 8, right - 8]);
    const places = [...days.map((day) => time(day)), ...(right < width ? [width - APART / 2] : [])];
    const crowded = days.some((day, i) => i > 0 && time(day) - time(days[i - 1]!) < CROWDED);
    // Whether the line goes from the group before to this one: it breaks where there is no figure, and leaves the empty group apart.
    const joined = (i: number) => [groups[i - 1], groups[i]].every((g) => g && g.key !== null && g.value !== null);
    const marks: Mark[] = groups.map(({ value }, i) => {
      const [x, y] = [places[i]!, scale(value ?? 0)];
      // A point that no line reaches is always drawn.
      const alone = !joined(i) && !joined(i + 1);
      const dot = crowded && !alone ? "read" : "always";
      return { x, y, ...(value !== null && { dot }), focus: { x: x - 8, y: y - 8, width: 16, height: 16 } };
    });
    const empty = groups.slice(dates.length).map((g) => ({ text: g.short, left: right, top: bottom, width: APART }));
    return {
      ...{ ...plot, marks },
      line: dates.map(({ value }, i) => (value === null ? "" : `${joined(i) ? "L" : "M"}${marks[i]!.x},${marks[i]!.y}`)).join(""),
      labels: [...dateLabels(dates, places.slice(0, dates.length), 0, right, bottom), ...empty],
    };
  }

  const { step, thick, centers } = bands(groups, start, width);
  return {
    ...plot,
    marks: groups.map(({ value }, i) => {
      const y = scale(value ?? 0);
      const x = centers[i]! - thick / 2;
      return {
        ...{ x: centers[i]!, y },
        ...(value !== null && { bar: barPath(false, zero, y, x, thick) }),
        focus: { x: x - 3, y: Math.min(y, zero) - 3, width: thick + 6, height: Math.abs(y - zero) + 6 },
      };
    }),
    labels: dated
      ? dateLabels(groups, centers, 0, width, bottom)
      : groups.map((g, i) => ({ text: g.short, left: centers[i]! - step / 2 + 3, top: bottom, width: step - 6 })),
  };
}

/** Where everything of the chart goes, in pixels. Numbers place the marks only: what is read is each group's `text`. */
export function plot(input: Input): Plot {
  const { groups, width, dated } = input;
  return !dated && (width < NARROW || width / groups.length < NAME) ? lyingBars(input) : standing(input);
}
