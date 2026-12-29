import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { GONE, isHistory, isObject, type Kind, kindOf, KINDS, PREFIX } from "../archive/format.ts";
import { LATER } from "../archive/history.ts";
import { IDS, SIGNED } from "../archive/ids.ts";
import { Numbers, numberOf } from "../archive/numbers.ts";
import { type Repair, unopened } from "../archive/repairs.ts";
import { HELD_KINDS, SETUP, type SetupRecord } from "../archive/setup.ts";
import type { Model } from "../archive/write.ts";
import * as db from "../db/schema.ts";
import { type Apart, type Authored, signInAad } from "../imports/held.ts";
import { NEW_IDS } from "../imports/ids.ts";
import { again, all, type Raw, rowsOf } from "./cursor.ts";
import type { Names } from "./names.ts";
import { numberedIn, openedOr, type SetupRows } from "./setup.ts";
import { type Source, within } from "./scope.ts";

// What an import keeps for whoever hasn't accepted their invitation yet (`imports/held.ts`), as records like any other: the next import
// gives it back at once, or holds it again. A held record is the archive's with this install's ids, so it is read the other way: each id is
// the archive's again. The workspace went on meanwhile: what a record names may be gone, which does here what its deletion does to a row.

const { heldRecords } = db;
const SCHEMAS: Partial<Record<Kind, z.ZodType>> = { ...SETUP, ...LATER };
type Row = Raw<typeof heldRecords>;
type Held = Record<string, unknown> & { id: string };

const rowsIn = ({ tx, workspaceId }: Source, kind: string) =>
  rowsOf(tx, heldRecords, { where: and(eq(heldRecords.workspaceId, workspaceId), eq(heldRecords.kind, kind)), order: [heldRecords.position] });

/** Someone who hasn't accepted yet. `account`: theirs here, if the workspace names it already: the two are one person, as an address is one's. */
type Waiting = Pick<Row, "personId" | "email" | "name" | "since"> & { account: string | undefined };

/** Numbers whoever the workspace holds something for, after `people`, who have an account here. */
export async function numberWaiting(at: Source, names: Names, people: SetupRows["people"]): Promise<Waiting[]> {
  const accounts = new Map(people.map((p) => [p.email.toLowerCase(), p.id]));
  const waiting: Waiting[] = [];
  for await (const { personId, email, name, since, record } of rowsIn(at, "person")) {
    const { userId } = record as Apart["person"];
    const account = userId ?? accounts.get(email);
    if (account) names.same(personId, account);
    else names.add("people", personId);
    if (!userId) waiting.push({ personId, email, name, since, account });
  }
  return waiting;
}

/** What a held record hangs on: without it, it is gone too. */
const NEEDS: { [K in Kind]?: string[] } = {
  ...{ items: ["triggerId"], jobs: ["workflowId"], steps: ["jobId"], messages: ["jobId"], artifacts: ["jobId", "messageId"], reads: ["conversationId"] },
  limits: ["jobId"],
  ...{
    queued: ["jobId", "stepId"],
    sessions: ["stepId"],
    transcript: ["sessionId"],
    questions: ["jobId"],
    proposals: ["jobId"],
    setupSteps: ["jobId"],
    toolEffects: ["jobId"],
    helpers: ["jobId"],
  },
  ...{ eventFires: ["triggerId", "eventId"], notes: ["jobId"], privateMemories: ["agentId"], revisions: ["memoryId"], pins: ["pageId"] },
  ...{ widgets: ["pageId", "workflowId", "triggerId", "tableId"], enrollments: ["runnerId"], personalGrants: ["stepId", "runnerId"] },
};
/** A thing may be of another kind than it was as it was loaded. */
const BECAME: { [K in Kind]?: Kind[] } = { changes: ["changes", "events"], workflows: ["workflows", "deletedWorkflows"], budgets: ["budgets", "endedBudgets"] };
/** When whoever loaded the archive may have written a place themselves since (`imports/join.ts`). */
const WRITTEN: Record<string, string> = { "tools signedInById": "signedInAt", "triggers changedById": "updatedAt", "triggers heldById": "heldAt" };

/** What someone made names them where it still names whom the import put there. */
class Places {
  readonly #names: Names;
  readonly #whose: { person: string; by: string | null; since: string }[] = [];
  /** By the kind and the place: of each thing, by its number or by its key, who is there. As many as a workspace has rows: outside the heap. */
  readonly #things = new Map<Kind, Map<string, Numbers>>();
  readonly #keyed = new Map<string, number>();
  /** The lists that have someone again, by the thing whose list it is. */
  readonly #lists = new Map<string, string[]>();
  constructor(names: Names) {
    this.#names = names;
  }

  #number(id: string, at: string, value: number): void {
    const kind = kindOf(id)!;
    const places = this.#things.get(kind) ?? new Map<string, Numbers>();
    this.#things.set(kind, places);
    const numbers = places.get(at) ?? new Numbers();
    places.set(at, numbers);
    numbers.add(numberOf(id), value);
  }
  /** `id` is of a Job that was held. */
  job(kinds: Kind | Kind[], id: string, jobId: string): void {
    const [thing, job] = [this.#names.find(kinds, id), this.#names.find("jobs", jobId)];
    if (thing && job) this.#number(thing, "jobId", numberOf(job));
  }
  add({ kind, at, ids, by }: Authored, { personId, since }: Pick<Row, "personId" | "since">): void {
    const { find, its } = this.#names;
    const person = find("people", personId);
    if (!person) return;
    const whose = this.#whose.push({ person, by: its("people", by), since }) - 1;
    for (const id of ids) {
      const [first, rest] = [id.split(" ")[0]!, id.slice(id.indexOf(" ") + 1)];
      if (at === "jobId") this.job(kind, first, rest);
      else if (kind === "settings") this.#keyed.set(`${kind} ${at}`, whose);
      else if (id.includes(" ")) this.#keyed.set(`${kind} ${find(["workflows", "deletedWorkflows", "pages", "harnesses"], first)} ${rest}`, whose);
      else {
        const thing = find(BECAME[kind] ?? kind, id);
        if (thing && at.endsWith("[]")) this.#lists.set(thing, [...(this.#lists.get(thing) ?? []), person]);
        else if (thing) this.#number(thing, at, whose);
      }
    }
  }

  #put(record: Record<string, unknown>, at: string, whose: number | undefined, written?: unknown): void {
    if (whose === undefined) return;
    const { person, by, since } = this.#whose[whose]!;
    const now = record[at] as string | null;
    if ((now === null || now === by) && !(written && Date.parse(written as string) > Date.parse(since))) record[at] = person;
  }
  /** Says whose a record is, which it changes. */
  restore(kind: Kind, record: Held): void {
    for (const [at, numbers] of this.#things.get(kind) ?? []) {
      const value = numbers.get(numberOf(record.id));
      if (at !== "jobId") this.#put(record, at, value, record[WRITTEN[`${kind} ${at}`]!]);
      else if (value !== undefined) record.jobId ??= `${PREFIX.jobs}${value}`;
    }
    if (this.#keyed.size > 0) {
      const { id, version, workflowId, harnessId, model } = record as Record<string, string | number>;
      if (kind === "settings") {
        this.#put(record, "releaseNotesById", this.#keyed.get("settings releaseNotesById"));
        this.#put(record, "automationsHeldById", this.#keyed.get("settings automationsHeldById"), record.automationsHeldAt);
      }
      if (kind === "workflows") this.#put(record, "savedById", this.#keyed.get(`versions ${id} ${version}`));
      if (kind === "versions") this.#put(record, "savedById", this.#keyed.get(`versions ${workflowId} ${version}`));
      if (kind === "prices") this.#put(record, "setById", this.#keyed.get(`prices ${harnessId} ${model}`));
      if (kind === "pages")
        for (const a of record.approvals as { version: number }[]) this.#put(a, "approvedById", this.#keyed.get(`pages ${id} ${a.version}`));
    }
    // One released since is held by nobody.
    if (kind === "triggers" && record.heldAt === null) record.heldById = null;
    if (kind === "settings" && record.automationsHeldAt === null) record.automationsHeldById = null;
    const list = (kind === "agents" ? record.escalations : kind === "artifacts" ? record.runsForIds : kind === "teams" ? record.memberIds : undefined) as
      string[] | undefined;
    list?.push(...(this.#lists.get(record.id) ?? []).filter((person) => !list.includes(person)));
  }
}

/** Calls `visit` with what holds each value of a record at a place, its key there, and the steps to it. */
function places(value: unknown, [step, ...rest]: string[], visit: (holder: object, key: string | number, path: string) => void, path = ""): void {
  if (!isObject(value) || step === undefined) return;
  const key = step.replace("[]", "");
  const held = value[key];
  if (key === step) return rest.length > 0 ? places(held, rest, visit, `${path}${key}.`) : visit(value, key, path + key);
  if (!Array.isArray(held)) return;
  for (const [i, item] of held.entries()) {
    if (rest.length > 0) places(item, rest, visit, `${path}${key}.${i}.`);
    else visit(held, i, `${path}${key}.${i}`);
  }
}
const texts = (value: unknown, text: (value: string) => string): unknown => {
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map((item) => texts(item, text));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === SIGNED ? item : texts(item, text)]));
};

/** A held record with the archive's ids. What is gone is said as its place takes it: by an id of its own, by null, or not at all. */
function recordOf(kind: Kind, record: Record<string, unknown>, names: Names): Held {
  let gone: { holder: Record<string | number, unknown>; key: string | number; path: string; of: Kind | readonly Kind[] }[] = [];
  for (const [at, of] of Object.entries(IDS[kind]))
    places(record, at.split("."), (holder, key, path) => {
      const spot = { holder: holder as Record<string | number, unknown>, key, path, of };
      const id = spot.holder[key];
      // A step may run in Dispand itself.
      if (typeof id !== "string" || (kind === "steps" && at === "runsOn" && id === "cloud")) return;
      const named = names.named(of, id);
      spot.holder[key] = named;
      if (GONE.test(named)) gone.push(spot);
    });
  const refused = () => {
    const at = new Set(SCHEMAS[kind]!.safeParse(record).error?.issues.map((i) => i.path.join(".")));
    return gone.filter((spot) => at.has(spot.path));
  };
  if (gone.length > 0) gone = refused();
  for (const { holder, key } of gone) holder[key] = null;
  if (gone.length > 0) gone = refused();
  for (const { holder, key, of } of gone) if (of === "fields") holder[key] = names.field("");
  for (const list of new Set(gone.map((spot) => spot.holder)))
    if (Array.isArray(list)) list.splice(0, list.length, ...(list as unknown[]).filter((id) => id !== null));
  return (isHistory(kind) ? texts(record, names.text) : record) as Held;
}

/** Everything held but whom it is for, numbered after what is there. */
export async function numberHeld(at: Source, names: Names, waiting: Waiting[], here: string[]) {
  const { tx, workspaceId: w } = at;
  const leftOut: Repair[] = [];
  /** What isn't given, by its row: what it hangs on is gone, or what is there took its place. */
  const dead = new Set<string>();
  /** The private conversations that are gone. */
  const over = new Set<string>();
  const accountOf = new Map(waiting.map((p) => [p.personId, p.account]));
  const some = async (query: ReturnType<typeof sql>) => ((await tx.execute(query)) as unknown as { rows: unknown[] }).rows.length > 0;
  /** Whether what is there has the only place there is for it, as a row that comes back finds it (`Rows`, `late`). */
  const taken = async (kind: Kind, { personId, record: r }: Row): Promise<boolean> => {
    const { subscriptionEnrollments: e, subscriptionPlanCaps: c, pagePins: p, morningSummaries: m } = db;
    if (kind === "enrollments") return some(sql`select 1 from ${e} where ${eq(e.runnerId, r.runnerId as string)} and ${e.harness} = ${r.harness}`);
    const account = accountOf.get(personId);
    if (!account) return false;
    if (kind === "pins") return some(sql`select 1 from ${p} where ${eq(p.pageId, r.pageId as string)} and ${eq(p.userId, account)}`);
    if (!here.includes(account)) return false;
    if (kind === "planCaps") return some(sql`select 1 from ${c} where ${eq(c.workspaceId, w)} and ${eq(c.userId, account)} and ${c.harness} = ${r.harness}`);
    if (kind === "summaries") return some(sql`select 1 from ${m} where ${eq(m.workspaceId, w)} and ${eq(m.userId, account)}`);
    return kind === "notificationSettings" || kind === "accounts";
  };
  const goes = async (kind: Kind, row: Row): Promise<boolean> => {
    const { record, conversationId } = row;
    if (conversationId && over.has(conversationId)) return true;
    const hangs = (NEEDS[kind] ?? []).some((key) => typeof record[key] === "string" && !names.find(IDS[kind][key]!, record[key]));
    return hangs || (await taken(kind, row));
  };
  const signIn = (row: Row) =>
    openedOr(
      () => JSON.parse(at.secrets.open(row.recordSealed!, signInAad(row.recordId!))) as Record<string, unknown>,
      () => leftOut.push(unopened("accounts", { id: `${PREFIX.accounts}${names.count("accounts") + 1}`, name: null }, "password")),
    );
  for await (const row of rowsIn(at, "jobs")) if (row.recordId === row.conversationId && (await goes("jobs", row))) over.add(row.recordId!);

  /** The triggers that wait on a change of a row, which says so itself. */
  const changes = new Map<string, string[]>();
  /** Where a private memory goes, where one of the same person's has its place. */
  const paths = new Map<string, string>();
  const memories = new Set<string>();
  const whole = new Map<Kind, Row[]>();
  for (const { personId, account } of waiting) {
    if (!account) continue;
    const { agentId, path, personId: of } = db.memories;
    const own = await tx
      .select({ agentId, path })
      .from(db.memories)
      .where(and(eq(db.memories.workspaceId, w), eq(of, account)));
    for (const m of own) memories.add(`${personId} ${m.agentId} ${m.path}`);
  }
  // In the order they name each other: what one hangs on is numbered before it.
  for (const kind of KINDS) {
    // Where several share the install, no held sign-in is read: its person signs up again, as `signingUpAgain` says.
    if (kind === "people" || kind === "files" || (kind === "accounts" && at.shared)) continue;
    for await (const row of rowsIn(at, kind)) {
      const { record, recordId } = row;
      if ((await goes(kind, row)) || (kind === "accounts" && !signIn(row))) dead.add(row.id);
      else if (kind === "eventFires" && names.has("changes", record.eventId as string)) {
        const change = names.find("changes", record.eventId as string)!;
        changes.set(change, [...(changes.get(change) ?? []), names.find("triggers", record.triggerId as string)!]);
        dead.add(row.id);
      } else if (NEW_IDS[kind] !== null) names.add(kind, recordId!);
      // Of the setup held whole, given after what is there (`withHeld`).
      if (!dead.has(row.id) && (HELD_KINDS as readonly Kind[]).includes(kind)) {
        const rows = whole.get(kind) ?? [];
        if (!whole.has(kind)) whole.set(kind, rows);
        rows.push(row);
      }
      if (kind !== "privateMemories" || memories.size === 0) continue;
      const was = record.path as string;
      let path = was;
      const key = () => `${row.personId} ${record.agentId as string} ${path}`;
      for (let n = 2; memories.has(key()); n++) path = was.replace(/(\.[a-z]+)?$/, `-${n}$1`);
      memories.add(key());
      if (path !== was) paths.set(row.id, path);
    }
  }

  const credit = new Places(names);
  // Nothing names a fire: they have a number only where it says whose each is.
  const { workspaceId: of, kind: held, record } = heldRecords;
  if (await some(sql`select 1 from ${heldRecords} where ${eq(of, w)} and ${eq(held, "authored")} and ${record} ->> 'kind' = 'fires' limit 1`)) {
    const { triggerFires: t, scheduleFires: s } = db;
    const in_ = within(at);
    await names.number(tx, "fires", numberedIn(t, in_.trigger(t.triggerId), [t.createdAt, t.id]));
    await names.number(tx, "fires", numberedIn(s, in_.workflow(s.workflowId), [s.createdAt, s.id]));
  }
  for await (const row of rowsIn(at, "authored")) credit.add(row.record as Authored, row);
  for await (const { record } of rowsIn(at, "files")) if (record.jobId) credit.job("files", record.id as string, record.jobId as string);
  const off = new Map<string, { ownerId: string; enabled: boolean }>();
  for await (const { personId, recordId, record } of rowsIn(at, "off")) {
    const [of, ownerId] = [names.find(["triggers", "workflows"], recordId!), names.find("people", personId)];
    if (of && ownerId) off.set(of, { ownerId, enabled: (record as Apart["off"]).enabled });
  }
  const profiles = new Map((await all(rowsIn(at, "people"))).map((row) => [row.personId, row.record]));
  return { at, waiting, dead, changes, paths, credit, off, profiles, leftOut, signIn, whole };
}

/** The workspace with all that is held in its place. */
export function withHeld(model: Model, held: Awaited<ReturnType<typeof numberHeld>>, names: Names): Model {
  const { at, waiting, dead, changes, paths, credit, off, profiles, leftOut, signIn, whole } = held;
  const restore = (kind: Kind, record: Held) => {
    credit.restore(kind, record);
    if (kind === "triggers") Object.assign(record, off.get(record.id));
    if (kind === "workflows" && record.schedule) Object.assign(record.schedule, off.get(record.id));
    if (kind === "changes") (record.waitingTriggerIds as string[]).push(...(changes.get(record.id) ?? []));
    return record;
  };
  const stream = (kind: Kind, items: AsyncIterable<Held>) =>
    again(async function* (): AsyncGenerator<Held> {
      let n = 0;
      for await (const item of items) {
        n++;
        yield restore(kind, item);
      }
      // A file has its row, and those who have no account are with the others below.
      if (kind === "files" || (kind === "accounts" && at.shared)) return;
      for await (const row of rowsIn(at, kind)) {
        if (dead.has(row.id)) continue;
        const given = kind === "accounts" ? signIn(row)! : row.record;
        if (paths.has(row.id)) given.path = paths.get(row.id);
        const id = names.its(kind, row.recordId) ?? `${PREFIX[kind]}${++n}`;
        yield restore(kind, { ...recordOf(kind, given, names), id });
      }
    });
  const all = Object.fromEntries(
    Object.entries(model).map(([kind, items]) => {
      if (!(KINDS as readonly string[]).includes(kind)) return [kind, items];
      if (Array.isArray(items)) {
        const more = (whole.get(kind as Kind) ?? []).map((row) => ({
          ...recordOf(kind as Kind, row.record, names),
          id: names.its(kind as Kind, row.recordId)!,
        }));
        return [kind, [...items, ...more].map((item) => restore(kind as Kind, item as Held))];
      }
      return [kind, stream(kind as Kind, items as AsyncIterable<Held>)];
    }),
  ) as Model;
  // Their role is the one they were invited with, unless they have one already. The next import invites them again, or makes them a member.
  // Not a page's: it stays an invitation of its own, below, so that the next import knows it for one (`fromPage`).
  const roles = new Map(model.invitations!.filter((i) => !i.fromPage).map((i) => [i.email, i.role]));
  const people = new Map(all.people!.map((p) => [p.id, p]));
  for (const { personId, email, name, since } of waiting) {
    const id = names.find("people", personId)!;
    const role = roles.get(email) ?? null;
    const known = people.get(id);
    const inOrganization = role && ("member" as const);
    if (known) {
      if (!known.role && !known.archived) Object.assign(known, { role, organizationRole: known.organizationRole ?? inOrganization });
      continue;
    }
    // Past the retention, only who they are is left.
    const { archived = null, ...profile } = (profiles.get(personId) ?? {}) as Partial<SetupRecord<"people">>;
    all.people!.push({
      ...{ description: null, emailVerified: false, image: null, language: null, lastHere: false, tokens: [], createdAt: since, updatedAt: since, ...profile },
      ...{ id, name, email, role, organizationRole: inOrganization, archived: role ? null : archived },
    });
  }
  const invited = new Set(waiting.map((p) => p.email));
  return { ...all, invitations: all.invitations!.filter((i) => !invited.has(i.email) || i.fromPage), leftOut: [...(model.leftOut ?? []), ...leftOut] };
}
