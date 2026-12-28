import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Address, graphServer, type Graph, Refusal, result, run, segment, who } from "./graph.ts";
import { type InProcessServer, nullIsAbsent } from "./mcp.ts";
import { GRAPH_URL } from "./oauth-provider.ts";

/**
 * The catalog's Microsoft calendar tool, served in process over Microsoft Graph (`graph.ts`).
 * Graph is always asked for times in UTC; they are shown as wall times in the time zone the agent
 * names (UTC by default). An all-day event is its dates in its own time zone, the end being the day after the last.
 */

export const PAGE_SIZE = 50;
/** The most pages of events free time reads, and the longest range it looks at. */
export const FREE_PAGES = 10;
export const FREE_DAYS = 62;

const SUMMARY = "id,subject,start,end,isAllDay,location,organizer,isOrganizer,showAs,responseStatus,isCancelled,type,seriesMasterId,originalStartTimeZone";
const EVENT = `${SUMMARY},attendees,body,recurrence,onlineMeeting`;
const UTC = 'outlook.timezone="UTC"';

type When = { dateTime?: string; timeZone?: string };
type GraphEvent = {
  id: string;
  subject?: string;
  start?: When;
  end?: When;
  isAllDay?: boolean;
  location?: { displayName?: string };
  organizer?: Address;
  isOrganizer?: boolean;
  showAs?: string;
  responseStatus?: { response?: string };
  isCancelled?: boolean;
  type?: string;
  seriesMasterId?: string;
  originalStartTimeZone?: string;
  attendees?: (Address & { type?: string; status?: { response?: string } })[];
  body?: { content?: string };
  recurrence?: unknown;
  onlineMeeting?: { joinUrl?: string };
};
type Page<T> = { value?: T[]; "@odata.nextLink"?: string };

const validZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const TimeZone = z.string().min(1).max(100).refine(validZone, "Not a time zone: give an IANA name, such as Europe/Paris");
const ShownIn = TimeZone.default("UTC").describe("IANA time zone the times are shown in, such as Europe/Paris; UTC by default");

/** An instant's wall time in a zone: `2026-12-24T09:00:00`. */
export function wallTime(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(ms);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** The instant of a wall time in a zone (in a repeated hour, the earlier one). */
export function instantOf(wall: string, tz: string) {
  const guess = Date.parse(`${wall}Z`);
  const offset = (ms: number) => Date.parse(`${wallTime(ms, tz)}Z`) - ms;
  return guess - offset(guess - offset(guess));
}

/** A Graph time asked in UTC (`2026-12-24T09:00:00.0000000`), as an instant. */
const utc = (w: When | undefined) => Date.parse(`${(w?.dateTime ?? "").slice(0, 19)}Z`);
const DAY = 24 * 3600 * 1000;
const midnight = (w: When | undefined) => w?.dateTime?.slice(11, 19) === "00:00:00";
const dateOf = (w: When | undefined) => (w?.dateTime ?? "").slice(0, 10);

/**
 * All-day events' dates. An all-day event runs from midnight to midnight in its own time zone, and Graph
 * may give those midnights moved into the zone asked (UTC): 2026-12-26 in Auckland comes as
 * 2026-12-25T11:00. An event whose times aren't midnights is read again in its own zone, once per zone
 * and for at most `REREADS` zones, where they are; a zone Graph refuses there is left to `nearestDay`.
 */
export const REREADS = 3;
type Dates = Map<string, { start: string; end: string }>;
async function allDayDates(events: GraphEvent[], inZone: (zone: string) => Promise<GraphEvent[]>): Promise<Dates> {
  const dates: Dates = new Map();
  // Only the events of the zone read in: two zones a day apart (Kiritimati, Honolulu) both read as midnights.
  const keep = (list: GraphEvent[], zone?: string) => {
    for (const e of list)
      if (e.isAllDay && midnight(e.start) && midnight(e.end) && (zone === undefined || e.originalStartTimeZone === zone))
        dates.set(e.id, { start: dateOf(e.start), end: dateOf(e.end) });
  };
  keep(events);
  // A zone name goes into a header: Graph's names (Windows or IANA) only.
  const zones = new Set(
    events.flatMap((e) => (e.isAllDay && !dates.has(e.id) && /^[\w ./+-]{1,100}$/.test(e.originalStartTimeZone ?? "") ? [e.originalStartTimeZone!] : [])),
  );
  for (const zone of [...zones].slice(0, REREADS))
    keep(await inZone(zone).catch((error: unknown) => (error instanceof Refusal && error.status === 400 ? [] : Promise.reject(error))), zone);
  return dates;
}

/** The zone header that reads a Graph page or event in `zone`. */
const preferZone = (zone: string) => ({ prefer: `outlook.timezone="${zone}"` });

// shortcut: an all-day event whose own zone Graph can't name back keeps the nearest day of its UTC reading, wrong beyond ±12 hours.
const nearestDay = (w: When | undefined) => new Date(utc(w) + DAY / 2).toISOString().slice(0, 10);

function times(e: GraphEvent, tz: string, dates: Dates) {
  if (e.isAllDay) return { ...(dates.get(e.id) ?? { start: nearestDay(e.start), end: nearestDay(e.end) }), allDay: true };
  return { start: wallTime(utc(e.start), tz), end: wallTime(utc(e.end), tz), allDay: false };
}

/**
 * When an all-day event begins and ends, midnights in its own zone: Graph's UTC reading when it moved
 * them (either end not a midnight: one end may be, across a change of offset); midnights Graph didn't move
 * are placed in the event's zone when that is an IANA name, else in the zone the agent named
 * (shortcut: a Windows zone name isn't resolved; the agent's zone is the likely one).
 */
function allDayInstants(e: GraphEvent, shownIn: string): [number, number] {
  if (!midnight(e.start) || !midnight(e.end)) return [utc(e.start), utc(e.end)];
  const zone = e.originalStartTimeZone && validZone(e.originalStartTimeZone) ? e.originalStartTimeZone : shownIn;
  return [instantOf(`${dateOf(e.start)}T00:00:00`, zone), instantOf(`${dateOf(e.end)}T00:00:00`, zone)];
}

const summary = (e: GraphEvent, tz: string, dates: Dates) => ({
  id: e.id,
  // An occurrence of a recurring event names its series: changing the series changes every occurrence.
  ...(e.seriesMasterId ? { seriesId: e.seriesMasterId } : {}),
  kind: e.type,
  subject: e.subject ?? "",
  ...times(e, tz, dates),
  location: e.location?.displayName ?? "",
  organizer: who(e.organizer),
  isOrganizer: e.isOrganizer === true,
  showAs: e.showAs,
  myResponse: e.responseStatus?.response,
  cancelled: e.isCancelled === true,
});

/** The calendar's path: the default one, or the one named. */
const calendar = (id: string | undefined) => (id ? `/calendars/${segment(id)}` : "");

const Range = {
  start: z.iso.datetime({ offset: true }).describe("ISO time with its offset (or Z): the range's start"),
  end: z.iso.datetime({ offset: true }).describe("ISO time with its offset (or Z): the range's end"),
};
const CalendarId = z.string().min(1).max(500).optional().describe("A calendar's id from list_calendars; the default calendar otherwise");
const PageToken = z.string().max(4000).optional().describe("The `next` of the previous page");

/** The events of a range, occurrences of recurring events included, from a page token or the start. */
function rangeUrl(range: { start: string; end: string; calendarId?: string | undefined }) {
  const params = new URLSearchParams({
    startDateTime: new Date(range.start).toISOString(),
    endDateTime: new Date(range.end).toISOString(),
    $select: SUMMARY,
    $orderby: "start/dateTime",
    $top: String(PAGE_SIZE),
  });
  return `${GRAPH_URL}${calendar(range.calendarId)}/calendarView?${params.toString()}`;
}

/** A page token of this action's own listing (`listing`, a path under `GRAPH_URL`): another listing's can't be read through it. */
function continued(pageToken: string | undefined, listing: RegExp) {
  if (pageToken === undefined) return undefined;
  // The path as it is sent; `graph.ts` keeps the whole URL under Graph's address.
  const path = URL.parse(pageToken)?.pathname ?? "";
  if (!path.startsWith(ME) || !listing.test(path.slice(ME.length))) throw new Refusal("That page token isn't one of this calendar's.");
  return pageToken;
}
const ME = new URL(GRAPH_URL).pathname;
const CALENDARS = /^\/calendars$/;
const EVENTS = /^(\/calendars\/[^/]+)?\/calendarView$/;

const page = (graph: Graph, url: string) => graph.json<Page<GraphEvent>>(url, { headers: { prefer: UTC } });

/** The free stretches of `[from, to)` around the busy ones, at least `minimum` long. */
export function freeTime(busy: [number, number][], from: number, to: number, minimum: number) {
  const free: [number, number][] = [];
  let at = from;
  for (const [start, end] of busy.toSorted((a, b) => a[0] - b[0])) {
    const stop = Math.min(start, to);
    if (stop - at >= minimum) free.push([at, stop]);
    at = Math.max(at, end);
    if (at >= to) break;
  }
  if (to - at >= minimum) free.push([at, to]);
  return free;
}

/** Whether an event takes the time: free and working-elsewhere events don't. */
const busyFor = (e: GraphEvent) => !e.isCancelled && e.showAs !== "free" && e.showAs !== "workingElsewhere";

export function graphCalendarServer(): InProcessServer {
  return graphServer("microsoft-calendar", "calendar", (server, graph) => {
    server.registerTool(
      "list_calendars",
      {
        description: `The person's calendars, ${PAGE_SIZE} a page: their ids, names, whether each is the default and whether it can be changed.`,
        inputSchema: nullIsAbsent(z.object({ pageToken: PageToken })),
        annotations: { readOnlyHint: true },
      },
      run(async ({ pageToken }) => {
        const params = new URLSearchParams({ $top: String(PAGE_SIZE), $select: "id,name,isDefaultCalendar,canEdit,owner" });
        const found = await graph.json<Page<{ id: string; name?: string; isDefaultCalendar?: boolean; canEdit?: boolean; owner?: Address["emailAddress"] }>>(
          continued(pageToken, CALENDARS) ?? `${GRAPH_URL}/calendars?${params.toString()}`,
        );
        const next = found["@odata.nextLink"];
        return result({
          calendars: (found.value ?? []).map((c) => ({
            id: c.id,
            name: c.name ?? "",
            default: c.isDefaultCalendar === true,
            canEdit: c.canEdit === true,
            owner: who({ emailAddress: c.owner }),
          })),
          ...(next ? { next } : {}),
        });
      }),
    );
    server.registerTool(
      "list_events",
      {
        description: `The events between two times, earliest first, ${PAGE_SIZE} a page; each occurrence of a recurring event is listed, with its series' id. Pass \`next\` back as \`pageToken\` for the next page.`,
        inputSchema: nullIsAbsent(z.object({ ...Range, calendarId: CalendarId, timeZone: ShownIn, pageToken: PageToken })),
        annotations: { readOnlyHint: true },
      },
      run(async ({ timeZone, pageToken, ...range }) => {
        const url = continued(pageToken, EVENTS) ?? rangeUrl(range);
        const found = await page(graph, url);
        const events = found.value ?? [];
        const dates = await allDayDates(events, async (zone) => (await graph.json<Page<GraphEvent>>(url, { headers: preferZone(zone) })).value ?? []);
        const next = found["@odata.nextLink"];
        return result({ events: events.map((e) => summary(e, timeZone, dates)), timeZone, ...(next ? { next } : {}) });
      }),
    );
    server.registerTool(
      "get_event",
      {
        description: "One event: its times, place, organizer, attendees and their answers, its text, its recurrence and its online meeting link.",
        inputSchema: nullIsAbsent(z.object({ id: z.string().min(1).max(500), timeZone: ShownIn })),
        annotations: { readOnlyHint: true },
      },
      run(async ({ id, timeZone }) => {
        const url = `${GRAPH_URL}/events/${segment(id)}?$select=${EVENT}`;
        // Graph turns an HTML body into text when asked.
        const e = await graph.json<GraphEvent>(url, { headers: { prefer: `${UTC}, outlook.body-content-type="text"` } });
        const dates = await allDayDates([e], async (zone) => [await graph.json<GraphEvent>(url, { headers: preferZone(zone) })]);
        return result({
          ...summary(e, timeZone, dates),
          timeZone,
          attendees: (e.attendees ?? []).map((a) => ({ who: who(a), type: a.type, response: a.status?.response })),
          body: e.body?.content ?? "",
          ...(e.recurrence ? { recurrence: e.recurrence } : {}),
          ...(e.onlineMeeting?.joinUrl ? { joinUrl: e.onlineMeeting.joinUrl } : {}),
        });
      }),
    );
    server.registerTool(
      "find_free_time",
      {
        description: `The free stretches between two times in the person's calendar, at least \`minutes\` long, over at most ${FREE_DAYS} days. Events shown as free or working elsewhere don't take the time.`,
        inputSchema: nullIsAbsent(
          z.object({
            ...Range,
            minutes: z.number().int().min(5).max(1440).default(30).describe("The shortest stretch worth listing"),
            calendarId: CalendarId,
            timeZone: ShownIn,
          }),
        ),
        annotations: { readOnlyHint: true },
      },
      run(async ({ minutes, timeZone, ...range }) => {
        const [from, to] = [Date.parse(range.start), Date.parse(range.end)];
        if (!(to > from)) throw new Refusal("The end must come after the start.");
        if (to - from > FREE_DAYS * DAY) throw new Refusal(`Look at ${FREE_DAYS} days at most.`);
        const busy: [number, number][] = [];
        let url: string | undefined = rangeUrl(range);
        for (let n = 0; url; n++) {
          if (n === FREE_PAGES) throw new Refusal("Too many events in that range: try a shorter one.");
          const found = await page(graph, url);
          for (const e of (found.value ?? []).filter(busyFor)) {
            // An all-day event takes its whole days in its own time zone: the instants Graph selected it by.
            busy.push(e.isAllDay ? allDayInstants(e, timeZone) : [utc(e.start), utc(e.end)]);
          }
          url = found["@odata.nextLink"];
        }
        const free = freeTime(busy, from, to, minutes * 60_000);
        return result({ free: free.map(([s, e]) => ({ start: wallTime(s, timeZone), end: wallTime(e, timeZone) })), timeZone });
      }),
    );
    writeActions(server, graph);
  });
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const When = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/, "A date (2026-12-24) or a wall time (2026-12-24T09:00)")
  .refine((v) => !Number.isNaN(Date.parse(`${v.length === 10 ? `${v}T00:00` : v}Z`)), "Not a real date or time");
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const Repeat = z
  .strictObject({
    every: z.enum(["day", "week", "month", "year"]),
    interval: z.number().int().min(1).max(99).default(1).describe("Every 2 weeks: 2"),
    daysOfWeek: z.array(z.enum(DAYS)).min(1).max(7).optional().describe("For a weekly event: its days; the start's day by default"),
    until: z.iso.date().optional().describe("The last day it may happen"),
    count: z.number().int().min(1).max(999).optional().describe("How many times it happens"),
  })
  .refine((r) => !(r.until && r.count), "Give `until` or `count`, not both")
  .refine((r) => r.every === "week" || !r.daysOfWeek, "`daysOfWeek` is for a weekly event only")
  .describe("Makes it recurring: from the start's date, in the event's time zone; with neither `until` nor `count`, it never ends");
const Fields = {
  subject: z.string().max(1000),
  start: When.describe("A wall time in `timeZone` (2026-12-24T09:00), or a date for an all-day event"),
  end: When.describe("A wall time in `timeZone`, or for an all-day event the day after its last"),
  timeZone: TimeZone.describe("IANA time zone of start and end, such as Europe/Paris"),
  location: z.string().max(1000).optional(),
  body: z.string().max(100_000).optional().describe("The event's text"),
  attendees: z.array(z.email()).max(500).optional().describe("Addresses invited; Microsoft sends each an invitation"),
  repeat: nullIsAbsent(Repeat).optional(),
};
const Create = z.strictObject({ ...Fields, calendarId: CalendarId });
const Update = z.strictObject({
  id: z.string().min(1).max(500).describe("An event's id; an occurrence's changes it alone, its series' id changes every occurrence"),
  subject: Fields.subject.optional(),
  start: Fields.start.optional(),
  end: Fields.end.optional(),
  timeZone: Fields.timeZone.optional(),
  location: Fields.location,
  body: Fields.body,
  attendees: Fields.attendees.describe("Replaces the list; Microsoft tells the people added and removed"),
  // Not `Fields.repeat`: its `until: null` or `count: null` would leave the series endless, where a change refuses null.
  repeat: Repeat.optional(),
});
type Update = z.infer<typeof Update>;

/** Graph's recurrence for a repeat starting on `day` (YYYY-MM-DD). */
function recurrenceOf(repeat: z.infer<typeof Repeat>, day: string, timeZone: string) {
  const date = new Date(`${day}T00:00:00Z`);
  const pattern =
    repeat.every === "day"
      ? { type: "daily" }
      : repeat.every === "week"
        ? { type: "weekly", daysOfWeek: repeat.daysOfWeek ?? [DAYS[date.getUTCDay()]], firstDayOfWeek: "monday" }
        : repeat.every === "month"
          ? { type: "absoluteMonthly", dayOfMonth: date.getUTCDate() }
          : { type: "absoluteYearly", dayOfMonth: date.getUTCDate(), month: date.getUTCMonth() + 1 };
  const range = repeat.until
    ? { type: "endDate", endDate: repeat.until }
    : repeat.count
      ? { type: "numbered", numberOfOccurrences: repeat.count }
      : { type: "noEnd" };
  return { pattern: { ...pattern, interval: repeat.interval }, range: { ...range, startDate: day, recurrenceTimeZone: timeZone } };
}

/** The fields given, as Graph takes them; times need both ends and their time zone. */
function eventOf(e: Omit<Update, "id">) {
  const timed = e.start !== undefined || e.end !== undefined;
  if (timed && (e.start === undefined || e.end === undefined || e.timeZone === undefined)) throw new Refusal("Give `start`, `end` and `timeZone` together.");
  if (e.timeZone !== undefined && !timed) throw new Refusal("Give `start` and `end` with `timeZone`.");
  if (e.repeat && !timed) throw new Refusal("Give `start`, `end` and `timeZone` with `repeat`.");
  let when = {};
  if (e.start !== undefined && e.end !== undefined && e.timeZone !== undefined) {
    const allDay = DATE.test(e.start);
    if (allDay !== DATE.test(e.end)) throw new Refusal("Give `start` and `end` both as dates (an all-day event) or both as times.");
    const at = (v: string) => ({ dateTime: allDay ? `${v}T00:00:00` : v.length === 16 ? `${v}:00` : v, timeZone: e.timeZone });
    const [start, end] = [at(e.start), at(e.end)];
    if (!(end.dateTime > start.dateTime)) throw new Refusal("The end must come after the start.");
    when = { start, end, isAllDay: allDay, ...(e.repeat ? { recurrence: recurrenceOf(e.repeat, e.start.slice(0, 10), e.timeZone) } : {}) };
  }
  return {
    ...(e.subject !== undefined ? { subject: e.subject } : {}),
    ...when,
    ...(e.location !== undefined ? { location: { displayName: e.location } } : {}),
    ...(e.body !== undefined ? { body: { contentType: "text", content: e.body } } : {}),
    ...(e.attendees ? { attendees: e.attendees.map((address) => ({ emailAddress: { address }, type: "required" })) } : {}),
  };
}

const RESPONSES = { accept: "accept", tentative: "tentativelyAccept", decline: "decline" } as const;

/**
 * Changes to the calendar. Each may tell other people (an invitation, an update, a cancellation, an
 * answer to the organizer), so the catalog makes every one ask by default.
 */
function writeActions(server: McpServer, { graph, json }: Graph) {
  const send = (method: string, path: string, body?: unknown) =>
    graph(`${GRAPH_URL}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  server.registerTool(
    "create_event",
    {
      description: "Adds an event to the person's calendar, timed or all-day, once or recurring; attendees given are sent an invitation.",
      inputSchema: nullIsAbsent(Create),
    },
    run(async ({ calendarId, ...e }: z.infer<typeof Create>) => {
      const made = await json<{ id: string }>(`${GRAPH_URL}${calendar(calendarId)}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(eventOf(e)),
      });
      return result({ id: made.id });
    }, "Microsoft didn't confirm: the event may have been created. Check the calendar before creating it again."),
  );
  server.registerTool(
    "update_event",
    {
      description:
        "Changes the fields given of an event, an occurrence alone or a whole series; for a meeting the person organizes, Microsoft sends the attendees the update.",
      // `null` is refused, not left out: it could mean to clear the field.
      inputSchema: Update,
    },
    run(async ({ id, ...e }: Update) => {
      const change = eventOf(e);
      if (e.body !== undefined) {
        // Graph keeps an online meeting's details in its body: replacing it could drop the meeting.
        const current = await json<{ isOnlineMeeting?: boolean }>(`${GRAPH_URL}/events/${segment(id)}?$select=isOnlineMeeting`);
        if (current.isOnlineMeeting)
          throw new Refusal("This event is an online meeting: its text can't be changed here, as that could remove the meeting's link.");
      }
      if (Object.keys(change).length === 0) throw new Refusal("Give at least one field to change.");
      await send("PATCH", `/events/${segment(id)}`, change);
      return result({ id, updated: true });
    }, "Microsoft didn't confirm: the event may have been changed. Check it before changing it again."),
  );
  server.registerTool(
    "delete_event",
    {
      description: "Deletes an event, an occurrence alone or a whole series; for a meeting the person organizes, Microsoft sends the attendees a cancellation.",
      inputSchema: z.strictObject({ id: z.string().min(1).max(500) }),
    },
    run(async ({ id }) => {
      await send("DELETE", `/events/${segment(id)}`);
      return result({ id, deleted: true });
    }, "Microsoft didn't confirm: the event may have been deleted. Check the calendar before deleting it again."),
  );
  server.registerTool(
    "respond_to_event",
    {
      description: "Answers an invitation: accept, tentative or decline, with an optional comment, sent to the organizer unless `sendResponse` is false.",
      inputSchema: nullIsAbsent(
        z.strictObject({
          id: z.string().min(1).max(500).describe("The invitation's event; a series' id answers every occurrence"),
          response: z.enum(["accept", "tentative", "decline"]),
          comment: z.string().max(10_000).optional(),
          sendResponse: z.boolean().default(true),
        }),
      ),
    },
    run(async ({ id, response, comment, sendResponse }) => {
      if (comment && !sendResponse) throw new Refusal("A `comment` goes with the answer: leave it out when `sendResponse` is false.");
      await send("POST", `/events/${segment(id)}/${RESPONSES[response]}`, { ...(comment ? { comment } : {}), sendResponse });
      return result({ id, response });
    }, "Microsoft didn't confirm: the response may have been sent. Check the event before responding again."),
  );
}
