import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { router } from "../rpc/router.ts";
import { CATALOG, defaultUnasked } from "./catalog.ts";
import { freeTime, instantOf, REREADS, wallTime } from "./graph-calendar.ts";
import { fixedDiscovery, GRAPH_URL, MICROSOFT_ISSUER, providedKind } from "./oauth-provider.ts";
import { AUTHORIZE, callAction, carried, connect, FAR, OPERATOR, row, setup, TOKEN } from "./test-support-microsoft.ts";

const calendarSetup = () => setup(OPERATOR, "microsoft-calendar");
type Setup = Awaited<ReturnType<typeof calendarSetup>>;
const structured = async (s: Setup, action: string, args: Record<string, unknown>) => (await callAction(s, action, args)).result.structured;
const said = async (s: Setup, action: string, args: Record<string, unknown>) =>
  (await callAction(s, action, args)).result as { isError: boolean; text: string };

test("the calendar is its own entry: its own sign-in asks for the calendar alone, and the mail's never asks for it", async () => {
  const entry = (id: string) => CATALOG.find((e) => e.id === id) as Extract<(typeof CATALOG)[number], { kind: "http" }>;
  expect(entry("microsoft-calendar").oauth?.scopes).toEqual(["Calendars.ReadWrite", "offline_access"]);
  expect(entry("microsoft-mail").oauth?.scopes.some((s) => s.startsWith("Calendars."))).toBe(false);
  expect(providedKind({ catalogId: "microsoft-calendar", url: GRAPH_URL })).toBe("microsoft-calendar");
  expect(fixedDiscovery({ catalogId: "microsoft-calendar", url: GRAPH_URL })?.authorizationServerUrl).toBe(MICROSOFT_ISSUER);
  expect(fixedDiscovery({ catalogId: "microsoft-calendar", url: `${GRAPH_URL}/` })).toBeUndefined();

  const s = await calendarSetup();
  expect(s.view).toMatchObject({ providedClient: true, auth: "oauth" });
  const { url, done } = await connect(s);
  expect(url.origin + url.pathname).toBe(AUTHORIZE);
  expect(url.searchParams.get("scope")).toBe("Calendars.ReadWrite offline_access");
  expect(done.ok).toBe(true);
  const tool = await row(s);
  expect(tool.actions.map((a) => a.name)).toEqual([
    "list_calendars",
    "list_events",
    "get_event",
    "find_free_time",
    "create_event",
    "update_event",
    "delete_event",
    "respond_to_event",
  ]);
  // Reads run unasked; whatever writes or tells other people asks.
  expect(defaultUnasked(tool)).toEqual(["list_calendars", "list_events", "get_event", "find_free_time"]);
  expect(await structured(s, "list_calendars", {})).toEqual({
    calendars: [{ id: "c1", name: "Calendar", default: true, canEdit: true, owner: "Me <me@example.com>" }],
  });
  expect(carried(s.ms, OPERATOR.client_secret)).toEqual([TOKEN]);
  expect(s.ms.seen.filter((r) => r.authorization?.startsWith("Bearer")).every((r) => r.url.startsWith(`${GRAPH_URL}/`))).toBe(true);
});

test("events of a range: every occurrence, all pages, times in the zone asked, all-day events as their dates", async () => {
  const s = await calendarSetup();
  await connect(s);
  const range = { start: "2026-12-24T00:00:00+01:00", end: "2026-12-27T00:00:00+01:00" };
  const first = await structured(s, "list_events", { ...range, timeZone: "Europe/Paris" });
  const asked = new URL(s.ms.seen.at(-1)!.url);
  expect(asked.pathname).toBe("/v1.0/me/calendarView");
  expect(Object.fromEntries(asked.searchParams)).toMatchObject({
    startDateTime: "2026-12-23T23:00:00.000Z",
    endDateTime: "2026-12-26T23:00:00.000Z",
    $orderby: "start/dateTime",
  });
  expect(s.ms.seen.at(-1)!.prefer).toBe('outlook.timezone="UTC"');
  expect(first).toMatchObject({
    timeZone: "Europe/Paris",
    events: [
      { id: "e1", start: "2026-12-24T09:00:00", end: "2026-12-24T10:00:00", allDay: false, showAs: "busy" },
      { id: "e2", seriesId: "s1", kind: "occurrence", organizer: "Ada <ada@example.com>", myResponse: "notResponded" },
    ],
  });
  const second = await structured(s, "list_events", { ...range, pageToken: first?.next });
  expect(second?.events).toEqual([
    expect.objectContaining({ id: "e3", start: "2026-12-25", end: "2026-12-26", allDay: true }),
    expect.objectContaining({ id: "e4" }),
    expect.objectContaining({ id: "e5", cancelled: true }),
  ]);
  expect(await structured(s, "list_events", { ...range, calendarId: "c2" })).toMatchObject({ events: [] });
  const event = await structured(s, "get_event", { id: "e2", timeZone: "America/New_York" });
  expect(event).toMatchObject({
    start: "2026-12-24T08:00:00",
    attendees: [{ who: "me@example.com", type: "required", response: "none" }],
    body: "Agenda",
    recurrence: { pattern: { type: "weekly" } },
    joinUrl: "https://teams.example.com/join/1",
  });
  expect(s.ms.seen.at(-1)!.prefer).toBe('outlook.timezone="UTC", outlook.body-content-type="text"');
});

test("free time: busy and tentative events and all-day absences take the time, free and cancelled ones don't", async () => {
  const s = await calendarSetup();
  await connect(s);
  const free = await structured(s, "find_free_time", { start: "2026-12-24T08:00:00Z", end: "2026-12-26T00:00:00Z", minutes: 60 });
  expect(free).toEqual({
    timeZone: "UTC",
    free: [
      { start: "2026-12-24T09:00:00", end: "2026-12-24T13:00:00" },
      { start: "2026-12-24T14:00:00", end: "2026-12-25T00:00:00" },
    ],
  });
  expect(await said(s, "find_free_time", { start: "2026-12-24T08:00:00Z", end: "2026-12-24T08:00:00Z" })).toMatchObject({ isError: true });
  expect(await said(s, "find_free_time", { start: "2026-01-01T00:00:00Z", end: "2026-06-01T00:00:00Z" })).toMatchObject({
    isError: true,
    text: "Look at 62 days at most.",
  });
});

test("writes: timed, all-day and recurring events in their time zone, a change, a deletion and an answer, each as Graph takes it", async () => {
  const s = await calendarSetup();
  await connect(s);
  expect(
    await structured(s, "create_event", {
      subject: "Lunch",
      start: "2026-12-28T12:00",
      end: "2026-12-28T13:00",
      timeZone: "Europe/Paris",
      location: "Cafe",
      attendees: ["ada@example.com"],
    }),
  ).toEqual({ id: "new-1" });
  await callAction(s, "create_event", { subject: "Off", start: "2026-12-31", end: "2027-01-02", timeZone: "Europe/Paris", calendarId: "c1" });
  await callAction(s, "create_event", {
    subject: "1:1",
    start: "2027-01-05T10:00",
    end: "2027-01-05T10:30",
    timeZone: "Europe/Paris",
    repeat: { every: "week", interval: 2, count: 10 },
  });
  await callAction(s, "update_event", {
    id: "e1",
    subject: "Standup (moved)",
    start: "2026-12-24T09:30",
    end: "2026-12-24T10:00",
    timeZone: "UTC",
    body: "Notes",
  });
  expect(await structured(s, "delete_event", { id: "e1" })).toEqual({ id: "e1", deleted: true });
  await callAction(s, "respond_to_event", { id: "e2", response: "tentative", comment: "Maybe late" });
  await callAction(s, "respond_to_event", { id: "e2", response: "decline", sendResponse: false });
  const paris = (dateTime: string) => ({ dateTime, timeZone: "Europe/Paris" });
  expect(s.ms.posted).toEqual([
    {
      path: "POST /events",
      body: {
        subject: "Lunch",
        start: paris("2026-12-28T12:00:00"),
        end: paris("2026-12-28T13:00:00"),
        isAllDay: false,
        location: { displayName: "Cafe" },
        attendees: [{ emailAddress: { address: "ada@example.com" }, type: "required" }],
      },
    },
    {
      path: "POST /calendars/c1/events",
      body: { subject: "Off", start: paris("2026-12-31T00:00:00"), end: paris("2027-01-02T00:00:00"), isAllDay: true },
    },
    {
      path: "POST /events",
      body: {
        subject: "1:1",
        start: paris("2027-01-05T10:00:00"),
        end: paris("2027-01-05T10:30:00"),
        isAllDay: false,
        recurrence: {
          pattern: { type: "weekly", daysOfWeek: ["tuesday"], firstDayOfWeek: "monday", interval: 2 },
          range: { type: "numbered", numberOfOccurrences: 10, startDate: "2027-01-05", recurrenceTimeZone: "Europe/Paris" },
        },
      },
    },
    {
      path: "PATCH /events/e1",
      body: {
        subject: "Standup (moved)",
        start: { dateTime: "2026-12-24T09:30:00", timeZone: "UTC" },
        end: { dateTime: "2026-12-24T10:00:00", timeZone: "UTC" },
        isAllDay: false,
        body: { contentType: "text", content: "Notes" },
      },
    },
    { path: "DELETE /events/e1", body: undefined },
    { path: "POST /events/e2/tentativelyAccept", body: { comment: "Maybe late", sendResponse: true } },
    { path: "POST /events/e2/decline", body: { sendResponse: false } },
  ]);
});

test("a malformed event is refused before Graph is asked, and Graph's refusals in fixed words", async () => {
  const s = await calendarSetup();
  await connect(s);
  const before = s.ms.seen.length;
  const event = { subject: "X", timeZone: "Europe/Paris" };
  for (const [args, text] of [
    [{ ...event, start: "2026-12-28", end: "2026-12-28T10:00" }, /both as dates/],
    [{ ...event, start: "2026-12-28T10:00", end: "2026-12-28T09:00" }, /end must come after/],
    [{ ...event, start: "2026-12-28T10:00+01:00", end: "2026-12-28T11:00" }, /./],
    [{ ...event, start: "2026-12-28T10:00", end: "2026-12-28T11:00", timeZone: "Mars/Olympus" }, /./],
    [{ ...event, start: "2026-12-28T10:00", end: "2026-12-28T11:00", attendees: ["not an address"] }, /./],
  ] as const)
    expect(await said(s, "create_event", args)).toMatchObject({ isError: true, text: expect.stringMatching(text) });
  expect(await said(s, "update_event", { id: "e1", start: "2026-12-28T10:00" })).toMatchObject({ text: "Give `start`, `end` and `timeZone` together." });
  expect(await said(s, "update_event", { id: "e1" })).toMatchObject({ text: "Give at least one field to change." });
  expect(s.ms.seen.length).toBe(before);
  expect(await said(s, "get_event", { id: "gone" })).toMatchObject({ isError: true, text: "Not found in this calendar." });
  expect(await said(s, "delete_event", { id: "gone" })).toMatchObject({ isError: true, text: "Not found in this calendar." });
  expect(await said(s, "list_events", { start: "2026-12-24T00:00:00Z", end: "2026-12-25T00:00:00Z", pageToken: "https://evil.example/x" })).toMatchObject({
    isError: true,
    text: "That page token isn't one of this calendar's.",
  });
  // A page token of another listing, or one leaving the address once parsed, isn't read through this one.
  for (const pageToken of [`${GRAPH_URL}/calendars/x\\..\\..\\..\\beta/me/events?a=1`, `${GRAPH_URL}/calendars/a#/calendarView?x`])
    expect(await said(s, "list_events", { start: "2026-12-24T00:00:00Z", end: "2026-12-25T00:00:00Z", pageToken })).toMatchObject({ isError: true });
  // A page token of another listing isn't read through this one.
  expect(await said(s, "list_calendars", { pageToken: `${GRAPH_URL}/calendarView?$skiptoken=2` })).toMatchObject({ isError: true });
  expect(
    await said(s, "list_events", { start: "2026-12-24T00:00:00Z", end: "2026-12-25T00:00:00Z", pageToken: `${GRAPH_URL}/calendars?$skip=1` }),
  ).toMatchObject({
    isError: true,
  });
  expect(
    await said(s, "create_event", { ...event, start: "2026-12-28T10:00", end: "2026-12-28T11:00", repeat: { every: "day", count: 3, until: "2027-12-28" } }),
  ).toMatchObject({ isError: true });
  // An online meeting's text holds its link: it isn't replaced.
  expect(await said(s, "update_event", { id: "e2", body: "New agenda" })).toMatchObject({ isError: true, text: expect.stringMatching(/online meeting/) });
  expect(s.ms.posted).toEqual([]);
});

test("a change or deletion Graph may have taken without an answer says so and where to look, never to try again", async () => {
  const s = await calendarSetup();
  await connect(s);
  s.ms.answer(503);
  expect(await said(s, "update_event", { id: "e1", subject: "Moved" })).toEqual({
    isError: true,
    unanswered: true,
    text: "Microsoft didn't confirm: the event may have been changed. Check it before changing it again.",
  });
  s.ms.answer(503);
  expect(await said(s, "delete_event", { id: "e1" })).toMatchObject({ unanswered: true, text: expect.stringContaining("Check the calendar") });
});

test("a look-alike address gets neither the install's client nor the in-process server", async () => {
  const s = await calendarSetup();
  await call(router.tools.update, { id: s.id, url: "https://graph.microsoft.com.evil.example/v1.0/me" }, { context: s.ctx });
  expect(await call(router.tools.get, { id: s.id }, { context: s.ctx })).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow();
  expect(carried(s.ms, OPERATOR.client_secret)).toEqual([]);
});

test.each([true, false])(
  "all-day events far from UTC keep their own dates (Graph moving their midnight: %s), and take their own days in free time",
  async (moved) => {
    const s = await calendarSetup();
    await connect(s);
    s.ms.allDay.moved = moved;
    const range = { start: "2026-12-25T00:00:00Z", end: "2026-12-31T00:00:00Z", calendarId: "far" };
    const listed = await structured(s, "list_events", { ...range, timeZone: "Pacific/Auckland" });
    expect(listed?.events).toEqual(FAR.map((e) => expect.objectContaining({ id: e.id, allDay: true, start: e.days[0], end: e.days[1] })));
    expect(await structured(s, "get_event", { id: "ki" })).toMatchObject({ start: "2026-12-28", end: "2026-12-29" });
    // Read again in their own zone, once per zone and for 3 zones at most, only when Graph moved the midnights;
    // Paris, the fourth, is near enough UTC for its nearest day.
    const rereads = s.ms.seen.filter((r) => r.prefer && !r.prefer.includes('"UTC"')).map((r) => r.prefer);
    expect(rereads).toEqual(
      moved ? [...FAR.slice(0, REREADS).map((e) => `outlook.timezone="${e.zone}"`), 'outlook.timezone="Line Islands Standard Time"'] : [],
    );
    // A zone Graph won't read the event in leaves the call answered, with the nearest day.
    expect(await said(s, "get_event", { id: "odd" })).toMatchObject({ isError: false });
    // Graph busy then is said, not hidden behind a guessed date.
    if (moved) expect(await said(s, "get_event", { id: "busy" })).toMatchObject({ isError: true, text: expect.stringMatching(/^Microsoft is busy/) });
    // A Windows zone name, a midnight Graph didn't move: placed in the zone the agent names; moved, Graph's reading is the instants.
    expect(
      await structured(s, "find_free_time", { start: "2026-12-25T12:00:00Z", end: "2026-12-25T18:00:00Z", calendarId: "far", timeZone: "Pacific/Auckland" }),
    ).toMatchObject({ free: [] });

    // Midnight to midnight in Paris whether Graph moved it or not: its zone is an IANA name.
    const paris = await structured(s, "find_free_time", { start: "2026-12-29T12:00:00Z", end: "2026-12-31T12:00:00Z", calendarId: "far", minutes: 60 });
    expect(paris?.free).toEqual([
      { start: "2026-12-29T12:00:00", end: "2026-12-29T23:00:00" },
      { start: "2026-12-30T23:00:00", end: "2026-12-31T12:00:00" },
    ]);
    if (!moved) return;
    // Graph's UTC reading is the real instants: an afternoon of the Auckland holiday is busy, though it is the 26th in UTC.
    expect(await structured(s, "find_free_time", { start: "2026-12-26T00:00:00Z", end: "2026-12-26T07:00:00Z", calendarId: "far" })).toMatchObject({
      free: [],
    });
    expect((await structured(s, "find_free_time", { ...range, minutes: 60 }))?.free).toEqual([
      { start: "2026-12-25T00:00:00", end: "2026-12-25T11:00:00" },
      { start: "2026-12-26T11:00:00", end: "2026-12-27T10:00:00" },
      { start: "2026-12-28T10:00:00", end: "2026-12-29T23:00:00" },
      { start: "2026-12-30T23:00:00", end: "2026-12-31T00:00:00" },
    ]);
  },
);

test("wall times and instants across a time zone's change of offset; free stretches around overlapping busy ones", () => {
  expect(wallTime(Date.parse("2026-07-01T10:00:00Z"), "Europe/Paris")).toBe("2026-07-01T12:00:00");
  expect(instantOf("2026-03-29T03:30:00", "Europe/Paris")).toBe(Date.parse("2026-03-29T01:30:00Z"));
  expect(instantOf("2026-12-24T00:00:00", "America/New_York")).toBe(Date.parse("2026-12-24T05:00:00Z"));
  expect(
    freeTime(
      [
        [30, 50],
        [10, 40],
        [80, 120],
      ],
      0,
      100,
      10,
    ),
  ).toEqual([
    [0, 10],
    [50, 80],
  ]);
  expect(freeTime([], 0, 100, 200)).toEqual([]);
});
