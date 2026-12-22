/** A calendar day, `YYYY-MM-DD`, as the usage reads name one (in the workspace's budget time zone). */
export type Day = string;

/** Today in `zone`. */
export const todayIn = (zone: string, now = new Date()): Day => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now);

/** The day `n` days after `day` (before, when negative): calendar arithmetic, no time zone involved. */
export function addDays(day: Day, n: number): Day {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, both included. */
export function daysOf(from: Day, to: Day): Day[] {
  const days: Day[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

/** The ranges the usage views offer: this month so far, or the last 7, 30 or 90 days, today included. */
export const RANGES = ["month", "7", "30", "90"] as const;
export type Range = (typeof RANGES)[number];

export function rangeOf(range: Range, zone: string, now = new Date()): { from: Day; to: Day } {
  const to = todayIn(zone, now);
  return { from: range === "month" ? `${to.slice(0, 8)}01` : addDays(to, 1 - Number(range)), to };
}

/** A day as a date to format in UTC, where its calendar date stays the same. */
export const dayDate = (day: Day) => new Date(`${day}T12:00:00Z`);
