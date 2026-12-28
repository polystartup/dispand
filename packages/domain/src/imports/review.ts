import { openArchive, type ArchiveKey } from "../archive/envelope.ts";
import type { EntryReader } from "../archive/entries.ts";
import { type Kind, KINDS, type PURPOSES } from "../archive/format.ts";
import type { WorkspaceModel } from "../archive/history.ts";
import { each } from "../archive/parts.ts";
import { readArchive } from "../archive/read.ts";
import { Repairs, turnOnAgain } from "../archive/repairs.ts";
import { type Message, say, SayError } from "../messages/index.ts";
import { adoptsPushKeys } from "../push/keys.ts";
import { type AccountsOf, Ground, type Held } from "./ground.ts";
import type { Into } from "./ids.ts";

// What loading an archive would do, for its owner to read before anything is written. The file is read and checked as the import reads
// it, and every record gets its new id. It says names, kinds and counts, and of what is private only how many there are.

/** What this install says of where the archive goes. Nothing here comes from the file. */
export type Receiving = {
  into: Into;
  /** The name of the workspace loaded into. */
  workspace: string;
  /** It has nothing yet, or was moved away and is held since. */
  target: "empty" | "moved";
  /** This install holds no other workspace: its people come with their accounts. */
  alone: boolean;
  /** Which of these addresses have an account here, each with its id: asked only where it is alone. */
  accountsOf: AccountsOf;
  /** The address of whoever loads it, who is one person whatever the file calls them. */
  ownerEmail: string;
  /** This install's address, as it is set. */
  address: string;
  /** The bytes of files the organization may still keep; null for no limit. */
  filesLeft: number | null;
};

/** The first names of a list, and how many more it has: an archive may have a million. */
export type Listed<T> = { listed: T[]; more: number };
export const MAX_LISTED = 1000;
export function add<T>(list: Listed<T>, item: T): void {
  if (list.listed.length < MAX_LISTED) list.listed.push(item);
  else list.more++;
}

/** Why it would be refused. */
export type Refused = { ok: false; refused: Message[] };
export type ImportReview =
  | Refused
  | {
      ok: true;
      from: { workspace: string; address: string; purpose: (typeof PURPOSES)[number] };
      /** Where it goes, for its owner to compare: no file can prove which workspace it is of. */
      to: { workspace: string; address: string };
      target: Receiving["target"];
      /** A copy that kept working where it was, at another address: two of one workspace would do the same work twice. */
      stopOldSide: boolean;
      counts: Partial<Record<Kind, number>>;
      /** What isn't loaded as it was, each said by its item. */
      repairs: Listed<Message>;
      /** Tools signed in by OAuth for the address the file comes from, when it isn't this install's; and connected apps, which go on only there, on an install that holds nothing else. */
      signInAgain: { tools: Listed<string>; apps: Listed<string> };
      /** `reconnects`: by itself, with the token it has. Any other is told of this install's address, or paired again. */
      runners: Listed<{ name: string; reconnects: boolean }>;
      accounts:
        /** Everyone with a sign-in in the file has a complete account once it is loaded: the file's, or the one they have here already; whoever comes without one is invited. */
        | { rule: "alone"; accounts: number; invitations: Listed<string> }
        /** Everyone is invited, whether or not they have an account here, which nothing says. `held`: what is private to someone else than the owner, until they accept with the file's address. */
        | { rule: "shared"; invitations: Listed<string>; held: Held };
      /** The browsers whose person must turn notifications on again. */
      turnNotificationsOn: number;
    };
type RecordOf<K extends Kind> = WorkspaceModel[K] extends AsyncIterable<infer R> ? R : never;
type Accepted = Extract<ImportReview, { ok: true }>;

export const list = <T>(): Listed<T> => ({ listed: [], more: 0 });

/** The address connected apps' tokens name and tools send a sign-in back to: two installs with the same take each other's. */
const reachedAt = (address: string) => new URL("/mcp", address).href;

/** `archive`, whose reading ends once whoever asked is gone, unless `readOn` was called. */
function until<A extends EntryReader>(signal: AbortSignal | undefined, archive: A): A & { readOn: () => void } {
  let checking = true;
  async function* checked<T>(items: AsyncIterable<T>): AsyncGenerator<T> {
    for await (const item of items) {
      if (checking) signal?.throwIfAborted();
      yield item;
    }
  }
  return { ...archive, entries: () => checked(archive.entries()), open: (name) => checked(archive.open(name)), readOn: () => void (checking = false) };
}

/** What an accepted archive is, read: what an import writes. */
export type Reviewed = {
  accepted: Accepted;
  model: WorkspaceModel;
  archive: EntryReader;
  ground: Ground;
  /** The file's address isn't this install's. */
  moves: boolean;
  takesPushKeys: boolean;
  /** Lets the file be read whatever the request: what a failed load takes back is read from it. */
  readOn: () => void;
};
type Asked = [source: { bytes: AsyncIterable<Uint8Array>; size: number }, key: ArchiveKey, dir: string, receiving: Receiving, signal?: AbortSignal];

/** Reads, checks and maps the archive `source` gives, `size` bytes of it, and says what loading it would do. `dir`: where its entries wait meanwhile, encrypted. */
export const reviewArchive = (...asked: Asked): Promise<ImportReview> => withReviewed(asked, ({ accepted }) => Promise.resolve(accepted));

/** Reviews an archive, then runs `work` with it while it can still be read. What it holds that can't be loaded is refused before that. */
export async function withReviewed<T>([{ bytes, size }, key, dir, receiving, signal]: Asked, work: (found: Reviewed) => Promise<T>): Promise<T | Refused> {
  // What it holds is less than the file itself, whatever it says.
  const archive = until(signal, await openArchive(bytes, key, dir, size));
  try {
    const read = await readArchive(archive);
    if (!read.ok) return { ok: false, refused: read.problems };
    const found = await reviewed(read, receiving);
    return "refused" in found ? found : await work({ ...found, model: read.model, archive, readOn: archive.readOn });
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
): Promise<Refused | Omit<Reviewed, "model" | "archive" | "readOn">> {
  const ground = new Ground(receiving.into, counts);
  const moves = reachedAt(model.address) !== reachedAt(receiving.address);
  const kinds: Accepted["counts"] = {};
  const repaired = new Repairs();
  const signInAgain: Accepted["signInAgain"] = { tools: list(), apps: list() };
  const runners: Accepted["runners"] = list();
  let files = 0;
  /** The runners' tokens come after them, among the secrets. */
  const waiting = new Map<string, { name: string; reconnects: boolean }>();

  /** Everyone the load invites, by their address, in its order: whoever comes without an account, then the file's pending invitations. */
  const invitations = list<string>();
  // Every pending address, listed only once those who come without an account are known (one line each, below).
  const pending: string[] = [];
  const see: { [K in Kind]?: (record: RecordOf<K>) => void } = {
    invitations: (i) => pending.push(i.email),
    files: (f) => (files += f.size),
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
      if ((moves || !receiving.alone) && c.endedAt === null) add(signInAgain.apps, c.label);
    },
  };
  for (const kind of KINDS) {
    // A long text is a part of the record that names it.
    if (kind === "texts") continue;
    let count = 0;
    await each(model[kind] as AsyncIterable<RecordOf<Kind>>, (record) => {
      count++;
      ground.see(kind, record as never);
      (see[kind] as ((record: RecordOf<Kind>) => void) | undefined)?.(record);
    });
    if (count > 0) kinds[kind] = count;
  }
  if (receiving.filesLeft !== null && files > receiving.filesLeft)
    return { ok: false, refused: [say("import.filesLimit", { files: Math.ceil(files / 2 ** 20), left: Math.floor(receiving.filesLeft / 2 ** 20) })] };

  for await (const repair of repairs) repaired.add([repair]);
  // The reader says it of a file without the pair; one that has it says nothing of whether this install may take it.
  const takesPushKeys = !!counts.pushKeys && adoptsPushKeys({ alone: receiving.alone, sameAddress: !moves });
  if (counts.pushKeys && !takesPushKeys) for await (const browser of model.pushSubscriptions) repaired.add([turnOnAgain(browser)]);

  await ground.settle(receiving.alone, receiving.accountsOf, receiving.ownerEmail);
  ground.countHeld();
  const held = { conversations: 0, memories: 0, pages: 0 };
  let accounts = 0;
  // One line each, by address: someone who left is invited as the member they were, a page's pending invitation to them included (`run.ts`).
  const members = new Set<string>();
  for (const person of ground.people.values()) {
    // Whoever left is only a name in what they made, though something private may still be theirs.
    for (const what of ["conversations", "memories", "pages"] as const) held[what] += ground.heldFor(person)?.[what] ?? 0;
    if (person.archived !== null || person.is === "owner") continue;
    if (person.is === "absent") {
      if (person.role !== null) {
        add(invitations, person.email);
        members.add(person.email);
      }
    } else if (person.role !== null || person.organizationRole !== null) accounts++;
  }
  for (const email of pending) if (!members.has(email)) add(invitations, email);
  const accepted: Accepted = {
    ok: true,
    from: { workspace: model.workspace, address: model.address, purpose: model.purpose },
    to: { workspace: receiving.workspace, address: receiving.address },
    target: receiving.target,
    stopOldSide: moves && model.purpose === "backup",
    counts: kinds,
    repairs: { listed: repaired.listed.map((r) => r.say), more: repaired.more },
    signInAgain,
    runners,
    accounts: receiving.alone ? { rule: "alone", accounts, invitations } : { rule: "shared", invitations, held },
    turnNotificationsOn: takesPushKeys ? 0 : (kinds.pushSubscriptions ?? 0),
  };
  return { accepted, ground, moves, takesPushKeys };
}
