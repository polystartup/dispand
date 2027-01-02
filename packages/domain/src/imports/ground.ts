import { ownersAlone } from "../access/kinds.ts";
import type { Kind } from "../archive/format.ts";
import type { WorkspaceModel } from "../archive/history.ts";
import { Numbers, numberOf } from "../archive/numbers.ts";
import type { SetupRecord } from "../archive/setup.ts";
import { IdMap, type Into } from "./ids.ts";

// What an import knows of a whole archive once it went through it: who its people are here, and whose each private thing is. An
// archive may have millions of Jobs, steps and files: what is kept of each is a number in a typed array, at its place (`IdMap.place`).

type Read<K extends Kind> = WorkspaceModel[K] extends AsyncIterable<infer R> ? R : never;

/**
 * Who one of the archive's people is here. `owner`: whoever loads it. On an install that holds nothing else, `here`: someone who has an
 * account already, by its address; `made`: their account comes with the archive. On any other, everyone is `absent`, whoever has an
 * account there: they are invited, and what is theirs is held until they accept (`join.ts`).
 */
export type Person = Pick<SetupRecord<"people">, "id" | "name" | "email" | "role" | "organizationRole" | "archived"> & {
  is: "owner" | "here" | "made" | "absent";
  /** Their id here, whoever they are: for someone absent, one no account has. */
  userId: string;
};
/** Whom something is held for; with the private conversation it is part of, and when that ended. */
type HeldFor = { person: Person; conversationId?: string; ended?: number };
/** How much is private to someone. */
export type Held = { conversations: number; memories: number; pages: number };

/** The accounts of this install that have one of these addresses, by address: asked only where the install holds no other workspace. */
export type AccountsOf = (emails: string[]) => Promise<Map<string, string>>;

const NEVER = Infinity;
const time = (at: string | null) => (at === null ? NEVER : Date.parse(at));

/** What the writer asks of whoever is named: of an archive (`Ground`), or of what is given back (`join.ts`). */
export type Named = Pick<Ground, "people" | "absent" | "absentIn" | "holds" | "isHeld" | "isPackaged" | "tableOf"> & { map: Pick<IdMap, "of" | "record"> };

/** The people a text names by an id of this install's that no account has. */
export function* named(text: string, absent: (id: string) => Person | undefined): Generator<Person> {
  for (const id of new Set(text.match(/user_[0-9A-Z]+/g))) {
    const person = absent(id);
    if (person) yield person;
  }
}

export class Ground {
  readonly map: IdMap;
  /** By their ids in the archive: as many as a workspace has people, and whoever its things name. */
  readonly people = new Map<string, Person>();
  readonly #ofUser = new Map<string, Person>();
  readonly #loader: string;
  /** Someone in it is absent. */
  #invites = false;
  /** Whoever the file has a sign-in of. */
  readonly #signsIn = new Set<string>();
  /** How many of each kind were seen: a record's place. */
  readonly #seen: Partial<Record<Kind, number>> = {};
  /** Of each Job: the number of its conversation (0 for none) and of its person, whether it is shared, and when it ended. */
  readonly #jobs: { conversation: Float64Array; owner: Float64Array; shared: Uint8Array; ended: Float64Array };
  /** One more than the place of the Job of each step, and of the step of each session; 0 for none. */
  readonly #jobOfStep: Uint32Array;
  readonly #stepOfSession: Uint32Array;
  readonly #jobOfQuestion: Uint32Array;
  readonly #jobOfNote: Uint32Array;
  /** The number of the person each is of. */
  readonly #addressee: Float64Array;
  readonly #ofMemory: Float64Array;
  readonly #ofPage: Float64Array;
  /** The number of each file a cell names, with its table's place. */
  readonly #tableOfFile: Numbers;
  /** The files of skills and plugins, which are kept in the database. */
  readonly #packaged = new Set<string>();

  constructor(into: Into, counts: Partial<Record<Kind, number>>) {
    this.map = new IdMap(into, counts);
    this.#loader = into.ownerId;
    const n = (kind: Kind) => counts[kind] ?? 0;
    this.#jobs = {
      ...{ conversation: new Float64Array(n("jobs")), owner: new Float64Array(n("jobs")) },
      ...{ shared: new Uint8Array(n("jobs")), ended: new Float64Array(n("jobs")) },
    };
    this.#jobOfStep = new Uint32Array(n("steps"));
    this.#stepOfSession = new Uint32Array(n("sessions"));
    this.#jobOfQuestion = new Uint32Array(n("questions"));
    this.#jobOfNote = new Uint32Array(n("notes"));
    this.#addressee = new Float64Array(n("notes"));
    this.#ofMemory = new Float64Array(n("privateMemories"));
    this.#ofPage = new Float64Array(n("ownPages"));
    this.#tableOfFile = new Numbers(n("files"));
  }

  /** One more than the place of what an id names; 0 for none. */
  #after = (id: string | null) => (id === null ? 0 : (this.map.place(id) ?? -1) + 1);
  #inTable(tableId: string, ...cells: Record<string, unknown>[]): void {
    for (const held of cells) for (const file of this.map.filesIn(held)) this.#tableOfFile.add(numberOf(file), this.#after(tableId) - 1);
  }
  /** What is kept of a record, by its kind; `at`: its place. */
  readonly #see: { [K in Kind]?: (record: Read<K>, at: number) => void } = {
    rows: (r) => this.#inTable(r.tableId, r.cells),
    changes: (c) => this.#inTable(c.tableId, c.before, c.after),
    people: ({ id, name, email, role, organizationRole, archived }) =>
      this.people.set(id, { id, name, email, role, organizationRole, archived, is: organizationRole === "owner" ? "owner" : "absent", userId: "" }),
    accounts: (a) => void this.#signsIn.add(a.personId),
    plugins: (p) => {
      if (p.source === "site") for (const f of p.files) this.#packaged.add(f.fileId);
      if (p.source === "git") for (const f of p.native?.files ?? []) this.#packaged.add(f.fileId);
    },
    skills: (s) => {
      for (const f of [...s.files, ...s.upstream]) this.#packaged.add(f.fileId);
    },
    jobs: (j, at) => {
      this.#jobs.conversation[at] = j.conversationId === null ? 0 : numberOf(j.conversationId);
      this.#jobs.owner[at] = j.ownerId === null ? 0 : numberOf(j.ownerId);
      this.#jobs.shared[at] = j.sharedAt === null ? 0 : 1;
      this.#jobs.ended[at] = time(j.finishedAt);
    },
    steps: (s, at) => (this.#jobOfStep[at] = this.#after(s.jobId)),
    sessions: (s, at) => (this.#stepOfSession[at] = this.#after(s.stepId)),
    questions: (q, at) => (this.#jobOfQuestion[at] = this.#after(q.jobId)),
    notes: (n, at) => {
      this.#jobOfNote[at] = this.#after(n.jobId);
      this.#addressee[at] = numberOf(n.addresseeId);
    },
    privateMemories: (m, at) => (this.#ofMemory[at] = numberOf(m.personId)),
    // A Workspace page is everyone's: only a Private one waits for its owner, with its widgets.
    ownPages: (p, at) => (this.#ofPage[at] = p.ownerId === null || !ownersAlone(p) ? 0 : numberOf(p.ownerId)),
  };

  /** Every record once, in the order of `KINDS`. */
  see<K extends Kind>(kind: K, record: Read<K> & { id: string }): void {
    this.map.add(kind, record);
    const at = this.#seen[kind] ?? 0;
    this.#seen[kind] = at + 1;
    // The kind is one of the archive's fixed kinds, looked up in a fixed table.
    // nosemgrep
    this.#see[kind]?.(record, at);
  }

  /**
   * Says who each person is here, once everything was seen. `alone`: the install holds no other workspace, so accounts come with the archive.
   * On any other, no account is looked for, so nothing the file is answered can tell who has one. `address`: of whoever loads it.
   */
  async settle(alone: boolean, accountsOf: AccountsOf, address: string): Promise<void> {
    for (const person of this.people.values())
      if (person.email === address && person.is !== "owner") {
        person.is = "owner";
        this.map.is(person.id, this.#loader);
      }
    const here = alone ? await accountsOf([...this.people.values()].flatMap((p) => (p.is === "owner" ? [] : [p.email]))) : new Map<string, string>();
    for (const person of this.people.values()) {
      const account = person.is === "owner" ? undefined : here.get(person.email);
      if (account) this.map.is(person.id, account);
      // Someone in it the file brings no sign-in of, as theirs is another organization's too, joins by their address as anywhere else.
      const made = alone && (this.#signsIn.has(person.id) || person.role === null || person.archived !== null);
      if (person.is !== "owner") person.is = account ? "here" : made ? "made" : "absent";
      this.#invites ||= person.is === "absent";
      person.userId = this.map.of(person.id);
      this.#ofUser.set(person.userId, person);
    }
    // When a conversation ended is when the last of its Jobs did.
    const { conversation, ended } = this.#jobs;
    for (const [at, number] of conversation.entries()) {
      const of = number === 0 ? undefined : this.map.place(`j${number}`);
      if (of !== undefined && ended[at]! > ended[of]!) ended[of] = ended[at]!;
    }
  }

  /** Someone who isn't here yet, by the id the new records name them by. */
  absent(userId: string | null | undefined): Person | undefined {
    const person = userId ? this.#ofUser.get(userId) : undefined;
    return person?.is === "absent" ? person : undefined;
  }
  /** Whoever isn't here yet that a row names where no key does: in its JSON, or its words. */
  absentIn(row: object): Iterable<Person> {
    return this.#invites ? named(JSON.stringify(row), (id) => this.absent(id)) : [];
  }
  #absent(id: string | null): Person | undefined {
    const person = id === null ? undefined : this.people.get(id);
    return person?.is === "absent" ? person : undefined;
  }
  #person(number: number): Person | undefined {
    return number === 0 ? undefined : this.#absent(`p${number}`);
  }

  /** Whose private conversation the Job at `place` is part of, while they aren't here: with its id, and when it ended. */
  #conversationAt(place: number | undefined): { person: Person; conversationId: string; ended: number } | undefined {
    const number = place === undefined || place < 0 ? 0 : this.#jobs.conversation[place]!;
    if (number === 0) return undefined;
    const conversationId = `j${number}`;
    const of = this.map.place(conversationId)!;
    // Read on the conversation's own row, as `readableRun` does. Nobody's is nobody's to wait for.
    const person = this.#jobs.shared[of] === 1 ? undefined : this.#person(this.#jobs.owner[of]!);
    return person && { person, conversationId, ended: this.#jobs.ended[of]! };
  }
  #ofJob = (id: string | null) => (id === null ? undefined : this.#conversationAt(this.map.place(id)));
  #ofStep = (id: string) => this.#conversationAt(this.#jobOfStep[this.map.place(id)!]! - 1);

  #alone(id: string | null): HeldFor | undefined {
    const person = this.#absent(id);
    return person && { person };
  }
  #inJob = (r: { jobId: string | null }) => this.#ofJob(r.jobId);
  /** Who a record of each kind is private to: any other kind is everyone's. */
  readonly #holds: { [K in Kind]?: (record: Read<K>) => HeldFor | undefined } = {
    jobs: (j) => this.#ofJob(j.id),
    ...{ people: (p) => this.#alone(p.id), accounts: (a) => this.#alone(a.personId) },
    ...{
      steps: this.#inJob,
      messages: this.#inJob,
      artifacts: this.#inJob,
      queued: this.#inJob,
      questions: this.#inJob,
      proposals: this.#inJob,
      setupSteps: this.#inJob,
      toolEffects: this.#inJob,
      helpers: this.#inJob,
    },
    reads: (r) => this.#ofJob(r.conversationId),
    limits: (l) => this.#ofJob(l.jobId),
    // One given to someone who isn't here yet waits for them: its row names their account.
    grants: (g) => (g.subject.kind === "person" ? this.#alone(g.subject.personId) : undefined),
    sessions: (s) => this.#ofStep(s.stepId),
    transcript: (t) => this.#conversationAt(this.#jobOfStep[this.#stepOfSession[this.map.place(t.sessionId)!]! - 1]! - 1),
    notes: (n) => this.#ofJob(n.jobId) ?? this.#alone(n.addresseeId),
    // A table's is everyone's, and one of neither a table nor a Job its uploader's alone.
    files: (f) => (this.tableOf(f.id) !== undefined ? undefined : f.jobId !== null ? this.#ofJob(f.jobId) : this.#alone(f.ownerId)),
    privateMemories: (m) => this.#alone(m.personId),
    revisions: (r) => {
      const at = r.memoryId.startsWith("pm") ? this.map.place(r.memoryId) : undefined;
      const person = at === undefined ? undefined : this.#person(this.#ofMemory[at]!);
      return person && { person };
    },
    ownPages: (p) => (ownersAlone(p) ? this.#alone(p.ownerId) : undefined),
    widgets: (w) => this.#ofPageId(w.pageId),
    pins: (p) => this.#alone(p.personId) ?? this.#ofPageId(p.pageId),
    ...{ enrollments: (e) => this.#alone(e.personId), planCaps: (c) => this.#alone(c.personId), notificationSettings: (s) => this.#alone(s.personId) },
    summaries: (s) => this.#alone(s.personId),
    personalGrants: (g) => this.#alone(g.personId) ?? this.#ofStep(g.stepId),
  };

  /**
   * Who a record is private to, while they aren't here: it is held for them, and nothing of it is written where a procedure reads. With the
   * conversation it is part of, when it is of one. Undefined for any other record.
   */
  holds<K extends Kind>(kind: K, record: Read<K>): HeldFor | undefined {
    // The kind is one of the archive's fixed kinds, looked up in a fixed table.
    // nosemgrep
    return this.#holds[kind]?.(record);
  }
  #ofPageId(id: string) {
    const person = id.startsWith("op") ? this.#person(this.#ofPage[this.map.place(id)!]!) : undefined;
    return person && { person };
  }

  /** Whether a Job, a question or a note, by its id in the archive, is held: nothing written names it by a key. */
  isHeld(id: string): boolean {
    const at = this.map.place(id);
    if (at === undefined) return false;
    if (id.startsWith("qu")) return this.#conversationAt(this.#jobOfQuestion[at]! - 1) !== undefined;
    if (id.startsWith("no")) return this.#conversationAt(this.#jobOfNote[at]! - 1) !== undefined || this.#person(this.#addressee[at]!) !== undefined;
    return this.#conversationAt(at) !== undefined;
  }

  /** The table whose cells name a file, by its id in the archive. */
  tableOf(fileId: string): string | undefined {
    const place = this.#tableOfFile.get(numberOf(fileId));
    return place === undefined ? undefined : this.map.at("tables", place);
  }
  /** Whether a file is only a skill's or a plugin's, and has no row of its own. */
  isPackaged(file: Pick<Read<"files">, "id" | "ownerId" | "jobId">): boolean {
    return file.ownerId === null && file.jobId === null && this.#packaged.has(file.id);
  }

  /** How much is held for someone, or would be. */
  readonly #held = new Map<string, Held>();
  count(person: Person, what: keyof Held): void {
    const held = this.#held.get(person.id) ?? { conversations: 0, memories: 0, pages: 0 };
    held[what]++;
    this.#held.set(person.id, held);
  }
  /** Counts what is private to those who aren't here, once it is known who is. */
  countHeld(): void {
    for (const [at, number] of this.#jobs.conversation.entries())
      if (number !== 0 && this.map.place(`j${number}`) === at) {
        const of = this.#conversationAt(at);
        if (of) this.count(of.person, "conversations");
      }
    for (const [numbers, what] of [
      [this.#ofMemory, "memories"],
      [this.#ofPage, "pages"],
    ] as const)
      for (const number of numbers) {
        const person = this.#person(number);
        if (person) this.count(person, what);
      }
  }
  heldFor = (person: Person): Held | undefined => this.#held.get(person.id);
}
