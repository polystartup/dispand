import { expect, test } from "vitest";
import { callAction, connect, OPERATOR, row, type Setup, setup } from "./test-support-microsoft.ts";

// What a person approves is what a built-in tool does: a field it can't use is refused by name, never dropped.
// The mailbox reached by IMAP has the same walk in `mail/imap.test.ts`.

type Args = Record<string, unknown>;
type Schema = { type?: string; properties?: Record<string, Schema>; additionalProperties?: unknown };

const REPLY = { replyToMessageId: "m1", to: ["ada@example.com"], cc: ["bob@example.com"], body: "Hello" };
const NEW = { to: ["ada@example.com"], cc: ["bob@example.com"], subject: "Hi", body: "Hello" };
const EVENT = { subject: "Lunch", start: "2026-12-28T12:00", end: "2026-12-28T13:00", timeZone: "Europe/Paris" };
const MORE = { ...EVENT, location: "Cafe", body: "Notes", attendees: ["ada@example.com"] };
const WEEKLY = { every: "week", interval: 2, daysOfWeek: ["monday", "friday"] };

/** Calls each write action takes, no field holding its default; together they give every field the action lists. */
const WRITES: Record<string, Record<string, Args[]>> = {
  "microsoft-mail": {
    create_draft: [NEW, REPLY],
    send_message: [NEW, { ...REPLY, subject: "Re: Older" }],
  },
  "microsoft-calendar": {
    create_event: [
      { ...MORE, calendarId: "c1", repeat: { ...WEEKLY, count: 3 } },
      { ...EVENT, repeat: { ...WEEKLY, until: "2027-06-01" } },
    ],
    update_event: [
      { ...MORE, id: "e1", repeat: { ...WEEKLY, count: 3 } },
      { ...EVENT, id: "e1", repeat: { ...WEEKLY, until: "2027-06-01" } },
    ],
    delete_event: [{ id: "e1" }],
    respond_to_event: [
      { id: "e2", response: "accept", comment: "Maybe late" },
      { id: "e2", response: "decline", sendResponse: false },
    ],
  },
};

const isObject = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v);
/** Every object among the arguments, by its path, the whole first. */
const objects = (args: Args, path: string[] = []): string[][] => [
  path,
  ...Object.entries(args).flatMap(([key, value]) => (isObject(value) ? objects(value, [...path, key]) : [])),
];
/** The arguments with the object at `path` changed. */
const changed = (args: Args, [key, ...rest]: string[], change: (at: Args) => Args): Args =>
  key === undefined ? change(args) : { ...args, [key]: changed(args[key] as Args, rest, change) };
const at = (args: Args, path: string[]) => path.reduce((value, key) => value[key] as Args, args);
const schemaAt = (schema: Schema, path: string[]) => path.reduce((s, key) => s.properties![key]!, schema);

/** What a call came to: what Microsoft was asked to write, or the refusal's words. */
async function outcome(s: Setup, action: string, args: Args) {
  s.ms.posted.length = 0;
  const { result } = await callAction(s, action, args);
  return { refused: result.isError ? result.text : null, posted: structuredClone(s.ms.posted) };
}

test.each(Object.keys(WRITES))("%s: every field of every write reaches Microsoft, and one it doesn't have is refused by name", async (catalogId) => {
  const s = await setup(OPERATOR, catalogId);
  await connect(s);
  const { actions } = await row(s);
  const writes = actions.filter((a) => !a.readOnly);
  expect(Object.keys(WRITES[catalogId]!)).toEqual(writes.map((a) => a.name));
  for (const { name, inputSchema } of writes) {
    const examples = WRITES[catalogId]![name]!;
    const given = new Map<string, Set<string>>();
    for (const args of examples) {
      const whole = await outcome(s, name, args);
      expect(whole, name).toMatchObject({ refused: null, posted: [{}] });
      for (const path of objects(args)) {
        const fields = given.get(path.join(".")) ?? new Set();
        given.set(path.join("."), fields);
        for (const field of Object.keys(at(args, path))) {
          fields.add(field);
          const without = await outcome(
            s,
            name,
            changed(args, path, (o) => Object.fromEntries(Object.entries(o).filter(([key]) => key !== field))),
          );
          expect(without, `${name}: ${[...path, field].join(".")} changes nothing`).not.toEqual(whole);
        }
        const extra = await outcome(
          s,
          name,
          changed(args, path, (o) => ({ ...o, notAField: "x" })),
        );
        expect(extra, name).toEqual({ refused: expect.stringContaining("notAField"), posted: [] });
      }
    }
    // A field added to the action is added to its examples.
    for (const [path, fields] of given)
      expect([...fields].sort(), `${name} ${path}`).toEqual(Object.keys(schemaAt(inputSchema as Schema, path ? path.split(".") : []).properties ?? {}).sort());
  }
});

test("a read refuses by name a field it doesn't have, rather than answer as if it had used it", async () => {
  for (const catalogId of Object.keys(WRITES)) {
    const s = await setup(OPERATOR, catalogId);
    await connect(s);
    const reads = (await row(s)).actions.filter((a) => a.readOnly);
    expect(reads.length).toBeGreaterThan(0);
    for (const { name } of reads) expect(await outcome(s, name, { notAField: "x" }), name).toMatchObject({ refused: expect.stringContaining("notAField") });
  }
});

test("a field that means nothing beside the others is refused by name before Microsoft is asked", async () => {
  const cases: [string, string, Args, string][] = [
    // Microsoft keeps the original's subject on a draft reply.
    ["microsoft-mail", "create_draft", { ...REPLY, subject: "Another" }, "subject"],
    ["microsoft-calendar", "create_event", { ...EVENT, repeat: { every: "day", daysOfWeek: ["monday"] } }, "daysOfWeek"],
    ["microsoft-calendar", "update_event", { id: "e1", subject: "Moved", timeZone: "Europe/Paris" }, "timeZone"],
    ["microsoft-calendar", "respond_to_event", { id: "e2", response: "decline", comment: "Sorry", sendResponse: false }, "comment"],
  ];
  for (const [catalogId, action, args, field] of cases) {
    const s = await setup(OPERATOR, catalogId);
    await connect(s);
    const before = s.ms.seen.length;
    expect(await outcome(s, action, args), action).toEqual({ refused: expect.stringContaining(field), posted: [] });
    expect(s.ms.seen.length).toBe(before);
  }
});
