import { z } from "zod";
import { DirectoryError, MAX_DIRECTORY_BYTES, type SkillsDirectory, searchDirectory } from "../plugins/skills-directory.ts";
import { meter } from "../telemetry/index.ts";

// `directory_search`, the preview's search of the skill directory: for anyone, only where the
// install turns it on. What leaves the server is each query and an audit lookup per result, from a
// day's cache when it has them, within a share of the directory's requests that leaves the rest to
// workspaces' own searches (`skills_search`). What comes back is checked fields only: never the
// directory's text, since nothing steers the host that reads it. Nothing is recorded.

/** Where searches and audits are kept for a day: this process's memory, or a store the install shares. */
export type DirectoryCache = { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void> };

export const CACHE_MS = 24 * 60 * 60 * 1000;
/** Without the directory's rate-limit headers: the most requests anonymous searches send in an hour. */
export const ANONYMOUS_HOURLY = 60;
/** With them: the share of the directory's remaining requests kept for workspaces' searches. */
export const RESERVE = 0.5;
const MAX_ENTRIES = 10_000;
const MAX_QUERIES = 3;

const searches = meter("connector").counter("dispand.connector.directory_searches", { description: "Directory searches from the preview, by outcome" });
/** Counts one visitor's search by its outcome. */
export const countDirectorySearch = (result: string) => searches.add(1, { "dispand.result": result });

/** The directory's requests as its rate-limit headers describe them, shared by every search of this process. */
export class DirectoryBudget {
  private limit?: number;
  private remaining?: number;
  private resetAt = 0;
  private pausedUntil = 0;
  private hour = { start: 0, sent: 0 };
  /** Visitors' requests sent and not answered yet: the headers of an answer don't count them. */
  private inflight = 0;
  constructor(private readonly now: () => number = Date.now) {}

  /** Reads an answer's headers; whether they gave the directory's count, which a request without them spends from. */
  private observe(res: Response): boolean {
    const at = this.now();
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const counted = res.headers.has("x-ratelimit-remaining") && Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0;
    if (counted) {
      this.limit = limit;
      this.remaining = remaining;
      // Seconds from now, or an epoch time in seconds.
      this.resetAt = at + 60_000;
      if (Number.isFinite(reset) && reset > 0) this.resetAt = reset > 1e9 ? reset * 1000 : at + reset * 1000;
    } else if (this.remaining !== undefined) this.remaining--;
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      this.pausedUntil = Math.max(this.resetAt, at + (Number.isFinite(after) && after > 0 ? after * 1000 : 60_000));
    }
    return counted;
  }

  /** Whether an anonymous request may go out now. */
  anonymousMay(): boolean {
    const at = this.now();
    if (at < this.pausedUntil) return false;
    if (this.limit !== undefined && this.remaining !== undefined && at < this.resetAt) return this.remaining - this.inflight > this.limit * RESERVE;
    if (at - this.hour.start >= 3_600_000) this.hour = { start: at, sent: 0 };
    return this.hour.sent < ANONYMOUS_HOURLY;
  }

  /** Workspaces' fetch: always sent, its answer read. */
  workspaces(fetchWith: typeof fetch): typeof fetch {
    return async (input, init) => {
      const res = await fetchWith(input, init);
      this.observe(res);
      return res;
    };
  }

  /** The preview's fetch: sent only within its share. */
  anonymous(fetchWith: typeof fetch): typeof fetch {
    return async (input, init) => {
      if (!this.anonymousMay()) throw new DirectoryError("busy");
      this.hour.sent++;
      this.inflight++;
      try {
        const res = await fetchWith(input, init);
        this.observe(res);
        return res;
      } finally {
        this.inflight--;
      }
    };
  }
}

/** A day's cache in this process's memory, its oldest entries dropped past a bound. */
export function memoryDirectoryCache(now: () => number = Date.now): DirectoryCache {
  const entries = new Map<string, { value: string; until: number }>();
  return {
    get: async (key) => {
      const entry = entries.get(key);
      if (entry && entry.until > now()) return entry.value;
      entries.delete(key);
      return undefined;
    },
    set: async (key, value) => {
      entries.delete(key);
      entries.set(key, { value, until: now() + CACHE_MS });
      for (const oldest of entries.keys()) {
        if (entries.size <= MAX_ENTRIES) break;
        entries.delete(oldest);
      }
    },
  };
}

/** An answer's text, read no further than the directory client would. */
async function capped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DIRECTORY_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new DirectoryError("too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A fetch that answers a GET it answered within the day from `cache`: a found answer (200) or a missing audit (404). */
export function cachedFetch(fetchWith: typeof fetch, cache: DirectoryCache): typeof fetch {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const kept = await cache.get(url);
    if (kept !== undefined) {
      const { status, body } = JSON.parse(kept) as { status: number; body: string };
      return new Response(status === 404 ? null : body, { status, headers: { "content-type": "application/json" } });
    }
    const res = await fetchWith(input, init);
    if (res.status !== 200 && res.status !== 404) return res;
    const body = res.status === 200 ? await capped(res) : (await res.body?.cancel(), "");
    await cache.set(url, JSON.stringify({ status: res.status, body }));
    return new Response(res.status === 404 ? null : body, { status: res.status, headers: res.headers });
  };
}

/** A query of a few generic words: letters of any script with their marks, spaces and hyphens, nothing invisible. */
const Query = z
  .string()
  .transform((q) => q.normalize("NFKC").trim().replace(/ +/g, " "))
  .refine((q) => q.length >= 2 && q.length <= 40 && /^[\p{L}\p{M} -]+$/u.test(q) && !/\p{Default_Ignorable_Code_Point}/u.test(q) && q.split(" ").length <= 4);

export const DirectoryInput = z.object({
  // Counted by the call, so that too many get the same words as a query out of shape.
  queries: z.array(z.string()).describe("Up to 3 searches of a few words each for a kind of work: invoice reminders, contract review"),
});

export const DIRECTORY_SHAPE = "Use a few words for a kind of work: letters, spaces and hyphens only, no digits, names or addresses.";
export const DIRECTORY_OFF = "This Dispand doesn't search the skill directory for visitors. Name the skills you know.";
export const DIRECTORY_BUSY = "The skill directory is busy. Name the skills you know, or try again later.";
export const DIRECTORY_CONNECTED = "This call carries a Dispand connection: search with skills_search.";

/** The directory's search, as the preview gives it: the install's anonymous directory, or none when it's off. */
export async function directorySearch(dir: SkillsDirectory | undefined, input: unknown): Promise<{ text: string; isError?: true }> {
  const count = countDirectorySearch;
  if (!dir) return (count("off"), { text: DIRECTORY_OFF, isError: true });
  const parsed = DirectoryInput.safeParse(input);
  const queries = parsed.success ? parsed.data.queries.map((q) => Query.safeParse(q)) : [];
  if (!queries.length || queries.length > MAX_QUERIES || queries.some((q) => !q.success)) return (count("refused"), { text: DIRECTORY_SHAPE, isError: true });
  try {
    const found = await searchDirectory(
      dir,
      queries.map((q) => q.data!),
    );
    count("ok");
    // Checked fields only: the id the client's patterns checked, a page built from it, numbers.
    return {
      text: JSON.stringify(
        found.queries.map(({ query, skills }) => ({
          query,
          skills: skills.map((s) => ({
            skill: s.id.slice(s.repository.length + 1),
            repository: s.repository,
            page: s.page,
            installs: s.installs,
            scanners: s.audits.length ? `passed ${s.audits.length} scanners` : "not audited yet",
          })),
        })),
      ),
    };
  } catch (e) {
    if (!(e instanceof DirectoryError)) throw e;
    count("busy");
    return { text: DIRECTORY_BUSY, isError: true };
  }
}
