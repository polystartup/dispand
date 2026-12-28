import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { tools } from "../db/schema.ts";
import { storedText } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { InstalledTools } from "./executor.ts";
import { graphCalendarServer } from "./graph-calendar.ts";
import { graphMailServer, MAX_ATTACHMENT_BYTES } from "./graph-mail.ts";
import { createMcpConnector } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { GRAPH_URL, type ProvidedClient } from "./oauth-provider.ts";

// Made-up clients and mailbox: no real Microsoft account is reached.
export const OPERATOR: ProvidedClient = { client_id: "00000000-1111-2222-3333-444444444444", client_secret: "operator-s3cret-value" };
export const OWN = { clientId: "55555555-6666-7777-8888-999999999999", clientSecret: "own-s3cret-value" };
const CLIENTS = new Map([
  [OPERATOR.client_id, OPERATOR.client_secret],
  [OWN.clientId, OWN.clientSecret],
]);
export const AUTHORIZE = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const APP = "https://dispand.test";
/** Bytes that aren't valid UTF-8, as a real file's are: they must reach the agent unchanged. */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff]);
export const LOOKALIKE = "https://graph.microsoft.com.evil.example/v1.0/me";

type Seen = { url: string; method: string; body: string; authorization: string | null; prefer: string | null };

/** Microsoft's identity platform and Graph, answered in process at their real addresses (never reached). */
export function fakeMicrosoft() {
  const seen: Seen[] = [];
  const posted: { path: string; body: unknown }[] = [];
  const codes = new Map<string, string>();
  const access = new Set<string>();
  /** Whether Graph moves an all-day event's midnight into the zone asked (what real Graph does is to be checked). */
  const allDay = { moved: true };
  /** Who is signed in, as Graph says it: by their id with `User.Read`, and by the owner of their calendar. */
  const person = { id: "user-ada", address: "ada@example.com" };
  const refresh = new Map<string, string>();
  /** What becomes of a write Graph took: its answer is lost on the way, never comes, or an error comes instead. */
  let answers: "well" | "lost" | "cut" | "never" | number = "well";
  let n = 0;
  const messages = [
    { id: "m2", subject: "Newer", receivedDateTime: "2026-12-20T10:00:00Z", from: { emailAddress: { name: "Ada", address: "ada@example.com" } } },
    { id: "m1", subject: "Older", receivedDateTime: "2026-12-01T10:00:00Z", from: { emailAddress: { address: "bob@example.com" } } },
  ];
  const attachments = [
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "a1", name: "dot.png", contentType: "image/png", size: 5, isInline: false },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "a2", name: "Forwarded", contentType: null, size: 900, isInline: false },
    {
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: "a3",
      name: "big.bin",
      contentType: "application/octet-stream",
      size: MAX_ATTACHMENT_BYTES + 1,
      isInline: false,
    },
  ];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const body = req.method === "GET" ? "" : await req.clone().text();
    seen.push({ url: req.url, method: req.method, body, authorization: req.headers.get("authorization"), prefer: req.headers.get("prefer") });
    const url = new URL(req.url);
    if (req.url === TOKEN) {
      const form = new URLSearchParams(body);
      const [id, secret] = [form.get("client_id"), form.get("client_secret")];
      if (!id || CLIENTS.get(id) !== secret) return Response.json({ error: "invalid_client", error_description: "AADSTS7000215: bad secret" }, { status: 401 });
      // Microsoft's v2.0 endpoint refuses a resource indicator.
      if (form.has("resource")) return Response.json({ error: "invalid_request" }, { status: 400 });
      const grant = form.get("grant_type") === "authorization_code" ? codes.get(form.get("code") ?? "") : refresh.get(form.get("refresh_token") ?? "");
      if (grant !== id) return Response.json({ error: "invalid_grant", error_description: "AADSTS70000: consent revoked" }, { status: 400 });
      n++;
      const [accessToken, refreshToken] = [`at-${n}`, `rt-${n}`];
      access.add(accessToken);
      refresh.set(refreshToken, id);
      return Response.json({
        token_type: "Bearer",
        scope: "Mail.ReadWrite Mail.Send User.Read",
        expires_in: 3600,
        // The fake's own throwaway tokens (a Semgrep hard-coded-token false positive).
        // nosemgrep
        access_token: accessToken,
        // nosemgrep
        refresh_token: refreshToken,
        id_token: "x.y.z",
      });
    }
    if (url.origin === "https://graph.microsoft.com" && /^\/v1\.0\/me(\/|$)/.test(url.pathname)) {
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!token || !access.has(token))
        return Response.json({ error: { code: "InvalidAuthenticationToken", message: `token ${token} expired` } }, { status: 401 });
      const path = url.pathname.slice("/v1.0/me".length);
      if (path === "") return Response.json({ id: person.id });
      if (path === "/calendar") return Response.json({ id: "c1", owner: { name: "Ada", address: person.address } });
      // Graph failing while it reads an event in its own zone.
      if (req.headers.get("prefer")?.includes("Busy Standard Time")) return new Response(null, { status: 503 });
      // A calendar write Graph fails on, as asked (`answer`).
      if (req.method !== "GET" && typeof answers === "number" && path.startsWith("/events/"))
        return Response.json({ error: { code: "x" } }, { status: answers });
      const calendar = calendarRoute(req.method, path, url.searchParams, body, farReading(req.headers.get("prefer"), allDay.moved));
      if (calendar) {
        if (req.method !== "GET" && calendar.status < 400)
          posted.push({ path: `${req.method} ${path}`, body: body ? (JSON.parse(body) as unknown) : undefined });
        return calendar;
      }
      if (req.method === "POST") {
        const known = ["/messages", "/messages/m1/createReply", "/messages/m1/reply", "/sendMail"];
        if (!known.includes(path)) return Response.json({ error: { code: "ErrorItemNotFound", message: "nope" } }, { status: 404 });
        if (answers !== 429) posted.push({ path, body: JSON.parse(body) as unknown });
        if (answers === "lost") throw new TypeError("fetch failed: other side closed");
        if (answers === "never") return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
        if (answers === "cut") return new Response('{"id":', { status: 201 });
        if (typeof answers === "number") return Response.json({ error: { code: "x" } }, { status: answers });
        return path.endsWith("/reply") || path === "/sendMail"
          ? new Response(null, { status: 202 })
          : Response.json({ id: `draft-${posted.length}` }, { status: 201 });
      }
      if (path === "/messages" && url.searchParams.get("$search") === '"older"') return Response.json({ value: [messages[1]] });
      if (path === "/mailFolders/inbox/messages") {
        if (url.searchParams.get("$skiptoken") === "2") return Response.json({ value: [messages[1]] });
        return Response.json({ value: [messages[0]], "@odata.nextLink": `${GRAPH_URL}/mailFolders/inbox/messages?$skiptoken=2` });
      }
      if (path === "/messages/m1")
        return Response.json({
          ...messages[1],
          isRead: url.searchParams.get("$select")?.includes("isRead"),
          body: { contentType: "text", content: `Hello (${req.headers.get("prefer")})` },
        });
      if (path === "/messages/m1/attachments") return Response.json({ value: attachments });
      const attachment = attachments.find((a) => path === `/messages/m1/attachments/${a.id}`);
      if (attachment) return Response.json(attachment);
      if (path === "/messages/m1/attachments/a1/$value") return new Response(PNG, { headers: { "content-type": "image/png" } });
      // An attachment whose bytes outgrow what its metadata said.
      if (path === "/messages/m1/attachments/a4") return Response.json({ ...attachments[0], id: "a4" });
      if (path === "/messages/m1/attachments/a4/$value") return new Response(new Uint8Array(MAX_ATTACHMENT_BYTES + 1));
      // The message and its attachments are asked for together: both answer alike, or the first answer would win a race.
      const [, , failing] = path.split("/");
      const status = { forbidden: 403, throttled: 429, busy: 503 }[failing ?? ""];
      if (status) return Response.json({ error: { code: "x", message: `secret detail ${token}` } }, { status });
      if (failing === "down") throw new TypeError(`fetch failed: secret detail ${token}`);
      return Response.json({ error: { code: "ErrorItemNotFound", message: `secret detail ${token}` } }, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    fetch,
    seen,
    allDay,
    person,
    posted,
    answer: (how: typeof answers) => (answers = how),
    expire: () => access.clear(),
    revoke: () => (access.clear(), refresh.clear()),
    /** The person's browser at Microsoft: signs in, and comes back with a code for the client asked for. */
    signIn(authorizationUrl: string) {
      const asked = new URL(authorizationUrl);
      const code = `code-${++n}`;
      codes.set(code, asked.searchParams.get("client_id")!);
      return new URLSearchParams({ code, state: asked.searchParams.get("state")!, session_state: "s" });
    },
  };
}

/** A calendar's events as Graph gives them asked for UTC: timed, an occurrence of a series, all-day, free, cancelled. */
export const EVENTS = [
  { id: "e1", type: "singleInstance", subject: "Standup", isAllDay: false, showAs: "busy", start: utc("2026-12-24T08:00"), end: utc("2026-12-24T09:00") },
  {
    id: "e2",
    type: "occurrence",
    seriesMasterId: "s1",
    subject: "Weekly review",
    isAllDay: false,
    showAs: "tentative",
    start: utc("2026-12-24T13:00"),
    end: utc("2026-12-24T14:00"),
    organizer: { emailAddress: { name: "Ada", address: "ada@example.com" } },
    responseStatus: { response: "notResponded" },
  },
  { id: "e3", type: "singleInstance", subject: "Holiday", isAllDay: true, showAs: "oof", start: utc("2026-12-25T00:00"), end: utc("2026-12-26T00:00") },
  { id: "e4", type: "singleInstance", subject: "Focus", isAllDay: false, showAs: "free", start: utc("2026-12-24T10:00"), end: utc("2026-12-24T11:00") },
  {
    id: "e5",
    type: "singleInstance",
    subject: "Called off",
    isAllDay: false,
    isCancelled: true,
    showAs: "busy",
    start: utc("2026-12-24T15:00"),
    end: utc("2026-12-24T16:00"),
  },
];

function utc(wall: string) {
  return { dateTime: `${wall}:00.0000000`, timeZone: "UTC" };
}

/**
 * All-day events far from UTC, each midnight to midnight in its own zone, as Outlook names it: Auckland
 * in summer (UTC+13), Kiritimati (UTC+14), Honolulu (UTC-10, a day behind Kiritimati: their midnights
 * are the same instants) and Paris (an IANA name). With `moved`, Graph gives their midnights moved into
 * the zone asked; without, it gives the midnights whatever the zone asked.
 */
export const FAR = [
  { id: "nz", zone: "New Zealand Standard Time", days: ["2026-12-26", "2026-12-27"], utc: ["2026-12-25T11:00", "2026-12-26T11:00"] },
  { id: "ki", zone: "Line Islands Standard Time", days: ["2026-12-28", "2026-12-29"], utc: ["2026-12-27T10:00", "2026-12-28T10:00"] },
  { id: "hi", zone: "Hawaiian Standard Time", days: ["2026-12-27", "2026-12-28"], utc: ["2026-12-27T10:00", "2026-12-28T10:00"] },
  { id: "fr", zone: "Europe/Paris", days: ["2026-12-30", "2026-12-31"], utc: ["2026-12-29T23:00", "2026-12-30T23:00"] },
];
/** The fake's offsets in December, in hours. */
const OFFSETS: Record<string, number> = {
  UTC: 0,
  "New Zealand Standard Time": 13,
  "Line Islands Standard Time": 14,
  "Hawaiian Standard Time": -10,
  "Europe/Paris": 1,
};

/** The far events as Graph reads them in the zone `prefer` asks, or `undefined` for a zone it refuses. */
function farReading(prefer: string | null, moved: boolean) {
  const asked = /outlook\.timezone="([^"]+)"/.exec(prefer ?? "")?.[1] ?? "UTC";
  const offset = OFFSETS[asked];
  if (offset === undefined) return undefined;
  const wall = (utc: string) => new Date(Date.parse(`${utc}Z`) + offset * 3600_000).toISOString().slice(0, 16);
  return FAR.map((e) => {
    const [start, end] = moved ? e.utc.map(wall) : e.days.map((d) => `${d}T00:00`);
    const at = (w: string) => ({ dateTime: `${w}:00.0000000`, timeZone: asked });
    return { id: e.id, type: "singleInstance", subject: e.id, isAllDay: true, showAs: "oof", originalStartTimeZone: e.zone, start: at(start!), end: at(end!) };
  });
}

/** Graph's calendar, or `undefined` for a path it doesn't hold. */
function calendarRoute(method: string, path: string, params: URLSearchParams, body: string, far: ReturnType<typeof farReading>): Response | undefined {
  if (!far) return Response.json({ error: { code: "ErrorInvalidTimeZone", message: "secret detail" } }, { status: 400 });
  if (!/^\/(calendars?|calendarView|events)\b/.test(path)) return undefined;
  const gone = () => Response.json({ error: { code: "ErrorItemNotFound", message: "secret detail" } }, { status: 404 });
  if (method === "GET") {
    if (path === "/calendars")
      return Response.json({
        value: [{ id: "c1", name: "Calendar", isDefaultCalendar: true, canEdit: true, owner: { name: "Me", address: "me@example.com" } }],
      });
    if (path === "/calendarView")
      return params.get("$skiptoken") === "2"
        ? Response.json({ value: EVENTS.slice(2) })
        : Response.json({ value: EVENTS.slice(0, 2), "@odata.nextLink": `${GRAPH_URL}/calendarView?$skiptoken=2` });
    if (path === "/calendars/c2/calendarView") return Response.json({ value: [] });
    if (path === "/calendars/far/calendarView") return Response.json({ value: far });
    const one = far.find((e) => path === `/events/${e.id}`);
    if (one) return Response.json(one);
    // An all-day event whose zone Graph won't read it in.
    if (path === "/events/odd") return Response.json({ ...far[0], id: "odd", originalStartTimeZone: "Odd Standard Time" });
    if (path === "/events/busy") return Response.json({ ...far[0], id: "busy", originalStartTimeZone: "Busy Standard Time" });
    if (path === "/events/e1") return Response.json({ id: "e1", isOnlineMeeting: false });
    if (path === "/events/e2")
      return Response.json({
        isOnlineMeeting: true,
        ...EVENTS[1],
        attendees: [{ emailAddress: { address: "me@example.com" }, type: "required", status: { response: "none" } }],
        body: { contentType: "text", content: "Agenda" },
        recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["thursday"] }, range: { type: "noEnd", startDate: "2026-12-03" } },
        onlineMeeting: { joinUrl: "https://teams.example.com/join/1" },
      });
    return gone();
  }
  if (method === "POST" && (path === "/events" || path === "/calendars/c1/events"))
    return Response.json({ id: "new-1", ...(JSON.parse(body) as object) }, { status: 201 });
  if (method === "PATCH" && path === "/events/e1") return Response.json({ ...EVENTS[0], ...(JSON.parse(body) as object) });
  if (method === "DELETE" && path === "/events/e1") return new Response(null, { status: 204 });
  if (method === "POST" && /^\/events\/e2\/(accept|tentativelyAccept|decline)$/.test(path)) return new Response(null, { status: 202 });
  return gone();
}

export type Microsoft = ReturnType<typeof fakeMicrosoft>;

const connector = (ms: Microsoft, client: ProvidedClient | null = OPERATOR) =>
  createMcpConnector({
    appUrl: APP,
    fetch: ms.fetch,
    inProcess: [graphMailServer(), graphCalendarServer()],
    ...(client ? { providedClients: { microsoft: client } } : {}),
  });

/** A catalog entry of Microsoft's installed in a new workspace, against a new fake Microsoft. */
export async function setup(client: ProvidedClient | null = OPERATOR, catalogId = "microsoft-mail") {
  const ms = fakeMicrosoft();
  const ctx = { ...(await ownerContext()), tools: connector(ms, client) };
  const installed = await call(router.tools.installFromCatalog, { catalogId, settings: {} }, { context: ctx });
  if (!("tool" in installed)) throw new Error("expected a tool");
  return { ms, ctx, id: installed.tool.id, view: installed.tool };
}

export type Setup = Awaited<ReturnType<typeof setup>>;

export const row = async ({ ctx, id }: Pick<Setup, "ctx" | "id">) => (await ctx.db.select().from(tools).where(eq(tools.id, id)))[0]!;

export async function connect(s: Setup, client?: typeof OWN) {
  const { url } = await call(router.tools.authorize, { id: s.id, ...(client ? { client } : {}) }, { context: s.ctx });
  return { url: new URL(url), done: await finishToolAuthorization(s.ctx, s.ctx.ownerId, s.ms.signIn(url)) };
}

/** A call that reached the server; its result may still be the server's refusal (`isError`). */
export async function callAction(s: Setup, action: string, args: Record<string, unknown>) {
  const called = await new InstalledTools(s.ctx.db, s.ctx.secrets, s.ctx.tools).call(await row(s), { runId: "run_none", agentId: null }, action, args, {
    signal: new AbortController().signal,
  });
  if (!called.ok) throw new Error(JSON.stringify(storedText(called.error)));
  return called;
}

/** Where a secret went: the address of every request that carried it. */
export const carried = (ms: Microsoft, secret: string) => ms.seen.filter((r) => r.body.includes(secret) || r.authorization?.includes(secret)).map((r) => r.url);
