import { openArchive, type ArchiveKey } from "../archive/envelope.ts";
import type { EntryReader } from "../archive/entries.ts";
import { type Kind, KINDS, type PURPOSES } from "../archive/format.ts";
import type { WorkspaceModel } from "../archive/history.ts";
import { each } from "../archive/parts.ts";
import { readArchive } from "../archive/read.ts";
import { Repairs, turnOnAgain } from "../archive/repairs.ts";
import { type Message, say, SayError } from "../messages/index.ts";
import { IdMap, type Into } from "./ids.ts";

// What loading an archive would do, for its owner to read before anything is written. The file is read and checked as the import reads
// it, and every record gets its new id. It says names, kinds and counts, and of what is private only how many there are.

/** What this install says of where the archive goes. Nothing here comes from the file. */
export type Receiving = {
  into: Into;
  /** The workspace loaded into has nothing yet, or was moved away and is held since. */
  target: "empty" | "moved";
  /** This install holds no other workspace: its people come with their accounts. */
  alone: boolean;
  /** Whether a file's notification key pair may become this install's (`adoptsPushKeys`). */
  adoptsPushKeys: boolean;
  /** This install's address, as it is set. */
  address: string;
  /** The bytes of files the organization may still keep; null for no limit. */
  filesLeft: number | null;
};

/** The first names of a list, and how many more it has: an archive may have a million. */
type Listed<T> = { listed: T[]; more: number };
const MAX_LISTED = 1000;
function add<T>(list: Listed<T>, item: T): void {
  if (list.listed.length < MAX_LISTED) list.listed.push(item);
  else list.more++;
}

export type ImportReview =
  /** Why it would be refused. */
  | { ok: false; refused: Message[] }
  | {
      ok: true;
      from: { workspace: string; address: string; purpose: (typeof PURPOSES)[number] };
      target: Receiving["target"];
      counts: Partial<Record<Kind, number>>;
      /** What isn't loaded as it was, each said by its item. */
      repairs: Listed<Message>;
      /** Signed in for the address the file comes from, which isn't this install's: tools by OAuth, and connected apps. */
      signInAgain: { tools: Listed<string>; apps: Listed<string> };
      /** `reconnects`: by itself, with the token it has. Any other is told of this install's address, or paired again. */
      runners: Listed<{ name: string; reconnects: boolean }>;
      accounts:
        | { rule: "alone"; accounts: number }
        /** `held`: what is private to someone else than the owner, until they join with an address they proved. */
        | { rule: "shared"; invitations: Listed<string>; held: { conversations: number; memories: number; pages: number } };
      /** The browsers whose person must turn notifications on again. */
      turnNotificationsOn: number;
    };
type RecordOf<K extends Kind> = WorkspaceModel[K] extends AsyncIterable<infer R> ? R : never;
type Accepted = Extract<ImportReview, { ok: true }>;

const list = <T>(): Listed<T> => ({ listed: [], more: 0 });

/** The address connected apps' tokens name and tools send a sign-in back to: two installs with the same take each other's. */
const reachedAt = (address: string) => new URL("/mcp", address).href;

/** `archive`, whose reading ends once whoever asked is gone. */
function until(signal: AbortSignal | undefined, archive: EntryReader): EntryReader {
  async function* checked<T>(items: AsyncIterable<T>): AsyncGenerator<T> {
    for await (const item of items) {
      signal?.throwIfAborted();
      yield item;
    }
  }
  return { entries: () => checked(archive.entries()), open: (name) => checked(archive.open(name)) };
}

/** Reads, checks and maps the archive `source` gives, `size` bytes of it, and says what loading it would do. `dir`: where its entries wait meanwhile, encrypted. */
export async function reviewArchive(
  { bytes, size }: { bytes: AsyncIterable<Uint8Array>; size: number },
  key: ArchiveKey,
  dir: string,
  receiving: Receiving,
  signal?: AbortSignal,
): Promise<ImportReview> {
  // What it holds is less than the file itself, whatever it says.
  const archive = await openArchive(bytes, key, dir, size);
  try {
    const read = await readArchive(until(signal, archive));
    if (!read.ok) return { ok: false, refused: read.problems };
    return await reviewed(read, receiving);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOSPC") return { ok: false, refused: [new SayError("import.noRoom", { room: 0 }).say] };
    throw err;
  } finally {
    await archive.close();
  }
}

async function reviewed(
  { model, counts, repairs }: Extract<Awaited<ReturnType<typeof readArchive>>, { ok: true }>,
  receiving: Receiving,
): Promise<ImportReview> {
  const map = new IdMap(receiving.into, counts);
  const moves = reachedAt(model.address) !== reachedAt(receiving.address);
  const kinds: Accepted["counts"] = {};
  const repaired = new Repairs();
  const signInAgain: Accepted["signInAgain"] = { tools: list(), apps: list() };
  const runners: Accepted["runners"] = list();
  const invitations = list<string>();
  const held = { conversations: 0, memories: 0, pages: 0 };
  let accounts = 0;
  let files = 0;
  let owner: string | undefined;
  /** The runners' tokens come after them, among the secrets. */
  const waiting = new Map<string, { name: string; reconnects: boolean }>();

  /** Someone's own, and not the owner's: what is nobody's any more waits for nobody. */
  const another = (person: string | null) => person !== null && person !== owner;
  const see: { [K in Kind]?: (record: RecordOf<K>) => void } = {
    files: (f) => (files += f.size),
    people: (p) => {
      if (p.organizationRole === "owner") owner = p.id;
      // Whoever left is only a name in what they made.
      else if (p.archived === null && (p.role !== null || p.organizationRole !== null)) {
        accounts++;
        add(invitations, p.email);
      }
    },
    runners: (r) => {
      if (r.revokedAt !== null) return;
      const runner = { name: r.name, reconnects: false };
      add(runners, runner);
      if (runners.more === 0) waiting.set(r.id, runner);
    },
    secrets: (s) => {
      const runner = s.field === "runnerTokenHash" ? waiting.get(s.runnerId) : undefined;
      if (runner) runner.reconnects = !moves;
    },
    tools: (t) => {
      if (moves && t.kind === "http" && t.auth === "oauth" && t.oauthStatus !== null) add(signInAgain.tools, t.name);
    },
    connections: (c) => {
      if (moves && c.endedAt === null) add(signInAgain.apps, c.label);
    },
    jobs: (j) => {
      if (j.conversationId === j.id && j.sharedAt === null && another(j.ownerId)) held.conversations++;
    },
    privateMemories: (m) => {
      if (another(m.personId)) held.memories++;
    },
    ownPages: (p) => {
      if (another(p.ownerId)) held.pages++;
    },
  };
  for (const kind of KINDS) {
    // A long text is a part of the record that names it.
    if (kind === "texts") continue;
    let count = 0;
    await each(model[kind] as AsyncIterable<RecordOf<Kind>>, (record) => {
      count++;
      map.add(kind, record);
      (see[kind] as ((record: RecordOf<Kind>) => void) | undefined)?.(record);
    });
    if (count > 0) kinds[kind] = count;
  }
  if (receiving.filesLeft !== null && files > receiving.filesLeft)
    return { ok: false, refused: [say("import.filesLimit", { files: Math.ceil(files / 2 ** 20), left: Math.floor(receiving.filesLeft / 2 ** 20) })] };

  for await (const repair of repairs) repaired.add([repair]);
  // The reader says it of a file without the pair; one that has it says nothing of whether this install may take it.
  if (counts.pushKeys && !receiving.adoptsPushKeys) for await (const browser of model.pushSubscriptions) repaired.add([turnOnAgain(browser)]);
  return {
    ok: true,
    from: { workspace: model.workspace, address: model.address, purpose: model.purpose },
    target: receiving.target,
    counts: kinds,
    repairs: { listed: repaired.listed.map((r) => r.say), more: repaired.more },
    signInAgain,
    runners,
    accounts: receiving.alone ? { rule: "alone", accounts } : { rule: "shared", invitations, held },
    turnNotificationsOn: counts.pushKeys && receiving.adoptsPushKeys ? 0 : (kinds.pushSubscriptions ?? 0),
  };
}
